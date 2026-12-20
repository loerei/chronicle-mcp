import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityAdapter,
  applyExactUsageToSession,
  decodeGenMetadata,
  decodeStepsMetadata,
  decodeUsageSubmessage,
  discoverBrainArtifacts,
  getAntigravityAdapter,
  parseAntigravity,
  parseAntigravityFile,
  readAntigravityUsageDb,
  setAntigravityAdapter,
} from "../adapters/antigravity/index.js";
import {
  ADAPTERS,
  checkMessageDeliveryForSession,
  getInboxForSession,
  getSessionArtifactDir,
} from "../adapters/index.js";
import { SqliteHistoryStore } from "../db.js";

function encodeVarint(val: number | bigint): Uint8Array {
  let n = BigInt(val);
  const bytes: number[] = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Uint8Array.from(bytes);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function pbTag(fieldNumber: number, wireType: number): Uint8Array {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function pbVarintField(fieldNumber: number, value: number | bigint): Uint8Array {
  return concatBytes(pbTag(fieldNumber, 0), encodeVarint(value));
}

function pbBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return concatBytes(pbTag(fieldNumber, 2), encodeVarint(payload.byteLength), payload);
}

function pbStringField(fieldNumber: number, text: string): Uint8Array {
  return pbBytesField(fieldNumber, Buffer.from(text, "utf8"));
}

function encodeUsage(fields: {
  modelEnum?: number;
  inputTokens?: number;
  rawCombinedOutput?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  messageId?: string;
  thinkingTokens?: number;
  responseOutputTokens?: number;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (fields.modelEnum !== undefined) parts.push(pbVarintField(1, fields.modelEnum));
  if (fields.inputTokens !== undefined) parts.push(pbVarintField(2, fields.inputTokens));
  if (fields.rawCombinedOutput !== undefined) parts.push(pbVarintField(3, fields.rawCombinedOutput));
  if (fields.cacheWriteTokens !== undefined) parts.push(pbVarintField(4, fields.cacheWriteTokens));
  if (fields.cacheReadTokens !== undefined) parts.push(pbVarintField(5, fields.cacheReadTokens));
  if (fields.messageId !== undefined) parts.push(pbStringField(7, fields.messageId));
  if (fields.thinkingTokens !== undefined) parts.push(pbVarintField(9, fields.thinkingTokens));
  if (fields.responseOutputTokens !== undefined) parts.push(pbVarintField(10, fields.responseOutputTokens));
  return concatBytes(...parts);
}

function encodeStepsMetadata(usage: Uint8Array): Uint8Array {
  return pbBytesField(9, usage);
}

function encodeGenMetadata(stepIndices: number[], usage: Uint8Array, packed = true): Uint8Array {
  const inner = pbBytesField(4, usage);
  const f1 = pbBytesField(1, inner);
  if (packed) {
    const packedIndices = concatBytes(...stepIndices.map((idx) => encodeVarint(idx)));
    return concatBytes(f1, pbBytesField(2, packedIndices));
  }
  return concatBytes(f1, ...stepIndices.map((idx) => pbVarintField(2, idx)));
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("AntigravityAdapter Isolation, Usage DB Decoder, and Parser Fixes", () => {
  const tempDirs: string[] = [];

  function trackTempDir(prefix: string): string {
    const dir = makeTempDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    setAntigravityAdapter(null);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates setAntigravityAdapter to registry helpers and restores default on null", () => {
    const brainDir = trackTempDir("ag-registry-");
    const sid = "sess-reg-1";
    const undeliveredDir = path.join(brainDir, sid, ".system_generated", "messages", "undelivered");
    fs.mkdirSync(undeliveredDir, { recursive: true });
    fs.writeFileSync(path.join(undeliveredDir, "msg-1"), "");

    const custom = new AntigravityAdapter(brainDir);
    setAntigravityAdapter(custom);

    expect(ADAPTERS.find((a) => a.name === "antigravity")).toBe(custom);
    expect(getSessionArtifactDir(sid, "antigravity")).toBe(path.resolve(brainDir, sid));

    const inbox = getInboxForSession(sid, "antigravity");
    expect(inbox?.pendingCount).toBe(1);
    expect(inbox?.undelivered[0].id).toBe("msg-1");

    const delivery = checkMessageDeliveryForSession(sid, "msg-1", undefined, "antigravity");
    expect(delivery?.isDelivered).toBe(false);
    expect(delivery?.pendingCount).toBe(1);

    setAntigravityAdapter(null);
    const restored = ADAPTERS.find((a) => a.name === "antigravity");
    expect(restored).toBeDefined();
    expect(restored).toBe(getAntigravityAdapter());
  });

  it("excludes rewound steps, text, thinking, pending calls, and errors from active turn metrics", () => {
    const jsonl = [
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        content: "Fix bug",
        created_at: "2026-08-20T10:00:00.000Z",
      }),
      // First branch at step 1..2 (to be rewound)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        content: "Bad branch reply",
        thinking: "Bad branch thinking",
        tool_calls: [{ name: "run_command", arguments: { CommandLine: "exit 1" } }],
        created_at: "2026-08-20T10:00:01.000Z",
      }),
      JSON.stringify({
        type: "COMMAND",
        step_index: 2,
        status: "ERROR",
        exit_code: 1,
        error_message: "Boom",
        content: "failed",
        created_at: "2026-08-20T10:00:02.000Z",
      }),
      // Rewind back to step_index 1
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        content: "Good branch reply",
        thinking: "Good branch thinking",
        created_at: "2026-08-20T10:00:05.000Z",
      }),
    ].join("\n");

    const session = parseAntigravity("sess-rewind-clean", jsonl);
    assert.ok(session);
    expect(session.totalTurns).toBe(1);

    const turn = session.turns![0];
    expect(turn.assistantResponse).toBe("Good branch reply");
    expect(turn.assistantResponse).not.toContain("Bad branch reply");
    expect(turn.toolCount).toBe(0);
    expect(turn.errorCount).toBe(0);
    expect(turn.outputTokens).toBe(Math.ceil(Buffer.byteLength("Good branch reply", "utf8") / 4));
    expect(turn.thinkingTokens).toBe(Math.ceil(Buffer.byteLength("Good branch thinking", "utf8") / 4));
  });

  it("ignores conversationId substrings inside non-spawning tool outputs", () => {
    const jsonl = [
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        content: "Read a file containing JSON",
        created_at: "2026-08-20T10:00:00.000Z",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        content: "Reading",
        tool_calls: [{ name: "view_file", arguments: { AbsolutePath: "/repo/sample.json" } }],
        created_at: "2026-08-20T10:00:01.000Z",
      }),
      JSON.stringify({
        type: "MCP_TOOL",
        step_index: 2,
        tool_name: "view_file",
        status: "DONE",
        content: 'File Path: /repo/sample.json\n{"conversationId": "fake-unrelated-id"}',
        created_at: "2026-08-20T10:00:02.000Z",
      }),
    ].join("\n");

    const session = parseAntigravity("sess-no-false-subagent", jsonl);
    assert.ok(session);
    expect(session.subagentIds).toEqual([]);
    const execStep = session.steps?.find((s) => s.category === "execution");
    assert.ok(execStep && execStep.category === "execution");
    expect(execStep.subagentSessionId).toBeUndefined();
  });

  it("streams JSONL files via parseAntigravityFile handling malformed lines and rewind rollbacks", async () => {
    const dir = trackTempDir("ag-stream-");
    const logPath = path.join(dir, "transcript.jsonl");

    const lines: string[] = [];
    lines.push(
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        content: "Start stream test",
        created_at: "2026-08-20T10:00:00.000Z",
      }),
    );
    lines.push("{malformed-json-line");
    for (let i = 1; i <= 200; i++) {
      lines.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: i,
          content: `Step ${i} ${"x".repeat(512)}`,
          created_at: new Date(Date.parse("2026-08-20T10:00:00.000Z") + i * 1000).toISOString(),
        }),
      );
    }
    // Rewind to step 200
    lines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 200,
        content: "Final surviving step 200",
        created_at: "2026-08-20T10:10:00.000Z",
      }),
    );

    fs.writeFileSync(logPath, lines.join("\n"), "utf8");

    const session = await parseAntigravityFile("sess-stream-1", logPath);
    assert.ok(session);
    expect(session.totalTurns).toBe(1);
    const turn = session.turns![0];
    expect(turn.assistantResponse).toContain("Final surviving step 200");
    expect(turn.assistantResponse).not.toContain("Step 200 ");
    expect(turn.steps?.some((s) => s.stepIndex === 200 && s.isUndone)).toBe(true);
    expect(turn.steps?.some((s) => s.stepIndex === 200 && !s.isUndone)).toBe(true);
  });

  it("decodes read-only conversations/<id>.db protobuf fixtures with anti-double-counting and Schema V2 persistence", async () => {
    const brainDir = trackTempDir("ag-usage-brain-");
    const convDir = trackTempDir("ag-usage-conv-");
    const sid = "sess-usage-db-1";

    // Create transcript with steps 0, 1, 2, 3, 4
    const logDir = path.join(brainDir, sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const jsonl = [
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        content: "Compute usage",
        created_at: "2026-08-20T10:00:00.000Z",
      }),
      // Step 1: explicit responseOutputTokens
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        content: "First response",
        thinking: "First thought",
        created_at: "2026-08-20T10:00:01.000Z",
      }),
      // Step 2: duplicate messageId as step 1 (must be deduplicated)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        content: "Duplicate msg step",
        created_at: "2026-08-20T10:00:02.000Z",
      }),
      // Step 3: rawCombinedOutput fallback (output = max(0, 500 - 150) = 350)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        content: "Combined fallback response",
        created_at: "2026-08-20T10:00:03.000Z",
      }),
      // Step 4: supplemented from gen_metadata.data (packed stepIndices [4, 5])
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 4,
        content: "From gen_metadata",
        created_at: "2026-08-20T10:00:04.000Z",
      }),
    ].join("\n");
    fs.writeFileSync(path.join(logDir, "transcript_full.jsonl"), jsonl, "utf8");

    // Create temp conversations/<sid>.db
    const dbPath = path.join(convDir, `${sid}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      const insStep = db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
      insStep.run(
        1,
        encodeStepsMetadata(
          encodeUsage({
            modelEnum: 42,
            inputTokens: 1000,
            rawCombinedOutput: 999, // ignored because responseOutputTokens is explicit
            cacheWriteTokens: 200,
            cacheReadTokens: 800,
            messageId: "msg-step-1",
            thinkingTokens: 50,
            responseOutputTokens: 120,
          }),
        ),
      );
      insStep.run(
        2,
        encodeStepsMetadata(
          encodeUsage({
            inputTokens: 1000,
            cacheWriteTokens: 200,
            cacheReadTokens: 800,
            messageId: "msg-step-1", // duplicate
            thinkingTokens: 50,
            responseOutputTokens: 120,
          }),
        ),
      );
      insStep.run(
        3,
        encodeStepsMetadata(
          encodeUsage({
            inputTokens: 400,
            rawCombinedOutput: 500,
            cacheWriteTokens: 100,
            cacheReadTokens: 300,
            messageId: "msg-step-3",
            thinkingTokens: 150,
          }),
        ),
      );
      const insGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
      insGen.run(
        0,
        encodeGenMetadata(
          [4, 5],
          encodeUsage({
            inputTokens: 250,
            cacheWriteTokens: 0,
            cacheReadTokens: 50,
            messageId: "msg-gen-4",
            thinkingTokens: 20,
            responseOutputTokens: 80,
          }),
          true,
        ),
      );
    } finally {
      db.close();
    }

    const adapter = new AntigravityAdapter({ brainDir, conversationsDir: convDir });
    const sessions = await adapter.discoverSessions();
    expect(sessions.length).toBe(1);
    const session = sessions[0];
    const turn = session.turns![0];
    const steps = turn.steps!;

    const s1 = steps.find((s) => s.stepIndex === 1)!;
    expect(s1.tokenSource).toBe("exact");
    expect(s1.inputTokens).toBe(1000);
    expect(s1.cacheWriteTokens).toBe(200);
    expect(s1.cacheReadTokens).toBe(800);
    expect(s1.contextTokens).toBe(2000); // 1000 + 800 + 200
    expect(s1.thinkingTokens).toBe(50);
    expect(s1.outputTokens).toBe(120);

    // Step 2 deduplicated by messageId -> remains estimated
    const s2 = steps.find((s) => s.stepIndex === 2)!;
    expect(s2.tokenSource).toBe("estimated");

    // Step 3 uses rawCombinedOutput - thinkingTokens fallback
    const s3 = steps.find((s) => s.stepIndex === 3)!;
    expect(s3.tokenSource).toBe("exact");
    expect(s3.outputTokens).toBe(350); // 500 - 150
    expect(s3.contextTokens).toBe(800); // 400 + 300 + 100

    // Step 4 supplemented from gen_metadata.data
    const s4 = steps.find((s) => s.stepIndex === 4)!;
    expect(s4.tokenSource).toBe("exact");
    expect(s4.inputTokens).toBe(250);
    expect(s4.cacheReadTokens).toBe(50);
    expect(s4.contextTokens).toBe(300);
    expect(s4.outputTokens).toBe(80);
    expect(s4.thinkingTokens).toBe(20);

    // Turn totals aggregated from exact steps (1, 3, 4)
    expect(turn.inputTokens).toBe(1000 + 400 + 250);
    expect(turn.outputTokens).toBe(120 + 350 + 80);
    expect(turn.thinkingTokens).toBe(50 + 150 + 20);

    // Persists cleanly into SqliteHistoryStore(":memory:") Schema V2 columns
    const store = new SqliteHistoryStore(":memory:");
    try {
      store.saveSession(session, session.turns, session.steps);
      const hydratedSteps = store.getSteps(sid);
      const h1 = hydratedSteps.find((s) => s.stepIndex === 1)!;
      expect(h1.tokenSource).toBe("exact");
      expect(h1.contextTokens).toBe(2000);
      expect(h1.cacheReadTokens).toBe(800);
      expect(h1.cacheWriteTokens).toBe(200);
      expect(h1.outputTokens).toBe(120);
    } finally {
      store.close();
    }
  });

  it("handles unpacked gen_metadata stepIndices and blocks conversationsDir path traversal", () => {
    const convDir = trackTempDir("ag-usage-unpacked-");
    const usageBytes = encodeUsage({ inputTokens: 100, responseOutputTokens: 25, thinkingTokens: 5 });
    const decoded = decodeGenMetadata(encodeGenMetadata([7, 8], usageBytes, false));
    assert.ok(decoded);
    expect(decoded.stepIndices).toEqual([7, 8]);
    expect(decoded.usage.inputTokens).toBe(100);
    expect(decoded.usage.outputTokens).toBe(25);

    // Path traversal blocked
    expect(readAntigravityUsageDb("../escape", { conversationsDir: convDir }).size).toBe(0);
  });

  it("aborts cleanly on adversarial malformed protobuf wire blobs and falls back to estimated", () => {
    // Truncated varint (continuation bit set at EOF)
    expect(decodeUsageSubmessage(Uint8Array.from([0x10, 0x80]))).toBeNull();
    expect(decodeStepsMetadata(Uint8Array.from([0x4a, 0x80]))).toBeNull();

    // >10-byte varint
    const overlongVarint = Uint8Array.from([0x10, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
    expect(decodeUsageSubmessage(overlongVarint)).toBeNull();

    // Oversized length-delimited field (claims 100 bytes when only 2 exist)
    expect(decodeUsageSubmessage(Uint8Array.from([0x3a, 100, 0x41, 0x42]))).toBeNull();
    // 32-bit overflow length (0xffffffff as varint)
    expect(
      decodeStepsMetadata(concatBytes(pbTag(9, 2), encodeVarint(0xffffffffn), Uint8Array.from([0x01]))),
    ).toBeNull();

    // Invalid wire types 6 and 7
    expect(decodeUsageSubmessage(Uint8Array.from([(1 << 3) | 6, 0x00]))).toBeNull();
    expect(decodeUsageSubmessage(Uint8Array.from([(1 << 3) | 7, 0x00]))).toBeNull();
    expect(decodeStepsMetadata(Uint8Array.from([(9 << 3) | 6, 0x00]))).toBeNull();
    expect(decodeGenMetadata(Uint8Array.from([(2 << 3) | 7, 0x00]))).toBeNull();

    // Truncated fixed-width fields (wire type 1 needs 8 bytes, wire type 5 needs 4 bytes)
    expect(decodeUsageSubmessage(Uint8Array.from([(1 << 3) | 1, 0x01, 0x02]))).toBeNull();
    expect(decodeUsageSubmessage(Uint8Array.from([(1 << 3) | 5, 0x01, 0x02]))).toBeNull();

    // Corrupt DB file falls back seamlessly to estimated
    const convDir = trackTempDir("ag-usage-corrupt-");
    fs.writeFileSync(path.join(convDir, "corrupt-sess.db"), "not a sqlite database");
    expect(readAntigravityUsageDb("corrupt-sess", { conversationsDir: convDir }).size).toBe(0);

    // applyExactUsageToSession is a no-op with empty usage map
    const session = parseAntigravity(
      "corrupt-sess",
      [
        JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "hi" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, content: "hello" }),
      ].join("\n"),
    )!;
    applyExactUsageToSession(session, new Map());
    expect(session.turns![0].steps!.every((s) => s.tokenSource === "estimated")).toBe(true);
  });

  it("invalidates stat-cache once when an artifact changes and skips repeat unchanged scans", async () => {
    const brainDir = trackTempDir("ag-artifact-mtime-");
    const sid = "sess-artifact-cache";
    const sessionDir = path.join(brainDir, sid);
    const logDir = path.join(sessionDir, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });

    const logPath = path.join(logDir, "transcript.jsonl");
    // Omit created_at to also verify dead createdAt === 0 fallback uses stat.mtimeMs
    fs.writeFileSync(
      logPath,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        content: "Artifact cache test",
      }),
      "utf8",
    );
    const logTime = new Date("2026-08-20T10:00:00.000Z");
    fs.utimesSync(logPath, logTime, logTime);

    const artifactPath = path.join(sessionDir, "notes.md");
    fs.writeFileSync(artifactPath, "# Initial notes", "utf8");
    const olderArtifactTime = new Date("2026-08-20T09:55:00.000Z");
    fs.utimesSync(artifactPath, olderArtifactTime, olderArtifactTime);

    const adapter = new AntigravityAdapter(brainDir);

    // Initial discovery
    const first = await adapter.discoverSessions();
    expect(first.length).toBe(1);
    expect(first[0].createdAt).toBe(Math.floor(fs.statSync(logPath).mtimeMs));
    expect(first[0].logMtime).toBe(Math.floor(fs.statSync(logPath).mtimeMs));
    expect(discoverBrainArtifacts(sessionDir)).toEqual(["notes.md"]);

    const cachedStats = new Map<string, { logMtime: number; logSize: number }>();
    cachedStats.set(sid, { logMtime: first[0].logMtime!, logSize: first[0].logSize! });

    // Unchanged -> skipped
    const skipped = await adapter.discoverSessions({ cachedStats });
    expect(skipped.length).toBe(0);

    // Touch artifact newer than transcript -> invalidates cache once
    const newerArtifactTime = new Date("2026-08-20T12:00:00.000Z");
    fs.writeFileSync(artifactPath, "# Updated notes", "utf8");
    fs.utimesSync(artifactPath, newerArtifactTime, newerArtifactTime);

    const refreshed = await adapter.discoverSessions({ cachedStats });
    expect(refreshed.length).toBe(1);
    expect(refreshed[0].logMtime).toBe(Math.floor(fs.statSync(artifactPath).mtimeMs));

    // Persist new effectiveMtime -> repeat scan skips again (no infinite cache-miss loop)
    cachedStats.set(sid, { logMtime: refreshed[0].logMtime!, logSize: refreshed[0].logSize! });
    const skippedAgain = await adapter.discoverSessions({ cachedStats });
    expect(skippedAgain.length).toBe(0);
  });

  it("blocks path traversal on getInbox and getSessionArtifactDir", () => {
    const brainDir = trackTempDir("ag-traversal-");
    const adapter = new AntigravityAdapter(brainDir);

    expect(adapter.getSessionArtifactDir("../escape")).toBeNull();
    expect(adapter.getSessionArtifactDir("..\\escape")).toBeNull();
    expect(adapter.getInbox("../escape")).toEqual({ pendingCount: 0, undelivered: [] });
    expect(adapter.getInbox("..\\escape")).toEqual({ pendingCount: 0, undelivered: [] });
  });
});
