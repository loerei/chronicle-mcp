import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HistoryAdapter, SessionData, StepData, TurnData } from "../adapters/types.js";
import { loadConfig } from "../config.js";
import { SqliteHistoryStore, setStore } from "../db.js";
import { EMBEDDING_DIMENSION } from "../embeddings.js";
import { logger } from "../logger.js";
import { queryTranscript } from "../search.js";

describe("QueryTranscript Unit & Integration Suite", () => {
  let dbPath: string;
  let store: SqliteHistoryStore;
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-query-test-"));
    dbPath = path.join(tempDir, `test_query_transcript_${Date.now()}.db`);
    store = new SqliteHistoryStore(dbPath);
    setStore(store);

    // Seed test session data
    const session: SessionData = {
      id: "sess-query-test-1",
      title: "Test Query Transcript Session",
      adapter: "antigravity",
      projectPath: "d:/Projects/chronicle-mcp",
      firstPrompt: "Fix bug in patch_file tool execution",
      createdAt: 1000,
      lastActiveAt: 2000,
    };
    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Fix bug in patch_file tool execution",
        assistantResponse: "I will patch the file using patch_file.",
        turnText: "Fix bug in patch_file tool execution I will patch the file using patch_file.",
        turnVector: new Float32Array(EMBEDDING_DIMENSION),
        inputTokens: 10,
        outputTokens: 10,
        thinkingTokens: 20,
        toolCount: 1,
        errorCount: 0,
        durationMs: 100,
        isUndone: false,
        createdAt: 1000,
      },
      {
        turnIndex: 2,
        userPrompt: "Run verification tests",
        assistantResponse: "Tests completed successfully.",
        turnText: "Run verification tests Tests completed successfully.",
        turnVector: new Float32Array(EMBEDDING_DIMENSION),
        inputTokens: 10,
        outputTokens: 10,
        thinkingTokens: 10,
        toolCount: 1,
        errorCount: 0,
        durationMs: 50,
        isUndone: false,
        createdAt: 2000,
      },
    ];
    const steps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        stepOrder: 1,
        category: "agent",
        status: "DONE",
        thinking: "Analyzing file contents and patch delta.",
        createdAt: 1100,
        isUndone: false,
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        stepOrder: 2,
        category: "execution",
        kind: "mcp",
        status: "DONE",
        toolName: "patch_file",
        serverName: "patchitright",
        filePath: "src/index.ts",
        toolArgs: JSON.stringify({ target_file: "src/index.ts" }),
        toolResult: "Successfully patched src/index.ts",
        toolDurationMs: 80,
        createdAt: 1100,
        isUndone: false,
      },
      {
        stepIndex: 2,
        turnIndex: 2,
        stepOrder: 1,
        category: "execution",
        kind: "command",
        status: "DONE",
        toolName: "run_command",
        filePath: "src/index.ts",
        toolArgs: JSON.stringify({ command: "npm test" }),
        toolResult: "Pass: 10 tests",
        toolDurationMs: 40,
        createdAt: 2100,
        isUndone: false,
      },
    ];
    store.saveSession(session, turns, steps);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    try {
      store.close();
    } catch {}
    setStore(null as unknown as SqliteHistoryStore);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("should format compact disclosure by default", async () => {
    const res = await queryTranscript({ sessionId: "sess-query-test-1" });
    assert.ok(res.text.includes("[Turn 1]"));
    assert.ok(res.text.includes("[Turn 2]"));
    assert.ok(res.text.includes("- [patchitright/patch_file] `src/index.ts` - DONE (80ms)"));
    assert.ok(res.text.includes("Fix bug in patch_file"));
  });

  it("should format full disclosure with thinking and tool results", async () => {
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: "full",
    });
    assert.ok(res.text.includes("[Turn 1]"));
    assert.ok(res.text.includes("Analyzing file contents and patch delta."));
    assert.ok(res.text.includes("Successfully patched src/index.ts"));
  });

  it("should format dialogue-only disclosure without executions", async () => {
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      detailLevel: { dialogue: "both", executions: "off" },
    });
    assert.ok(res.text.includes("Fix bug in patch_file tool execution"));
    assert.ok(res.text.includes("I will patch the file using patch_file."));
    assert.ok(!res.text.includes("patchitright/patch_file"));
  });

  it("should support granular detailLevel object: dialogue both and executions summary", async () => {
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "both", executions: "summary" },
    });
    assert.ok(res.text.includes("[Turn 1]"));
    assert.ok(res.text.includes("**User**:\nFix bug in patch_file tool execution"));
    assert.ok(res.text.includes("**Assistant**:\nI will patch the file using patch_file."));
    assert.ok(res.text.includes("- [patchitright/patch_file] `src/index.ts` - DONE (80ms)"));
    assert.ok(!res.text.includes("Successfully patched src/index.ts"));
    assert.ok(!res.text.includes("Analyzing file contents and patch delta."));
  });

  it("should support granular detailLevel object: dialogue both with maxFieldChars and executions both without implicit thinking", async () => {
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "both", executions: "both" },
      maxFieldChars: 200,
    });
    assert.ok(res.text.includes("[Turn 1]"));
    assert.ok(res.text.includes("**User**: Fix bug in patch_file"));
    assert.ok(res.text.includes("#### Tool Call: `patchitright/patch_file` (DONE)"));
    assert.ok(res.text.includes("Successfully patched src/index.ts"));
    assert.ok(!res.text.includes("Analyzing file contents and patch delta."));
    assert.ok(res.text.includes("**Assistant**: I will patch the file using patch_file."));
  });

  it("should support independent dialogue user/assistant and executions args/result/error splits", async () => {
    const userOnly = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "user", executions: "off" },
    });
    expect(userOnly.text).toContain("Fix bug in patch_file tool execution");
    expect(userOnly.text).not.toContain("I will patch the file");

    const assistantOnly = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "assistant", executions: "off" },
    });
    expect(assistantOnly.text).toContain("I will patch the file using patch_file.");
    expect(assistantOnly.text).not.toContain("Fix bug in patch_file");

    const argsOnly = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "off", executions: "args" },
    });
    expect(argsOnly.text).toContain("target_file");
    expect(argsOnly.text).not.toContain("Successfully patched src/index.ts");

    const resultOnly = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "off", executions: "result" },
    });
    expect(resultOnly.text).toContain("Successfully patched src/index.ts");
    expect(resultOnly.text).not.toContain("target_file");

    const errSess = "sess-qt-err-split";
    store.saveSession(
      { id: errSess, adapter: "antigravity", title: "Err Split", createdAt: 5000, firstPrompt: "run" },
      [{ turnIndex: 1, userPrompt: "run", assistantResponse: "failed", createdAt: 5000 }],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "execution",
          kind: "command",
          status: "DONE",
          toolName: "ok_cmd",
          toolResult: "ok-body",
          createdAt: 5001,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          category: "execution",
          kind: "command",
          status: "ERROR",
          toolName: "bad_cmd",
          exitCode: 2,
          errorMessage: "Permission denied on target file",
          toolResult: "hidden-result",
          createdAt: 5002,
        },
      ],
    );

    const errOnly = await queryTranscript({
      sessionId: errSess,
      detailLevel: { dialogue: "off", executions: "error" },
    });
    expect(errOnly.text).toContain("bad_cmd");
    expect(errOnly.text).toContain("Permission denied on target file");
    expect(errOnly.text).toContain("exit: 2");
    expect(errOnly.text).not.toContain("ok_cmd");
    expect(errOnly.text).not.toContain("hidden-result");
  });

  it("should reject all-off detailLevel and invalid preset strings", async () => {
    const allOff = await queryTranscript({
      sessionId: "sess-query-test-1",
      detailLevel: { dialogue: "off", executions: "off", thinking: false, system: false },
    });
    expect(allOff).toMatchObject({ isError: true, errorCode: "INVALID_ARGUMENT", truncated: false, charCount: 0 });

    const badPreset = await queryTranscript({
      sessionId: "sess-query-test-1",
      detailLevel: "summary" as unknown as "compact",
    });
    expect(badPreset).toMatchObject({ isError: true, errorCode: "INVALID_ARGUMENT", truncated: false, charCount: 0 });
  });

  it("should handle turn slicing with negative indexing", async () => {
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: -1,
    });
    assert.ok(res.text.includes("[Turn 2]"));
    assert.ok(!res.text.includes("[Turn 1]"));
  });

  it("should export transcript to JSON on disk", async () => {
    const jsonPath = path.join(tempDir, "test_transcript_export.json");
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      output: jsonPath,
    });
    expect(res.text).toContain("Exported to [");
    assert.ok(fs.existsSync(jsonPath));
    const content = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    assert.strictEqual(content.sessionId, "sess-query-test-1");
    assert.strictEqual(content.turnCount, 2);
  });

  it("should export transcript to Markdown on disk", async () => {
    const mdPath = path.join(tempDir, "test_transcript_export.md");
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      output: mdPath,
    });
    expect(res.text).toContain("Exported to [");
    assert.ok(fs.existsSync(mdPath));
    const content = fs.readFileSync(mdPath, "utf8");
    assert.ok(content.includes("[Turn 1]"));
    assert.ok(content.includes("[Turn 2]"));
  });

  it("forwards options.format into writeConfinedOutput and rejects mismatched extension", async () => {
    const dirWithTrailingSep = `${path.join(tempDir, "fmt-dir")}${path.sep}`;
    fs.mkdirSync(dirWithTrailingSep, { recursive: true });
    const dirRes = await queryTranscript({
      sessionId: "sess-query-test-1",
      format: "json",
      output: dirWithTrailingSep,
    });
    expect(dirRes.isError).not.toBe(true);
    const createdFiles = fs.readdirSync(dirWithTrailingSep);
    expect(createdFiles).toHaveLength(1);
    expect(createdFiles[0].endsWith(".json")).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(path.join(dirWithTrailingSep, createdFiles[0]), "utf8"));
    expect(parsed.sessionId).toBe("sess-query-test-1");

    const mismatchRes = await queryTranscript({
      sessionId: "sess-query-test-1",
      format: "json",
      output: path.join(tempDir, "report.md"),
    });
    expect(mismatchRes).toMatchObject({
      isError: true,
      errorCode: "INVALID_OUTPUT_PATH",
      truncated: false,
      charCount: 0,
    });
  });

  it("should filter steps by toolName", async () => {
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      toolFilter: { name: "patch_file" },
    });
    assert.ok(res.text.includes("patchitright/patch_file"));
    assert.ok(!res.text.includes("run_command"));
  });

  it("should filter steps by filePath", async () => {
    const res = await queryTranscript({
      sessionId: "sess-query-test-1",
      filePath: "src/index.ts",
    });
    assert.ok(res.text.includes("src/index.ts"));
  });

  it("matches canonical turnIndex when Turn 1 is undone", async () => {
    const undoneSessionId = "sess-query-undone-1";
    store.saveSession(
      {
        id: undoneSessionId,
        title: "Undone Turn Session",
        adapter: "antigravity",
        projectPath: "d:/Projects/chronicle-mcp",
        firstPrompt: "First undone turn",
        createdAt: 3000,
        lastActiveAt: 4000,
      },
      [
        {
          turnIndex: 1,
          userPrompt: "First undone turn",
          assistantResponse: "Undone response",
          turnText: "First undone turn Undone response",
          isUndone: true,
          createdAt: 3000,
        },
        {
          turnIndex: 2,
          userPrompt: "Second active turn",
          assistantResponse: "Active response",
          turnText: "Second active turn Active response",
          isUndone: false,
          createdAt: 3500,
        },
      ],
      [
        {
          stepIndex: 1,
          turnIndex: 2,
          stepOrder: 1,
          category: "system",
          type: "CHECKPOINT",
          status: "DONE",
          content: "Compaction summary payload",
          isUndone: false,
          createdAt: 3600,
        },
      ],
    );

    const res = await queryTranscript({
      sessionId: undoneSessionId,
      turnIndex: 2,
      detailLevel: "compact",
    });
    assert.ok(res.text.includes("### [Turn 2]"));
    assert.ok(res.text.includes("Second active turn"));

    // Undone badge surfaced when includeUndone: true
    const withUndone = await queryTranscript({
      sessionId: undoneSessionId,
      includeUndone: true,
      detailLevel: "compact",
    });
    expect(withUndone.text).toContain("### [Turn 1] [UNDONE]");
  });

  it("omits Executions block in dialogue-only mode and decouples system/thinking rendering", async () => {
    const dialogueOnly = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "both", executions: "off", thinking: false, system: false },
    });
    assert.ok(!dialogueOnly.text.includes("**Executions**:"));
    assert.ok(!dialogueOnly.text.includes("[user]"));
    assert.ok(!dialogueOnly.text.includes("[agent]"));

    const sysOnly = await queryTranscript({
      sessionId: "sess-query-undone-1",
      turnIndex: 2,
      detailLevel: { dialogue: "off", executions: "off", thinking: false, system: true },
    });
    assert.ok(sysOnly.text.includes("System Event: CHECKPOINT"));
    assert.ok(sysOnly.text.includes("Compaction summary payload"));

    const thinkWithSummary = await queryTranscript({
      sessionId: "sess-query-test-1",
      turnIndex: 1,
      detailLevel: { dialogue: "off", executions: "summary", thinking: true, system: false },
    });
    expect(thinkWithSummary.text).toContain("Analyzing file contents and patch delta.");
    expect(thinkWithSummary.text).toContain("patchitright/patch_file");
  });

  it("supports step slicing, omitEmptyTurns, inline format: json, fields projection, maxFieldChars: 0, and maxTotalChars cursor", async () => {
    const multiStepSess = "sess-qt-multistep";
    const bigText = "X".repeat(600);
    store.saveSession(
      { id: multiStepSess, adapter: "antigravity", title: "Multi Step", createdAt: 6000, firstPrompt: bigText },
      [
        { turnIndex: 1, userPrompt: bigText, assistantResponse: "done1", createdAt: 6000 },
        { turnIndex: 2, userPrompt: "second", assistantResponse: "done2", createdAt: 6500 },
      ],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "execution",
          kind: "command",
          status: "DONE",
          toolName: "step_one",
          toolResult: "res-1",
          createdAt: 6010,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          category: "execution",
          kind: "command",
          status: "DONE",
          toolName: "step_two",
          toolResult: "res-2",
          createdAt: 6020,
        },
        {
          stepIndex: 3,
          turnIndex: 1,
          category: "execution",
          kind: "command",
          status: "DONE",
          toolName: "step_three",
          toolResult: "res-3",
          createdAt: 6030,
        },
        {
          stepIndex: 10,
          turnIndex: 2,
          category: "execution",
          kind: "command",
          status: "DONE",
          toolName: "step_ten",
          toolResult: "res-10",
          createdAt: 6510,
        },
      ],
    );

    const slicedSteps = await queryTranscript({
      sessionId: multiStepSess,
      startStep: 2,
      endStep: 3,
      detailLevel: { dialogue: "off", executions: "both" },
    });
    expect(slicedSteps.text).toContain("step_two");
    expect(slicedSteps.text).toContain("step_three");
    expect(slicedSteps.text).not.toContain("step_one");
    expect(slicedSteps.text).not.toContain("[Turn 2]"); // omitEmptyTurns default true when step filter set

    const keepEmpty = await queryTranscript({
      sessionId: multiStepSess,
      startStep: 2,
      endStep: 3,
      omitEmptyTurns: false,
      detailLevel: { dialogue: "user", executions: "summary" },
    });
    expect(keepEmpty.text).toContain("[Turn 2]");

    const unlimited = await queryTranscript({
      sessionId: multiStepSess,
      turnIndex: 1,
      detailLevel: "compact",
      maxFieldChars: 0,
    });
    expect(unlimited.text).toContain(bigText);

    const budgeted = await queryTranscript({
      sessionId: multiStepSess,
      detailLevel: "full",
      maxFieldChars: 0,
      maxTotalChars: 200,
    });
    expect(budgeted.truncated).toBe(true);
    expect(budgeted.text).toContain("startTurn=");

    const inlineJson = await queryTranscript({
      sessionId: multiStepSess,
      format: "json",
      fields: ["localTurnIndex", "sessionId"],
      order: "reverse_chronological",
    });
    const parsed = JSON.parse(inlineJson.text);
    expect(parsed.order).toBe("reverse_chronological");
    expect(parsed.turns.map((t: { localTurnIndex: number }) => t.localTurnIndex)).toEqual([2, 1]);
    expect(Object.keys(parsed.turns[0]).sort()).toEqual(["localTurnIndex", "sessionId"]);
  });

  it("performs case-insensitive literal matchText safely without RegExp compilation", async () => {
    const matchSess = "sess-qt-match";
    store.saveSession(
      { id: matchSess, adapter: "antigravity", title: "Match Test", createdAt: 7000, firstPrompt: "intro" },
      [
        {
          turnIndex: 1,
          userPrompt: `${"a".repeat(30)}!`,
          assistantResponse: "contains literal (a+)+$ and [unclosed bracket",
          createdAt: 7000,
        },
        {
          turnIndex: 2,
          userPrompt: "unrelated prompt",
          assistantResponse: "unrelated answer",
          createdAt: 7100,
        },
      ],
      [],
    );

    const neg = await queryTranscript({
      sessionId: matchSess,
      matchText: "(a+)+$",
      detailLevel: { dialogue: "user", executions: "off" },
    });
    expect(neg.text).not.toContain("[Turn 1]");
    expect(neg.text).not.toContain("[Turn 2]");

    const posRegexChars = await queryTranscript({
      sessionId: matchSess,
      matchText: "(A+)+$",
      detailLevel: { dialogue: "assistant", executions: "off" },
    });
    expect(posRegexChars.text).toContain("[Turn 1]");
    expect(posRegexChars.text).toContain("(a+)+$");
    expect(posRegexChars.text).not.toContain("[Turn 2]");

    const posUnclosed = await queryTranscript({
      sessionId: matchSess,
      matchText: "[UNCLOSED",
      detailLevel: { dialogue: "assistant", executions: "off" },
    });
    expect(posUnclosed.text).toContain("[Turn 1]");
    expect(posUnclosed.text).toContain("[unclosed");
  });

  it("resolves negative and mixed-sign startTurn/endTurn on sparse canonical indices in single-session and subtree modes", async () => {
    const sparseId = "sess-qt-sparse-root";
    const childId = "sess-qt-sparse-child";
    store.saveSession(
      { id: sparseId, adapter: "antigravity", title: "Sparse Root", createdAt: 8000, firstPrompt: "t2" },
      [
        { turnIndex: 2, userPrompt: "turn two", assistantResponse: "a2", createdAt: 8000 },
        { turnIndex: 5, userPrompt: "turn five", assistantResponse: "a5", createdAt: 8100 },
        { turnIndex: 8, userPrompt: "turn eight", assistantResponse: "a8", createdAt: 8200 },
      ],
      [],
    );
    store.saveSession(
      {
        id: childId,
        adapter: "antigravity",
        title: "Sparse Child",
        parentId: sparseId,
        rootId: sparseId,
        depth: 1,
        createdAt: 8050,
        firstPrompt: "c1",
      },
      [{ turnIndex: 1, userPrompt: "child turn", assistantResponse: "ac1", createdAt: 8050 }],
      [],
    );

    const extractTurns = (text: string) => [...text.matchAll(/### \[Turn (\d+)\]/g)].map((m) => Number(m[1]));

    expect(extractTurns((await queryTranscript({ sessionId: sparseId, startTurn: 2, endTurn: -1 })).text)).toEqual([
      2, 5, 8,
    ]);
    expect(extractTurns((await queryTranscript({ sessionId: sparseId, startTurn: 5, endTurn: -1 })).text)).toEqual([
      5, 8,
    ]);
    expect(extractTurns((await queryTranscript({ sessionId: sparseId, startTurn: -1, endTurn: 1 })).text)).toEqual([]);
    expect(extractTurns((await queryTranscript({ sessionId: sparseId, startTurn: -10, endTurn: -6 })).text)).toEqual(
      [],
    );
    expect(extractTurns((await queryTranscript({ sessionId: sparseId, endTurn: -10 })).text)).toEqual([]);
    expect(extractTurns((await queryTranscript({ sessionId: sparseId, startTurn: -10, endTurn: -1 })).text)).toEqual([
      2, 5, 8,
    ]);
    expect(
      extractTurns(
        (
          await queryTranscript({
            sessionId: sparseId,
            startTurn: 5,
            endTurn: -1,
            order: "reverse_chronological",
          })
        ).text,
      ),
    ).toEqual([8, 5]);

    // Subtree mode (4 total turns sorted chronologically: unified 1..4)
    expect(
      extractTurns(
        (await queryTranscript({ sessionId: sparseId, includeSubtree: true, startTurn: 2, endTurn: -1 })).text,
      ),
    ).toEqual([2, 3, 4]);
    expect(
      extractTurns(
        (await queryTranscript({ sessionId: sparseId, includeSubtree: true, startTurn: -10, endTurn: -6 })).text,
      ),
    ).toEqual([]);
    expect(
      extractTurns(
        (await queryTranscript({ sessionId: sparseId, includeSubtree: true, startTurn: -1, endTurn: 1 })).text,
      ),
    ).toEqual([]);
    expect(
      extractTurns(
        (
          await queryTranscript({
            sessionId: sparseId,
            includeSubtree: true,
            startTurn: 2,
            endTurn: -1,
            order: "reverse_chronological",
          })
        ).text,
      ),
    ).toEqual([4, 3, 2]);
  });

  it("rejects invalid ingress numeric bounds with INVALID_ARGUMENT while preserving turnIndex: 0 and lastTurns <= 0 empty output", async () => {
    const invalidCases = [
      { startTurn: 0 },
      { endTurn: 0 },
      { startTurn: 0, endTurn: 2 },
      { startTurn: 1.5 },
      { startTurn: Number.NaN },
      { endTurn: Number.POSITIVE_INFINITY },
      { startTurn: 0, includeSubtree: true },
      { turnIndex: -1.5 },
      { turnIndex: 1.5, includeSubtree: true },
      { turnIndex: Number.NaN },
      { lastTurns: Number.NaN },
      { lastTurns: Number.POSITIVE_INFINITY },
      { lastTurns: 1.5 },
      { startStep: -1 },
      { startStep: 1.5 },
      { startStep: Number.NaN },
      { stepIndex: -1 },
      { startStep: 20, endStep: 5 },
    ];

    for (const c of invalidCases) {
      const res = await queryTranscript({ sessionId: "sess-query-test-1", ...c });
      expect(res, `expected INVALID_ARGUMENT for ${JSON.stringify(c)}`).toMatchObject({
        isError: true,
        errorCode: "INVALID_ARGUMENT",
        truncated: false,
        charCount: 0,
      });
    }

    const zeroTurn = await queryTranscript({ sessionId: "sess-query-test-1", turnIndex: 0 });
    expect(zeroTurn.isError).not.toBe(true);
    expect(zeroTurn.text).toBe("");

    const zeroLast = await queryTranscript({ sessionId: "sess-query-test-1", lastTurns: 0 });
    expect(zeroLast.isError).not.toBe(true);
    expect(zeroLast.text).toBe("");
  });

  it("performs selective zstd decompression strictly from resolved detail levels even when matchText is set", async () => {
    const zstdSess = "sess-qt-zstd";
    const bigArgs = JSON.stringify({ payload: "A".repeat(300), needle: "ARG_NEEDLE" });
    const bigResult = `RESULT_${"B".repeat(300)}`;
    const bigThinking = `THINK_${"C".repeat(300)}`;
    store.saveSession(
      { id: zstdSess, adapter: "antigravity", title: "Zstd Selectivity", createdAt: 9000, firstPrompt: "go" },
      [{ turnIndex: 1, userPrompt: "go", assistantResponse: "done", createdAt: 9000 }],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "agent",
          status: "DONE",
          thinking: bigThinking,
          createdAt: 9001,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          category: "execution",
          kind: "mcp",
          status: "ERROR",
          toolName: "zstd_tool",
          errorMessage: "plain-text error message",
          toolArgs: bigArgs,
          toolResult: bigResult,
          createdAt: 9002,
        },
      ],
    );

    const spy = vi.spyOn(zlib, "zstdDecompressSync");
    const getStepsSpy = vi.spyOn(store, "getStepsForTurns");

    // executions: "error" -> 0 zstdDecompressSync calls with and without matchText
    spy.mockClear();
    await queryTranscript({ sessionId: zstdSess, detailLevel: { dialogue: "off", executions: "error" } });
    expect(spy).toHaveBeenCalledTimes(0);

    spy.mockClear();
    await queryTranscript({
      sessionId: zstdSess,
      detailLevel: { dialogue: "off", executions: "error" },
      matchText: "plain-text",
    });
    expect(spy).toHaveBeenCalledTimes(0);

    // executions: "args" -> 1 zstdDecompressSync call (toolArgs only, toolResult undefined) with and without matchText
    spy.mockClear();
    getStepsSpy.mockClear();
    await queryTranscript({ sessionId: zstdSess, detailLevel: { dialogue: "off", executions: "args" } });
    expect(spy).toHaveBeenCalledTimes(1);
    const loadedMap1 = getStepsSpy.mock.results[0]?.value as Map<number, StepData[]>;
    const exec1 = loadedMap1.get(1)?.find((s) => s.category === "execution");
    expect(exec1?.category === "execution" ? exec1.toolResult : undefined).toBeUndefined();

    spy.mockClear();
    getStepsSpy.mockClear();
    const matchArgs = await queryTranscript({
      sessionId: zstdSess,
      detailLevel: { dialogue: "off", executions: "args" },
      matchText: "ARG_NEEDLE",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(matchArgs.text).toContain("ARG_NEEDLE");
    const loadedMap2 = getStepsSpy.mock.results[0]?.value as Map<number, StepData[]>;
    const exec2 = loadedMap2.get(1)?.find((s) => s.category === "execution");
    expect(exec2?.category === "execution" ? exec2.toolResult : undefined).toBeUndefined();
  });

  it("emits DELIVERY_UNVERIFIED on unsupported inbox, malformed JSON, non-object JSON, and skips null Recipient lookup", async () => {
    const delivSess = "sess-qt-delivery";
    const recipSess = "sess-qt-recipient";
    store.saveSession(
      { id: recipSess, adapter: "cursor", title: "Recipient", createdAt: 9500, firstPrompt: "hi" },
      [],
      [],
    );
    store.saveSession(
      { id: delivSess, adapter: "antigravity", title: "Delivery Test", createdAt: 9501, firstPrompt: "send" },
      [{ turnIndex: 1, userPrompt: "send", assistantResponse: "sent", createdAt: 9501 }],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "execution",
          kind: "native",
          status: "DONE",
          toolName: "send_message",
          toolArgs: JSON.stringify({ Recipient: recipSess, Message: "hi" }),
          createdAt: 9502,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          category: "execution",
          kind: "native",
          status: "DONE",
          toolName: "send_message",
          toolArgs: "{not-json",
          createdAt: 9503,
        },
        {
          stepIndex: 3,
          turnIndex: 1,
          category: "execution",
          kind: "native",
          status: "DONE",
          toolName: "send_message",
          toolArgs: "null",
          createdAt: 9504,
        },
        {
          stepIndex: 4,
          turnIndex: 1,
          category: "execution",
          kind: "native",
          status: "DONE",
          toolName: "send_message",
          toolArgs: "[]",
          createdAt: 9505,
        },
        {
          stepIndex: 5,
          turnIndex: 1,
          category: "execution",
          kind: "native",
          status: "DONE",
          toolName: "send_message",
          toolArgs: "123",
          createdAt: 9506,
        },
        {
          stepIndex: 6,
          turnIndex: 1,
          category: "execution",
          kind: "native",
          status: "DONE",
          toolName: "send_message",
          toolArgs: JSON.stringify({ Recipient: null }),
          createdAt: 9507,
        },
      ],
    );

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const getSessionSpy = vi.spyOn(store, "getSession");
    const noInboxAdapter: HistoryAdapter = { name: "cursor", discoverSessions: async () => [] };

    const res = await queryTranscript(
      { sessionId: delivSess, detailLevel: { dialogue: "off", executions: "args" } },
      { store, adapters: [noInboxAdapter] },
    );

    expect(res.text).toContain("DELIVERY_UNVERIFIED");
    expect(res.text).toContain("adapter does not support inbox verification");
    expect(res.text).toContain("malformed send_message arguments");
    expect(warnSpy).toHaveBeenCalledWith(
      "transcript.delivery_args_parse_error",
      expect.any(String),
      expect.objectContaining({ tool: "query_transcript", code: "DELIVERY_UNVERIFIED" }),
    );
    expect(getSessionSpy).not.toHaveBeenCalledWith("null");
  });

  it("returns exact errorCode literals for SESSION_NOT_FOUND, INVALID_SESSION_PREFIX, AMBIGUOUS_SESSION_ID, and export errors", async () => {
    const notFound = await queryTranscript({ sessionId: "definitely-missing-session-xyz" });
    expect(notFound).toMatchObject({ isError: true, errorCode: "SESSION_NOT_FOUND", truncated: false, charCount: 0 });

    const invalidPrefix = await queryTranscript({ sessionId: "abc" });
    expect(invalidPrefix).toMatchObject({
      isError: true,
      errorCode: "INVALID_SESSION_PREFIX",
      truncated: false,
      charCount: 0,
    });

    store.saveSession(
      { id: "ambig99-first", adapter: "antigravity", title: "Ambig 1", createdAt: 9800, firstPrompt: "1" },
      [],
      [],
    );
    store.saveSession(
      { id: "ambig99-second", adapter: "antigravity", title: "Ambig 2", createdAt: 9801, firstPrompt: "2" },
      [],
      [],
    );
    const ambiguous = await queryTranscript({ sessionId: "ambig99" });
    expect(ambiguous).toMatchObject({
      isError: true,
      errorCode: "AMBIGUOUS_SESSION_ID",
      truncated: false,
      charCount: 0,
    });
    expect(ambiguous.text).toContain("ambig99-first");
    expect(ambiguous.text).toContain("ambig99-second");

    const blocked = await queryTranscript({
      sessionId: "sess-query-test-1",
      output: path.join(os.homedir(), ".ssh", "blocked.md"),
      config: loadConfig([], {}),
    });
    expect(blocked).toMatchObject({ isError: true, errorCode: "PATH_BLOCKED", truncated: false, charCount: 0 });

    const ioDir = path.join(tempDir, "io_fail_dir");
    fs.mkdirSync(ioDir, { recursive: true });
    const origOpen = fs.openSync;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const target = String(args[0]);
      if (target.includes("io_fail_dir")) {
        throw Object.assign(new Error("Simulated disk full"), { code: "ENOSPC" });
      }
      return origOpen(...args);
    });
    try {
      const ioErr = await queryTranscript({
        sessionId: "sess-query-test-1",
        output: path.join(ioDir, "test.md"),
        config: loadConfig([], {}),
      });
      expect(ioErr).toMatchObject({ isError: true, errorCode: "IO_ERROR", truncated: false, charCount: 0 });
    } finally {
      openSpy.mockRestore();
    }
  });
});
