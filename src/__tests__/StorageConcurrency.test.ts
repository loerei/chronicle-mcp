import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setAntigravityAdapter } from "../adapters/Antigravity.js";
import type { SessionData, StepData, TurnData } from "../adapters/types.js";
import { computeTurnTextHash, SqliteHistoryStore, setStore, turnEmbeddingKey } from "../db.js";
import { EMBEDDING_DIMENSION } from "../embeddings.js";
import { queryTranscript } from "../search.js";

function makeSession(id: string, overrides: Partial<SessionData> = {}): SessionData {
  return {
    id,
    adapter: "antigravity",
    title: `Session ${id}`,
    projectPath: "d:/projects/chronicle-mcp",
    createdAt: 1700000000000,
    lastActiveAt: 1700000005000,
    firstPrompt: `Prompt for ${id}`,
    ...overrides,
  };
}

function makeUnitVector(seed: number): Float32Array {
  const vec = new Float32Array(EMBEDDING_DIMENSION);
  vec[seed % EMBEDDING_DIMENSION] = 1.0;
  return vec;
}

describe("Storage Metadata Hydration, Concurrency, and Adapter Decoupling", () => {
  const openStores: SqliteHistoryStore[] = [];
  const tempDirs: string[] = [];

  function trackStore(store: SqliteHistoryStore): SqliteHistoryStore {
    openStores.push(store);
    return store;
  }

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    setStore(null as unknown as SqliteHistoryStore);
    setAntigravityAdapter(null);
    while (openStores.length > 0) {
      openStores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("returns metadata-only SessionData from getSession without hydrating turns or steps", () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));
    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Inspect hydration",
        assistantResponse: "Hydration checked",
        turnVector: makeUnitVector(1),
        errorCount: 2,
        createdAt: 1700000001000,
      },
    ];
    const steps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        stepOrder: 1,
        category: "execution",
        kind: "mcp",
        status: "ERROR",
        toolName: "run_command",
        serverName: "default_api",
        errorMessage: "Command failed",
        toolArgs: '{"cmd":"exit 1"}',
        toolResult: "Exit code 1 verbose output",
        createdAt: 1700000002000,
      },
    ];

    store.saveSession(makeSession("meta-only-1"), turns, steps);

    const getTurnsSpy = vi.spyOn(store, "getTurns");
    const getStepsSpy = vi.spyOn(store, "getSteps");

    const session = store.getSession("meta-only-1");
    expect(session).not.toBeNull();
    expect(session?.id).toBe("meta-only-1");
    expect(session?.totalTurns).toBe(1);
    expect(session?.totalSteps).toBe(1);
    expect(session?.errorCount).toBe(2);
    expect(session?.turns).toBeUndefined();
    expect(session?.steps).toBeUndefined();
    expect(getTurnsSpy).not.toHaveBeenCalled();
    expect(getStepsSpy).not.toHaveBeenCalled();
  });

  it("enforces single getSession and includePayloads gating across all 4 queryTranscript branches", async () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));
    const tmpDir = makeTempDir("chronicle-qt-payloads-");

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Diagnose the database latency spike",
        assistantResponse: "Identified eager step hydration on getSession",
        errorCount: 1,
        createdAt: 1700000001000,
      },
    ];
    const steps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        stepOrder: 1,
        category: "execution",
        kind: "mcp",
        status: "ERROR",
        toolName: "query_profiler",
        serverName: "chronicle",
        thinking: "Secret internal reasoning trace ABC123",
        toolArgs: '{"query":"SELECT * FROM sessions","explain":true}',
        toolResult: "VERBOSE_TOOL_RESULT_PAYLOAD_XYZ789",
        errorMessage: "Profiler timeout after 5000ms",
        toolDurationMs: 5000,
        createdAt: 1700000002000,
      },
    ];

    store.saveSession(makeSession("sess-1"), turns, steps);
    setStore(store);

    const getSessionSpy = vi.spyOn(store, "getSession");
    const getStepsForTurnsSpy = vi.spyOn(store, "getStepsForTurns");

    // 1. Default compact mode: single getSession call, includePayloads: false
    const compactRes = await queryTranscript({ sessionId: "sess-1", detailLevel: "compact" });
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(getStepsForTurnsSpy).toHaveBeenCalledTimes(1);
    expect(getStepsForTurnsSpy).toHaveBeenLastCalledWith(
      "sess-1",
      [1],
      expect.objectContaining({ includePayloads: false }),
    );
    expect(compactRes.text).toContain("Diagnose the database latency spike");
    expect(compactRes.text).toContain("chronicle/query_profiler");
    expect(compactRes.text).toContain("Profiler timeout after 5000ms");
    expect(compactRes.text).not.toContain("VERBOSE_TOOL_RESULT_PAYLOAD_XYZ789");

    // 2. Full mode: includePayloads: true, includes toolArgs & toolResult
    getSessionSpy.mockClear();
    getStepsForTurnsSpy.mockClear();
    const fullRes = await queryTranscript({ sessionId: "sess-1", detailLevel: "full" });
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(getStepsForTurnsSpy).toHaveBeenLastCalledWith(
      "sess-1",
      [1],
      expect.objectContaining({ includePayloads: true }),
    );
    expect(fullRes.text).toContain("SELECT * FROM sessions");
    expect(fullRes.text).toContain("VERBOSE_TOOL_RESULT_PAYLOAD_XYZ789");

    // 3. Compact executions + full thinking: includePayloads: true, includes thinking
    getSessionSpy.mockClear();
    getStepsForTurnsSpy.mockClear();
    const thinkingRes = await queryTranscript({
      sessionId: "sess-1",
      detailLevel: { executions: "compact", thinking: "full" },
    });
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(getStepsForTurnsSpy).toHaveBeenLastCalledWith(
      "sess-1",
      [1],
      expect.objectContaining({ includePayloads: true }),
    );
    expect(thinkingRes.text).toContain("Secret internal reasoning trace ABC123");

    // 4. Compact mode with .json disk export: includePayloads: true, JSON file preserves full payloads
    getSessionSpy.mockClear();
    getStepsForTurnsSpy.mockClear();
    const exportPath = path.join(tmpDir, "export.json");
    await queryTranscript({ sessionId: "sess-1", detailLevel: "compact", output: exportPath });
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(getStepsForTurnsSpy).toHaveBeenLastCalledWith(
      "sess-1",
      [1],
      expect.objectContaining({ includePayloads: true }),
    );
    const exported = JSON.parse(fs.readFileSync(exportPath, "utf8"));
    expect(exported.turns).toHaveLength(1);
    expect(exported.turns[0].steps[0].toolResult).toBe("VERBOSE_TOOL_RESULT_PAYLOAD_XYZ789");
    expect(exported.turns[0].steps[0].thinking).toBe("Secret internal reasoning trace ABC123");
  });

  it("returns collision-free getTurnEmbeddingsMeta keyed by turnEmbeddingKey and omits unvectorized turns", () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));

    const activeVec = makeUnitVector(3);
    const undoneVec = makeUnitVector(17);

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        isUndone: false,
        userPrompt: "Active turn 1 prompt",
        assistantResponse: "Active turn 1 response",
        turnVector: activeVec,
        createdAt: 1700000001000,
      },
      {
        turnIndex: 1,
        isUndone: true,
        userPrompt: "Undone turn 1 prompt",
        assistantResponse: "Undone turn 1 response",
        turnVector: undoneVec,
        createdAt: 1700000000500,
      },
      {
        turnIndex: 2,
        isUndone: false,
        userPrompt: "Unvectorized turn 2 prompt",
        assistantResponse: "Unvectorized turn 2 response",
        turnVector: undefined,
        createdAt: 1700000002000,
      },
    ];

    store.saveSession(makeSession("embed-meta-sess-001"), turns, []);

    const meta = store.getTurnEmbeddingsMeta("embed-meta-sess");
    expect(meta.size).toBe(2);

    const activeKey = turnEmbeddingKey(1, false);
    const undoneKey = turnEmbeddingKey(1, true);
    const unvecKey = turnEmbeddingKey(2, false);

    expect(activeKey).toBe("1:0");
    expect(undoneKey).toBe("1:1");
    expect(meta.has(activeKey)).toBe(true);
    expect(meta.has(undoneKey)).toBe(true);
    expect(meta.has(unvecKey)).toBe(false);

    const activeMeta = meta.get(activeKey)!;
    expect(activeMeta.turnIndex).toBe(1);
    expect(activeMeta.isUndone).toBe(false);
    expect(activeMeta.textHash).toBe(computeTurnTextHash("Active turn 1 prompt", "Active turn 1 response"));
    expect(activeMeta.model).toBe("Xenova/all-MiniLM-L6-v2");
    expect(activeMeta.vector).toBeInstanceOf(Float32Array);
    expect(activeMeta.vector.length).toBe(EMBEDDING_DIMENSION);
    expect(activeMeta.vector[3]).toBeCloseTo(1.0);

    const undoneMeta = meta.get(undoneKey)!;
    expect(undoneMeta.turnIndex).toBe(1);
    expect(undoneMeta.isUndone).toBe(true);
    expect(undoneMeta.textHash).toBe(computeTurnTextHash("Undone turn 1 prompt", "Undone turn 1 response"));
    expect(undoneMeta.model).toBe("Xenova/all-MiniLM-L6-v2");
    expect(undoneMeta.vector[17]).toBeCloseTo(1.0);

    expect(store.getTurnEmbeddingsMeta("non-existent-session").size).toBe(0);
  });

  it("handles true multi-thread SQLite write contention without 0ms SQLITE_BUSY deadlock", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-mt-busy-"));
    const dbPath = path.join(tmpDir, "contention.db");
    const store = new SqliteHistoryStore(dbPath, { busyTimeoutMs: 2000 });
    const sab = new SharedArrayBuffer(4);
    const lockFlag = new Int32Array(sab);

    const workerCode = `
      const { DatabaseSync } = require("node:sqlite");
      const { workerData } = require("node:worker_threads");
      const lockFlag = new Int32Array(workerData.sab);
      const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
      const db = new DatabaseSync(workerData.dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 5000;");
        db.exec("BEGIN IMMEDIATE;");
        db.prepare(
          "INSERT INTO sessions (id, adapter, title, created_at, last_active_at, first_prompt) VALUES (?, ?, ?, ?, ?, ?)",
        ).run("worker-sess-1", "antigravity", "Worker Session", 1700000000000, 1700000001000, "Worker prompt");
        Atomics.store(lockFlag, 0, 1);
        Atomics.notify(lockFlag, 0, 1);
        Atomics.wait(sleepBuf, 0, 0, 120);
        db.exec("COMMIT;");
      } finally {
        db.close();
      }
    `;

    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { dbPath, sab },
    });

    const exitPromise = new Promise<number>((resolve, reject) => {
      worker.once("exit", (code) => resolve(code));
      worker.once("error", (err) => reject(err));
    });

    try {
      const waitRes = Atomics.wait(lockFlag, 0, 0, 5000);
      expect(waitRes).not.toBe("timed-out");
      expect(Atomics.load(lockFlag, 0)).toBe(1);

      expect(() =>
        store.saveSession(makeSession("main-sess-1"), [
          {
            turnIndex: 1,
            userPrompt: "Main thread prompt under lock contention",
            assistantResponse: "Committed cleanly after lock release",
            createdAt: 1700000002000,
          },
        ]),
      ).not.toThrow();

      const exitCode = await exitPromise;
      expect(exitCode).toBe(0);

      expect(store.getSession("worker-sess-1")?.title).toBe("Worker Session");
      expect(store.getSession("main-sess-1")?.title).toBe("Session main-sess-1");
      expect(store.getTurns("main-sess-1")).toHaveLength(1);
    } finally {
      await worker.terminate();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("commits saveSessions atomically and rolls back the full batch on mid-batch SQLite constraint error", () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));

    // Empty batch is a safe no-op
    expect(() => store.saveSessions([])).not.toThrow();

    const vecA = makeUnitVector(5);
    const vecB = makeUnitVector(9);

    // 1. Atomic multi-session commit
    store.saveSessions([
      {
        session: makeSession("batch-commit-1"),
        turns: [
          {
            turnIndex: 1,
            userPrompt: "Batch item 1 prompt",
            assistantResponse: "Batch item 1 answer",
            turnVector: vecA,
            createdAt: 1700000001000,
          },
        ],
        steps: [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "agent",
            status: "DONE",
            content: "Step 1",
            createdAt: 1700000001500,
          },
        ],
      },
      {
        session: makeSession("batch-commit-2"),
        turns: [
          {
            turnIndex: 1,
            userPrompt: "Batch item 2 prompt",
            assistantResponse: "Batch item 2 answer",
            turnVector: vecB,
            createdAt: 1700000002000,
          },
        ],
      },
    ]);

    expect(store.getSession("batch-commit-1")?.totalTurns).toBe(1);
    expect(store.getSession("batch-commit-2")?.totalTurns).toBe(1);
    expect(store.getSteps("batch-commit-1")).toHaveLength(1);
    expect(store.searchTurnsVector(vecA, 5).map((r) => r.sessionId)).toContain("batch-commit-1");
    expect(store.searchTurnsVector(vecB, 5).map((r) => r.sessionId)).toContain("batch-commit-2");

    // 2. Full-batch rollback when item 2 violates a real SQLite CHECK constraint
    const rollbackVec = makeUnitVector(21);
    expect(() =>
      store.saveSessions([
        {
          session: makeSession("batch-rollback-1"),
          turns: [
            {
              turnIndex: 1,
              userPrompt: "Should be rolled back",
              assistantResponse: "Must not persist",
              turnVector: rollbackVec,
              createdAt: 1700000003000,
            },
          ],
        },
        {
          session: makeSession("batch-rollback-2", {
            lifecycle: {
              status: "invalid_lifecycle_constraint_violation" as unknown as "completed",
              hasTurnCompletion: true,
            },
          }),
        },
      ]),
    ).toThrow();

    expect(store.getSession("batch-rollback-1")).toBeNull();
    expect(store.getSession("batch-rollback-2")).toBeNull();
    expect(store.searchTurnsVector(rollbackVec, 5).map((r) => r.sessionId)).not.toContain("batch-rollback-1");

    // Subsequent transaction succeeds cleanly (proving ROLLBACK cleared the failed tx)
    expect(() => store.saveSession(makeSession("post-rollback-ok"))).not.toThrow();
    expect(store.getSession("post-rollback-ok")?.id).toBe("post-rollback-ok");
  });
});
