import assert from "node:assert";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { HistoryAdapter, SessionData, TurnData } from "../adapters/types.js";
import { SqliteHistoryStore } from "../db.js";
import { DEFAULT_EMBEDDING_MODEL, EMBEDDING_DIMENSION, type EmbeddingClient } from "../embeddings.js";
import { PERSIST_BATCH_SIZE, resetSyncState, syncHistory } from "../sync.js";

function makeDeterministicVector(seed: number): Float32Array {
  const vec = new Float32Array(EMBEDDING_DIMENSION);
  for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
    vec[i] = Math.sin(seed * 17 + i * 0.1);
  }
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
    vec[i] /= norm;
  }
  return vec;
}

class CountingEmbeddingClient implements EmbeddingClient {
  readonly modelName: string;
  calls: string[][] = [];
  shouldThrow = false;

  constructor(modelName: string = DEFAULT_EMBEDDING_MODEL) {
    this.modelName = modelName;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls.push([...texts]);
    if (this.shouldThrow) {
      throw new Error(`Simulated embedding failure for ${this.modelName}`);
    }
    return texts.map((text, idx) => {
      let hash = idx + 1;
      for (let i = 0; i < text.length; i++) {
        hash = (hash * 31 + text.charCodeAt(i)) % 10000;
      }
      return makeDeterministicVector(hash);
    });
  }
}

function makeTurns(count: number, prefix = "turn"): TurnData[] {
  const turns: TurnData[] = [];
  for (let i = 1; i <= count; i++) {
    const prompt = `${prefix} prompt ${i}`;
    const response = `${prefix} response ${i}`;
    turns.push({
      turnIndex: i,
      userPrompt: prompt,
      assistantResponse: response,
      turnText: `${prompt} ${response}`,
      createdAt: 1000 * i,
    });
  }
  return turns;
}

function makeSession(id: string, turns: TurnData[], logMtime = 5000, logSize = 1024): SessionData {
  return {
    id,
    adapter: "antigravity",
    title: `Session ${id}`,
    createdAt: 1000,
    lastActiveAt: logMtime,
    firstPrompt: turns[0]?.userPrompt ?? "init",
    logMtime,
    logSize,
    turns,
    steps: [],
  };
}

