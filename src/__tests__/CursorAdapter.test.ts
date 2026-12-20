import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "vitest";
import { CursorAdapter, parseCursorComposer } from "../adapters/cursor/index.js";
import { SqliteHistoryStore } from "../db.js";

describe("CursorAdapter & parseCursorComposer", () => {
  const tempDirs: string[] = [];

  function createTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("should preserve all consecutive AI bubbles, thinking blocks, tool calls, and filesTouched in a single turn", () => {
    const session = parseCursorComposer("comp-multi", {
      name: "Multi-bubble turn",
      workspacePath: "file:///d:/Projects/demo-app",
      createdAt: 1000,
      conversation: [
        { type: 1, text: "Inspect and update router", createdAt: 1000 },
        {
          type: 2,
          text: "First I will read router.ts.",
          thinking: { text: "Need to inspect routes." },
          createdAt: 1010,
          toolFormerData: {
            name: "read_file",
            params: JSON.stringify({ file_path: "d:\\Projects\\demo-app\\src\\router.ts" }),
            status: "success",
            result: { ok: true, lines: 42 },
          },
        },
        {
          sender: "assistant",
          text: "Now running tests.",
          createdAt: 1020,
          toolFormerData: {
            name: "run_command",
            params: { command: "pnpm test", target_file: "d:\\Projects\\demo-app\\src\\router.test.ts" },
            status: "running",
            result: undefined,
          },
        },
        {
          type: "ai",
          text: "Command failed on retry.",
          createdAt: 1030,
          toolFormerData: {
            name: "execute_command",
            params: JSON.stringify({ command: "pnpm check" }),
            status: "failed",
            error: { message: "exit 1" },
          },
        },
      ],
    });

    assert.ok(session);
    assert.strictEqual(session.projectPath, "d:/Projects/demo-app");
    assert.strictEqual(session.turns?.length, 1);

    const turn = session.turns![0];
    assert.strictEqual(
      turn.assistantResponse,
      "First I will read router.ts.\nNow running tests.\nCommand failed on retry.",
    );
    assert.strictEqual(turn.toolCount, 3);
    assert.strictEqual(turn.errorCount, 1);
    assert.strictEqual(turn.durationMs, 30);

    const execSteps = turn.steps!.filter((s) => s.category === "execution");
    assert.strictEqual(execSteps.length, 3);
    assert.strictEqual(execSteps[0].status, "DONE");
    assert.strictEqual(execSteps[0].toolResult, JSON.stringify({ ok: true, lines: 42 }));
    assert.strictEqual(execSteps[0].filePath, "d:/Projects/demo-app/src/router.ts");

    assert.strictEqual(execSteps[1].status, "PENDING");
    assert.strictEqual(execSteps[1].kind, "command");
    assert.strictEqual(execSteps[1].filePath, "d:/Projects/demo-app/src/router.test.ts");

    assert.strictEqual(execSteps[2].status, "ERROR");
    assert.strictEqual(execSteps[2].errorMessage, JSON.stringify({ message: "exit 1" }));

    assert.deepStrictEqual(session.filesTouched, [
      "d:/Projects/demo-app/src/router.ts",
      "d:/Projects/demo-app/src/router.test.ts",
    ]);

    const userStep = turn.steps!.find((s) => s.category === "user");
    const agentStep = turn.steps!.find((s) => s.category === "agent");
    assert.strictEqual(userStep?.tokenSource, "estimated");
    assert.strictEqual(agentStep?.tokenSource, "estimated");
    assert.ok((userStep?.inputTokens ?? 0) > 0);
    assert.ok((agentStep?.outputTokens ?? 0) > 0);
  });

  it("should guard invalid (NaN) timestamps and persist object toolResult to SqliteHistoryStore without error", () => {
    const session = parseCursorComposer("comp-nan", {
      createdAt: "not-a-valid-date",
      conversation: [
        { type: 1, text: "Hello", createdAt: Number.NaN },
        {
          type: 2,
          text: "World",
          createdAt: "invalid-timestamp",
          toolFormerData: {
            name: "mcp_query",
            params: JSON.stringify({ q: "test" }),
            status: "completed",
            result: { nested: { count: 3 } },
          },
        },
      ],
    });

    assert.ok(session);
    assert.ok(Number.isFinite(session.createdAt));
    assert.ok(Number.isFinite(session.lastActiveAt!));
    for (const step of session.steps!) {
      assert.ok(Number.isFinite(step.createdAt!));
    }

    const store = new SqliteHistoryStore(":memory:");
    try {
      store.saveSession(session, session.turns, session.steps);
      const savedSteps = store.getSteps("comp-nan");
      const execStep = savedSteps.find((s) => s.category === "execution");
      assert.ok(execStep);
      assert.strictEqual(execStep.toolResult, JSON.stringify({ nested: { count: 3 } }));
    } finally {
      store.close();
    }
  });

  it("should guard wsId against path traversal when resolving workspace.json", async () => {
    const rootDir = createTempDir("cursor-ws-traversal-");
    const globalStorageDir = path.join(rootDir, "User", "globalStorage");
    const wsStorageDir = path.join(rootDir, "User", "workspaceStorage");
    const validWsDir = path.join(wsStorageDir, "ws-valid");
    const outsideDir = path.join(rootDir, "outside-secret");

    fs.mkdirSync(globalStorageDir, { recursive: true });
    fs.mkdirSync(validWsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(
      path.join(validWsDir, "workspace.json"),
      JSON.stringify({ folder: "file:///d:/Projects/valid-repo" }),
    );
    fs.writeFileSync(
      path.join(outsideDir, "workspace.json"),
      JSON.stringify({ folder: "file:///d:/Projects/should-not-leak" }),
    );

    const dbPath = path.join(globalStorageDir, "state.vscdb");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
      `);
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "composerData:comp-valid",
        JSON.stringify({
          createdAt: 1000,
          workspaceIdentifier: { id: "ws-valid" },
          fullConversationHeadersOnly: [{ bubbleId: "b1" }],
        }),
      );
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "bubbleId:comp-valid:b1",
        JSON.stringify({ type: 1, text: "valid ws", createdAt: 1000 }),
      );
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "composerData:comp-traversal",
        JSON.stringify({
          createdAt: 1000,
          workspaceIdentifier: { id: "../../outside-secret" },
          fullConversationHeadersOnly: [{ bubbleId: "b1" }],
        }),
      );
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "bubbleId:comp-traversal:b1",
        JSON.stringify({ type: 1, text: "traversal attempt", createdAt: 1000 }),
      );
    } finally {
      db.close();
    }

    const adapter = new CursorAdapter(dbPath);
    const sessions = await adapter.discoverSessions();
    const valid = sessions.find((s) => s.id === "comp-valid");
    const traversal = sessions.find((s) => s.id === "comp-traversal");

    assert.ok(valid);
    assert.strictEqual(valid.projectPath, "d:/Projects/valid-repo");
    assert.ok(traversal);
    assert.strictEqual(traversal.projectPath, null);
  });

  it("should retrieve and parse > 500 bubbles (505) across multiple 500-key batched IN queries", async () => {
    const tempDir = createTempDir("cursor-batch-505-");
    const dbPath = path.join(tempDir, "state.vscdb");
    const db = new DatabaseSync(dbPath);
    const totalBubbles = 505;

    try {
      db.exec(`
        CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
      `);
      db.exec("BEGIN;");
      const headers: Array<{ bubbleId: string }> = [];
      const insertStmt = db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)");

      for (let idx = 0; idx < totalBubbles; idx++) {
        const bubbleId = `b-${idx}`;
        headers.push({ bubbleId });
        const bubble =
          idx === 0
            ? { type: 1, text: "Start huge turn", createdAt: 1000 }
            : { type: 2, text: `Reply ${idx}`, createdAt: 1000 + idx };
        insertStmt.run(`bubbleId:comp-505:${bubbleId}`, JSON.stringify(bubble));
      }

      insertStmt.run(
        "composerData:comp-505",
        JSON.stringify({
          createdAt: 1000,
          fullConversationHeadersOnly: headers,
        }),
      );
      db.exec("COMMIT;");
    } finally {
      db.close();
    }

    const adapter = new CursorAdapter(dbPath);
    const sessions = await adapter.discoverSessions();
    assert.strictEqual(sessions.length, 1);
    assert.strictEqual(sessions[0].id, "comp-505");
    // 1 user bubble + 504 AI bubbles = 505 steps in 1 turn
    assert.strictEqual(sessions[0].turns?.length, 1);
    assert.strictEqual(sessions[0].steps?.length, totalBubbles);
    assert.ok(sessions[0].turns![0].assistantResponse.includes("Reply 1"));
    assert.ok(sessions[0].turns![0].assistantResponse.includes("Reply 504"));
  });

  it("should stat-cache unchanged state.vscdb via lastDbRuns and SqliteHistoryStore.getSessionLogStats()", async () => {
    const tempDir = createTempDir("cursor-stat-cache-");
    const dbPath = path.join(tempDir, "state.vscdb");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);");
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "composerData:comp-cache",
        JSON.stringify({
          createdAt: 2000,
          fullConversationHeadersOnly: [{ bubbleId: "b1" }, { bubbleId: "b2" }],
        }),
      );
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "bubbleId:comp-cache:b1",
        JSON.stringify({ type: 1, text: "Prompt", createdAt: 2000 }),
      );
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "bubbleId:comp-cache:b2",
        JSON.stringify({ type: 2, text: "Answer", createdAt: 2005 }),
      );
    } finally {
      db.close();
    }

    const stat = fs.statSync(dbPath);
    const expectedMtime = Math.floor(stat.mtimeMs);
    const expectedSize = stat.size;

    const adapter = new CursorAdapter(dbPath);
    const store = new SqliteHistoryStore(":memory:");
    try {
      // 1. Stateless call (no cachedStats) always returns parsed sessions
      const first = await adapter.discoverSessions();
      assert.strictEqual(first.length, 1);
      assert.strictEqual(first[0].logMtime, expectedMtime);
      assert.strictEqual(first[0].logSize, expectedSize);

      store.saveSession(first[0], first[0].turns, first[0].steps);
      const cachedStats = store.getSessionLogStats();
      assert.deepStrictEqual(cachedStats.get("comp-cache"), {
        logMtime: expectedMtime,
        logSize: expectedSize,
      });

      // 2. Repeat call with matching cachedStats skips unchanged DB
      const skipped = await adapter.discoverSessions({ cachedStats });
      assert.strictEqual(skipped.length, 0);

      // 3. Call without cachedStats remains stateless and returns sessions
      const statelessAgain = await adapter.discoverSessions();
      assert.strictEqual(statelessAgain.length, 1);

      // 4. Withholding logMtime/entry from cachedStats forces re-parse
      const withheldStats = new Map<string, { logMtime: number; logSize: number }>();
      const reparsed = await adapter.discoverSessions({ cachedStats: withheldStats });
      assert.strictEqual(reparsed.length, 1);

      // 5. Force=true bypasses stat-cache even when cachedStats matches
      const forced = await adapter.discoverSessions({ cachedStats, force: true });
      assert.strictEqual(forced.length, 1);
    } finally {
      store.close();
    }
  });

  it("should enforce static vendor isolation across storage, search, and index", () => {
    const srcRoot = path.resolve(import.meta.dirname, "..");
    const filesToCheck: string[] = [];

    const storageDir = path.join(srcRoot, "storage");
    for (const entry of fs.readdirSync(storageDir)) {
      if (entry.endsWith(".ts")) {
        filesToCheck.push(path.join(storageDir, entry));
      }
    }
    filesToCheck.push(path.join(srcRoot, "search.ts"));
    filesToCheck.push(path.join(srcRoot, "index.ts"));

    const concreteImportPattern = /adapters\/(?:antigravity|cursor)\//i;
    const legacyAdapterImportPattern = /adapters\/(?:Antigravity|Cursor|SessionParser)(?:\.js)?["']/;

    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, "utf-8");
      assert.strictEqual(
        concreteImportPattern.test(content),
        false,
        `${filePath} must not import concrete vendor adapters`,
      );
      assert.strictEqual(
        legacyAdapterImportPattern.test(content),
        false,
        `${filePath} must not import removed legacy adapters`,
      );
    }

    const indexContent = fs.readFileSync(path.join(srcRoot, "index.ts"), "utf-8");
    assert.strictEqual(
      indexContent.includes(".gemini/antigravity/brain") || indexContent.includes(".gemini\\antigravity\\brain"),
      false,
      "src/index.ts must not hardcode .gemini/antigravity/brain paths",
    );
  });
});