describe("SyncOrchestrator", () => {
  let store: SqliteHistoryStore;

  beforeEach(() => {
    resetSyncState();
    store = new SqliteHistoryStore(":memory:");
  });

  afterEach(() => {
    resetSyncState();
    store.close();
  });

  it("performs zero eager @huggingface/transformers imports when importing src/sync.ts or src/index.ts", async () => {
    vi.resetModules();
    let transformersImported = false;
    vi.doMock("@huggingface/transformers", () => {
      transformersImported = true;
      return {
        env: { cacheDir: "" },
        pipeline: async () => {
          throw new Error("Should not execute pipeline during import");
        },
      };
    });

    try {
      await import("../sync.js");
      await import("../index.js");
      assert.strictEqual(transformersImported, false);
    } finally {
      vi.doUnmock("@huggingface/transformers");
      vi.resetModules();
    }
  });

  it("reuses 9 unchanged turn embeddings and embeds only 1 edited/added turn on re-sync", async () => {
    const embeddingClient = new CountingEmbeddingClient();
    let currentSession = makeSession("reuse-10-turns", makeTurns(10), 5000, 1000);

    const adapter: HistoryAdapter = {
      name: "stub-reuse",
      async discoverSessions() {
        return [structuredClone(currentSession)];
      },
    };

    const firstRes = await syncHistory({ store, adapters: [adapter], embeddingClient }, { force: true });
    assert.strictEqual(firstRes.indexedCount, 1);
    assert.strictEqual(firstRes.failedCount, 0);
    assert.strictEqual(embeddingClient.calls.length, 1);
    assert.strictEqual(embeddingClient.calls[0].length, 10);

    // Edit 1 turn (turn 5) and bump logMtime/logSize
    const updatedTurns = makeTurns(10);
    updatedTurns[4] = {
      ...updatedTurns[4],
      assistantResponse: "turn response 5 edited",
      turnText: "turn prompt 5 turn response 5 edited",
    };
    currentSession = makeSession("reuse-10-turns", updatedTurns, 6000, 1100);
    embeddingClient.calls = [];

    const secondRes = await syncHistory({ store, adapters: [adapter], embeddingClient }, { force: false });
    assert.strictEqual(secondRes.indexedCount, 1);
    assert.strictEqual(secondRes.failedCount, 0);
    assert.strictEqual(embeddingClient.calls.length, 1);
    assert.strictEqual(embeddingClient.calls[0].length, 1);
    assert.ok(embeddingClient.calls[0][0].includes("edited"));
  });

  it("persists non-default embeddingModel, reuses matching model vectors, and invalidates on model switch", async () => {
    const modelB = new CountingEmbeddingClient("model-b");
    const defaultClient = new CountingEmbeddingClient(DEFAULT_EMBEDDING_MODEL);
    const session = makeSession("model-switch-sess", makeTurns(3), 5000, 512);

    const adapter: HistoryAdapter = {
      name: "stub-model-switch",
      async discoverSessions() {
        return [structuredClone(session)];
      },
    };

    // 1. Initial sync with model-b
    await syncHistory({ store, adapters: [adapter], embeddingClient: modelB }, { force: true });
    assert.strictEqual(modelB.calls.length, 1);
    assert.strictEqual(modelB.calls[0].length, 3);
    const metaB = store.getTurnEmbeddingsMeta("model-switch-sess");
    assert.strictEqual(metaB.size, 3);
    for (const entry of metaB.values()) {
      assert.strictEqual(entry.model, "model-b");
    }

    // 2. Repeat force sync with model-b reuses all 3 cached vectors
    modelB.calls = [];
    await syncHistory({ store, adapters: [adapter], embeddingClient: modelB }, { force: true });
    assert.strictEqual(modelB.calls.length, 0);

    // 3. Switch back to DEFAULT_EMBEDDING_MODEL -> invalidates model-b cache and re-embeds all 3 turns
    await syncHistory({ store, adapters: [adapter], embeddingClient: defaultClient }, { force: true });
    assert.strictEqual(defaultClient.calls.length, 1);
    assert.strictEqual(defaultClient.calls[0].length, 3);
    const metaDefault = store.getTurnEmbeddingsMeta("model-switch-sess");
    assert.strictEqual(metaDefault.size, 3);
    for (const entry of metaDefault.values()) {
      assert.strictEqual(entry.model, DEFAULT_EMBEDDING_MODEL);
    }
  });

  it("clears persisted log_mtime/log_size on embedding failure and retries cleanly on incremental sync", async () => {
    const embeddingClient = new CountingEmbeddingClient();
    const session = makeSession("retry-sess", makeTurns(2), 7000, 2048);

    const adapter: HistoryAdapter = {
      name: "stub-retry",
      async discoverSessions(opts) {
        if (!opts?.force && opts?.cachedStats?.has(session.id)) {
          const cached = opts.cachedStats.get(session.id);
          if (cached?.logMtime === session.logMtime && cached?.logSize === session.logSize) {
            return [];
          }
        }
        return [structuredClone(session)];
      },
    };

    // (a) Initial healthy sync persists stat-cache and embeddings
    const okRes = await syncHistory({ store, adapters: [adapter], embeddingClient }, { force: false });
    assert.strictEqual(okRes.indexedCount, 1);
    assert.strictEqual(okRes.failedCount, 0);
    assert.strictEqual(store.getSessionLogStats().has("retry-sess"), true);
    assert.strictEqual(store.getTurnEmbeddingsMeta("retry-sess").size, 2);

    // (b) Re-sync unchanged session with force: true and failing embeddingClient (edit turn so embed() runs)
    embeddingClient.shouldThrow = true;
    const editedSession = makeSession("retry-sess", makeTurns(2, "edited"), 7000, 2048);
    const failingAdapter: HistoryAdapter = {
      name: "stub-retry",
      async discoverSessions() {
        return [structuredClone(editedSession)];
      },
    };
    const failRes = await syncHistory({ store, adapters: [failingAdapter], embeddingClient }, { force: true });
    assert.strictEqual(failRes.failedCount, 1);
    assert.strictEqual(store.getSessionLogStats().has("retry-sess"), false);
    assert.strictEqual(store.getTurnEmbeddingsMeta("retry-sess").size, 0);

    // (c) Incremental sync with healthy embeddingClient does NOT skip and restores embeddings
    embeddingClient.shouldThrow = false;
    embeddingClient.calls = [];
    const recoverAdapter: HistoryAdapter = {
      name: "stub-retry",
      async discoverSessions(opts) {
        if (!opts?.force && opts?.cachedStats?.has(editedSession.id)) {
          const cached = opts.cachedStats.get(editedSession.id);
          if (cached?.logMtime === editedSession.logMtime && cached?.logSize === editedSession.logSize) {
            return [];
          }
        }
        return [structuredClone(editedSession)];
      },
    };
    const recoverRes = await syncHistory({ store, adapters: [recoverAdapter], embeddingClient }, { force: false });
    assert.strictEqual(recoverRes.scannedCount, 1);
    assert.strictEqual(recoverRes.indexedCount, 1);
    assert.strictEqual(recoverRes.failedCount, 0);
    assert.strictEqual(store.getSessionLogStats().has("retry-sess"), true);
    assert.strictEqual(store.getTurnEmbeddingsMeta("retry-sess").size, 2);
  });

  it("coalesces two concurrent force=true calls into one forced pass after an in-flight incremental sync", async () => {
    const embeddingClient = new CountingEmbeddingClient();
    const calls: boolean[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const adapter: HistoryAdapter = {
      name: "stub-coalesce",
      async discoverSessions(opts) {
        calls.push(Boolean(opts?.force));
        if (calls.length === 1) {
          await firstGate;
        }
        return [];
      },
    };

    const pIncremental = syncHistory({ store, adapters: [adapter], embeddingClient }, { force: false });
    const pForce1 = syncHistory({ store, adapters: [adapter], embeddingClient }, { force: true });
    const pForce2 = syncHistory({ store, adapters: [adapter], embeddingClient }, { force: true });

    // Let first incremental sync finish
    releaseFirst();
    await Promise.all([pIncremental, pForce1, pForce2]);

    assert.deepStrictEqual(calls, [false, true]);
  });

  it("enforces monotonic cooldown for isAutoSync=true but never throttles explicit sync_history", async () => {
    const embeddingClient = new CountingEmbeddingClient();
    let nowMs = 1000;
    let discoverCalls = 0;

    const adapter: HistoryAdapter = {
      name: "stub-cooldown",
      async discoverSessions() {
        discoverCalls++;
        return [];
      },
    };

    const deps = { store, adapters: [adapter], embeddingClient, now: () => nowMs };

    const first = await syncHistory(deps, { force: false, isAutoSync: true, cooldownMs: 5000 });
    assert.strictEqual(first.skippedDueToCooldown, false);
    assert.strictEqual(discoverCalls, 1);

    // Within cooldown: auto-sync skipped
    nowMs = 3000;
    const throttled = await syncHistory(deps, { force: false, isAutoSync: true, cooldownMs: 5000 });
    assert.strictEqual(throttled.skippedDueToCooldown, true);
    assert.strictEqual(discoverCalls, 1);

    // Explicit sync_history (isAutoSync: false) bypasses cooldown
    const explicit = await syncHistory(deps, { force: false, isAutoSync: false });
    assert.strictEqual(explicit.skippedDueToCooldown, false);
    assert.strictEqual(discoverCalls, 2);

    // After cooldown expires: auto-sync runs again
    nowMs = 9000;
    const afterCooldown = await syncHistory(deps, { force: false, isAutoSync: true, cooldownMs: 5000 });
    assert.strictEqual(afterCooldown.skippedDueToCooldown, false);
    assert.strictEqual(discoverCalls, 3);
  });

  it("honors AbortSignal without updating auto-sync cooldown", async () => {
    const embeddingClient = new CountingEmbeddingClient();
    let nowMs = 1000;
    const controller = new AbortController();
    controller.abort();

    const adapter: HistoryAdapter = {
      name: "stub-abort",
      async discoverSessions() {
        return [];
      },
    };

    const deps = { store, adapters: [adapter], embeddingClient, now: () => nowMs };
    const cancelledRes = await syncHistory(deps, {
      force: false,
      isAutoSync: true,
      cooldownMs: 5000,
      signal: controller.signal,
    });
    assert.strictEqual(cancelledRes.cancelled, true);

    // Subsequent immediate auto-sync is NOT throttled because cancelled run did not update lastAutoSyncMs
    nowMs = 1100;
    const nextRes = await syncHistory(deps, { force: false, isAutoSync: true, cooldownMs: 5000 });
    assert.strictEqual(nextRes.cancelled, false);
    assert.strictEqual(nextRes.skippedDueToCooldown, false);
  });

  it("flushes in PERSIST_BATCH_SIZE chunks and isolates failing sessions via per-item fallback", async () => {
    const embeddingClient = new CountingEmbeddingClient();
    const totalSessions = PERSIST_BATCH_SIZE + 2;
    const sessions: SessionData[] = [];
    for (let i = 1; i <= totalSessions; i++) {
      sessions.push(makeSession(`batch-sess-${i}`, makeTurns(1, `batch-${i}`), 1000 + i, 200));
    }

    const batchSizes: number[] = [];
    const origSaveSessions = store.saveSessions.bind(store);
    const origSaveSession = store.saveSession.bind(store);
    let inFallback = false;
    store.saveSessions = (items) => {
      if (!inFallback) {
        batchSizes.push(items.length);
      }
      if (items.some((it) => it.session.id === "batch-sess-3")) {
        throw new Error("Simulated batch failure");
      }
      origSaveSessions(items);
    };
    store.saveSession = (s, turns, steps) => {
      if (s.id === "batch-sess-3") {
        throw new Error("Simulated single-item failure");
      }
      inFallback = true;
      try {
        origSaveSession(s, turns, steps);
      } finally {
        inFallback = false;
      }
    };

    const adapter: HistoryAdapter = {
      name: "stub-batch",
      async discoverSessions() {
        return sessions.map((s) => structuredClone(s));
      },
    };

    const res = await syncHistory({ store, adapters: [adapter], embeddingClient }, { force: true });
    assert.deepStrictEqual(batchSizes, [PERSIST_BATCH_SIZE, 2]);
    assert.strictEqual(res.scannedCount, totalSessions);
    assert.strictEqual(res.indexedCount, totalSessions - 1);
    assert.strictEqual(res.failedCount, 1);
    assert.strictEqual(store.getSession("batch-sess-3"), null);
    assert.ok(store.getSession("batch-sess-1"));
    assert.ok(store.getSession(`batch-sess-${totalSessions}`));
  });
});
