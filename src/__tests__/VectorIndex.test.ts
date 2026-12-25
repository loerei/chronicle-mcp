import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionData, TurnData } from "../adapters/types.js";
import { closeStore, SqliteHistoryStore, setStore, turnEmbeddingKey } from "../db.js";
import {
  DEFAULT_EMBEDDING_DIMENSION,
  decodeVectorBlob,
  encodeVectorBlob,
  normalizeUnitVector,
  VectorIndex,
} from "../storage/vector-index.js";

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNormalizedVector(rng: () => number, dim = DEFAULT_EMBEDDING_DIMENSION): Float32Array {
  const raw = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    raw[i] = rng() * 2 - 1;
  }
  return normalizeUnitVector(raw);
}

function bruteForceCosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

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

function makeAxisVector(axis: number, scale = 1.0, dim = DEFAULT_EMBEDDING_DIMENSION): Float32Array {
  const vec = new Float32Array(dim);
  vec[axis % dim] = scale;
  return vec;
}

describe("VectorIndex Binary Framing & Option Validation", () => {
  it("validates encodeVectorBlob and decodeVectorBlob boundary contracts", () => {
    expect(() => encodeVectorBlob([])).toThrow(RangeError);
    expect(() => encodeVectorBlob(new Float32Array(0))).toThrow(RangeError);
    expect(() => encodeVectorBlob(new Float32Array(5), 4)).toThrow(RangeError);
    expect(() => encodeVectorBlob([1], 0)).toThrow(RangeError);
    expect(() => encodeVectorBlob([1], -1)).toThrow(RangeError);
    expect(() => encodeVectorBlob([1], 1.5)).toThrow(RangeError);

    // Short-vector zero-padding
    const paddedBuf = encodeVectorBlob([1, 2], 4);
    expect(paddedBuf.byteLength).toBe(16);
    const decodedPadded = decodeVectorBlob(paddedBuf, 4);
    expect(decodedPadded).not.toBeNull();
    expect(Array.from(decodedPadded ?? [])).toEqual([1, 2, 0, 0]);

    // Invalid dim values return null in decodeVectorBlob
    expect(decodeVectorBlob(paddedBuf, 0)).toBeNull();
    expect(decodeVectorBlob(paddedBuf, -1)).toBeNull();
    expect(decodeVectorBlob(paddedBuf, 1.5)).toBeNull();

    // Malformed byte length returns null
    expect(decodeVectorBlob(new Uint8Array(100), DEFAULT_EMBEDDING_DIMENSION)).toBeNull();

    // Unaligned byteOffset === 1 view decodes exact float values
    const srcFloats = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
    for (let i = 0; i < DEFAULT_EMBEDDING_DIMENSION; i++) {
      srcFloats[i] = (i + 1) * 0.125;
    }
    const rawBytes = new Uint8Array(srcFloats.buffer, srcFloats.byteOffset, srcFloats.byteLength);
    const unalignedBacking = new ArrayBuffer(1 + DEFAULT_EMBEDDING_DIMENSION * 4);
    const unalignedView = new Uint8Array(unalignedBacking, 1, DEFAULT_EMBEDDING_DIMENSION * 4);
    unalignedView.set(rawBytes);
    expect(unalignedView.byteOffset).toBe(1);

    const decodedUnaligned = decodeVectorBlob(unalignedView, DEFAULT_EMBEDDING_DIMENSION);
    expect(decodedUnaligned).not.toBeNull();
    expect(decodedUnaligned?.length).toBe(DEFAULT_EMBEDDING_DIMENSION);
    for (let i = 0; i < DEFAULT_EMBEDDING_DIMENSION; i++) {
      expect(decodedUnaligned?.[i]).toBe(srcFloats[i]);
    }
  });

  it("normalizes unit vectors non-mutatingly with zero-magnitude and non-finite guards", () => {
    const input = new Float32Array([3, 4, 0, 0]);
    const unit = normalizeUnitVector(input);
    expect(input[0]).toBe(3);
    expect(input[1]).toBe(4);
    expect(unit[0]).toBeCloseTo(0.6, 6);
    expect(unit[1]).toBeCloseTo(0.8, 6);

    const zero = normalizeUnitVector(new Float32Array([0, 0, 0, 0]));
    expect(Array.from(zero)).toEqual([0, 0, 0, 0]);

    const nanVec = normalizeUnitVector(new Float32Array([Number.NaN, 1, 0, 0]));
    expect(Array.from(nanVec)).toEqual([0, 0, 0, 0]);
  });

  it("validates VectorIndex sq8Threshold fail-fast", () => {
    expect(new VectorIndex().mode).toBe("empty");
    expect(new VectorIndex({ sq8Threshold: 0 }).mode).toBe("empty");
    for (const invalid of [-1, 1.5, 1e21, Number.NaN]) {
      expect(() => new VectorIndex({ sq8Threshold: invalid })).toThrow(RangeError);
    }
  });
});

describe("SqliteHistoryStore Lazy Packed VectorIndex", () => {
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

  beforeEach(() => {
    closeStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeStore();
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

  it("achieves >= 99% top-5 recall parity vs brute-force cosine in both FP32 and SQ8 modes using a deterministic PRNG", () => {
    const rng = createSeededRng(0x5eed1234);
    const numTurns = 150;
    const vectors: Float32Array[] = [];
    const turns: TurnData[] = [];

    for (let i = 0; i < numTurns; i++) {
      const vec = makeNormalizedVector(rng);
      vectors.push(vec);
      turns.push({
        turnIndex: i + 1,
        userPrompt: `Deterministic prompt #${i + 1}`,
        assistantResponse: `Deterministic answer #${i + 1}`,
        turnVector: vec,
        createdAt: 1700000000000 + i * 1000,
      });
    }

    const fp32Store = trackStore(new SqliteHistoryStore(":memory:", { sq8Threshold: 200 }));
    const sq8Store = trackStore(new SqliteHistoryStore(":memory:", { sq8Threshold: 100 }));
    fp32Store.saveSession(makeSession("parity-sess"), turns, []);
    sq8Store.saveSession(makeSession("parity-sess"), turns, []);

    expect(fp32Store.vectorIndexMode).toBe("empty");
    expect(sq8Store.vectorIndexMode).toBe("empty");

    const numQueries = 20;
    const topK = 5;
    let fp32Matches = 0;
    let sq8Matches = 0;

    for (let qIdx = 0; qIdx < numQueries; qIdx++) {
      const query = makeNormalizedVector(rng);
      const brute = vectors
        .map((vec, idx) => ({ turnIndex: idx + 1, similarity: bruteForceCosine(query, vec) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, topK);
      const expectedSet = new Set(brute.map((b) => b.turnIndex));

      const fp32Hits = fp32Store.searchTurnsVector(query, topK);
      const sq8Hits = sq8Store.searchTurnsVector(query, topK);

      expect(fp32Hits).toHaveLength(topK);
      expect(sq8Hits).toHaveLength(topK);

      for (const hit of fp32Hits) {
        if (expectedSet.has(hit.turnIndex)) fp32Matches += 1;
      }
      for (const hit of sq8Hits) {
        if (expectedSet.has(hit.turnIndex)) sq8Matches += 1;
      }
    }

    expect(fp32Store.vectorIndexMode).toBe("fp32");
    expect(sq8Store.vectorIndexMode).toBe("sq8");

    const fp32Recall = fp32Matches / (numQueries * topK);
    const sq8Recall = sq8Matches / (numQueries * topK);
    expect(fp32Recall).toBeGreaterThanOrEqual(0.99);
    expect(sq8Recall).toBeGreaterThanOrEqual(0.99);
  });

  it("enforces vectorIndexMode transitions and pre-open fail-fast sq8Threshold validation", () => {
    const tmpDir = makeTempDir("chronicle-failfast-");
    const neverCreatedDir = path.join(tmpDir, "never-created");
    const neverCreatedDb = path.join(neverCreatedDir, "test.db");

    for (const invalid of [-1, 1.5, 1e21, Number.NaN]) {
      expect(() => new SqliteHistoryStore(":memory:", { sq8Threshold: invalid })).toThrow(RangeError);
    }

    expect(() => new SqliteHistoryStore(neverCreatedDb, { sq8Threshold: -1 })).toThrow(RangeError);
    expect(fs.existsSync(neverCreatedDir)).toBe(false);

    // sq8Threshold: 0 transitions straight to "sq8" with N = 1
    const sq8ZeroStore = trackStore(new SqliteHistoryStore(":memory:", { sq8Threshold: 0 }));
    sq8ZeroStore.saveSession(makeSession("sq8-zero-1"), [
      {
        turnIndex: 1,
        userPrompt: "Single turn",
        assistantResponse: "SQ8 immediately",
        turnVector: makeAxisVector(0),
        createdAt: 1700000001000,
      },
    ]);
    expect(sq8ZeroStore.vectorIndexMode).toBe("empty");
    const hits = sq8ZeroStore.searchTurnsVector(makeAxisVector(0), 5);
    expect(hits).toHaveLength(1);
    expect(sq8ZeroStore.vectorIndexMode).toBe("sq8");

    // N <= sq8Threshold -> "fp32", then N > sq8Threshold -> "sq8"
    const thresholdStore = trackStore(new SqliteHistoryStore(":memory:", { sq8Threshold: 1 }));
    thresholdStore.saveSession(makeSession("t-1"), [
      {
        turnIndex: 1,
        userPrompt: "Turn 1",
        assistantResponse: "Resp 1",
        turnVector: makeAxisVector(1),
        createdAt: 1700000001000,
      },
    ]);
    expect(thresholdStore.vectorIndexMode).toBe("empty");
    thresholdStore.searchTurnsVector(makeAxisVector(1), 5);
    expect(thresholdStore.vectorIndexMode).toBe("fp32");

    thresholdStore.saveSession(makeSession("t-2"), [
      {
        turnIndex: 1,
        userPrompt: "Turn 2",
        assistantResponse: "Resp 2",
        turnVector: makeAxisVector(2),
        createdAt: 1700000002000,
      },
    ]);
    thresholdStore.searchTurnsVector(makeAxisVector(2), 5);
    expect(thresholdStore.vectorIndexMode).toBe("sq8");
  });

  it("enforces undone-turn exclusion, non-unit normalization, zero-norm safety, query immutability, and double-close idempotency", () => {
    for (const modeConfig of [
      { label: "fp32", sq8Threshold: 100, expectedMode: "fp32" as const, precision: 5 },
      { label: "sq8", sq8Threshold: 0, expectedMode: "sq8" as const, precision: 2 },
    ]) {
      const store = trackStore(new SqliteHistoryStore(":memory:", { sq8Threshold: modeConfig.sq8Threshold }));

      // Non-unit 10x scaled vector: [30, 40, 0, ...] -> unit [0.6, 0.8, 0, ...]
      const scaledVec = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
      scaledVec[0] = 30;
      scaledVec[1] = 40;

      // Zero-magnitude stored vector
      const zeroVec = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);

      // Exact-match undone turn vector
      const undoneVec = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
      undoneVec[0] = 3;
      undoneVec[1] = 4;

      store.saveSession(makeSession(`norm-${modeConfig.label}`), [
        {
          turnIndex: 1,
          isUndone: false,
          userPrompt: "Scaled non-unit turn",
          assistantResponse: "Active scaled",
          turnVector: scaledVec,
          createdAt: 1700000001000,
        },
        {
          turnIndex: 2,
          isUndone: false,
          userPrompt: "Zero-magnitude turn",
          assistantResponse: "Zero vector",
          turnVector: zeroVec,
          createdAt: 1700000002000,
        },
        {
          turnIndex: 3,
          isUndone: true,
          userPrompt: "Undone identical turn",
          assistantResponse: "Must be excluded",
          turnVector: undoneVec,
          createdAt: 1700000003000,
        },
      ]);

      // Query with non-unit vector [3, 4, 0, ...] -> exact cosine with [30, 40, ...] is 1.0
      const query = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
      query[0] = 3;
      query[1] = 4;

      const results = store.searchTurnsVector(query, 5);
      expect(store.vectorIndexMode).toBe(modeConfig.expectedMode);

      // Query buffer immutability
      expect(query[0]).toBe(3);
      expect(query[1]).toBe(4);

      // Undone turn excluded -> only turns 1 and 2 returned
      expect(results.map((r) => r.turnIndex)).toEqual([1, 2]);
      expect(results[0].similarity).toBeCloseTo(1.0, modeConfig.precision);
      expect(results[1].similarity).toBe(0);
      expect(Number.isNaN(results[1].similarity)).toBe(false);

      // Different angle non-unit query [0, 5, 0, ...] -> cosine with [30, 40, ...] is 40/50 = 0.8
      const angleQuery = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
      angleQuery[1] = 5;
      const angleResults = store.searchTurnsVector(angleQuery, 5);
      expect(angleQuery[1]).toBe(5);
      expect(angleResults[0].turnIndex).toBe(1);
      expect(angleResults[0].similarity).toBeCloseTo(0.8, modeConfig.precision);

      // Zero-magnitude query against non-zero stored vector yields 0 (never NaN)
      const zeroQuery = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
      const zeroResults = store.searchTurnsVector(zeroQuery, 5);
      expect(zeroResults).toHaveLength(2);
      for (const hit of zeroResults) {
        expect(hit.similarity).toBe(0);
        expect(Number.isNaN(hit.similarity)).toBe(false);
      }

      // Double-close idempotency
      expect(() => store.close()).not.toThrow();
      expect(store.vectorIndexMode).toBe("empty");
      expect(() => store.close()).not.toThrow();
    }
  });

  it("invalidates local vectorEpoch on ON DELETE CASCADE clear (2-session limit=1 top-1 starvation fixture)", () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));

    const query = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
    query[0] = 1;

    const vecA = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
    vecA[0] = 1; // similarity 1.0

    const vecB = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
    vecB[0] = 0.8;
    vecB[1] = 0.6; // similarity 0.8

    store.saveSession(makeSession("sessionA"), [
      {
        turnIndex: 1,
        userPrompt: "Top match A",
        assistantResponse: "Answer A",
        turnVector: vecA,
        createdAt: 1700000001000,
      },
    ]);
    store.saveSession(makeSession("sessionB"), [
      {
        turnIndex: 1,
        userPrompt: "Second match B",
        assistantResponse: "Answer B",
        turnVector: vecB,
        createdAt: 1700000002000,
      },
    ]);

    const firstHit = store.searchTurnsVector(query, 1);
    expect(firstHit.map((r) => r.sessionId)).toEqual(["sessionA"]);

    // Clear sessionA turns via ON DELETE CASCADE
    store.saveSession(makeSession("sessionA"), []);

    const afterClear = store.searchTurnsVector(query, 1);
    expect(afterClear.map((r) => r.sessionId)).toEqual(["sessionB"]);
    expect(afterClear[0].similarity).toBeCloseTo(0.8, 5);
  });

  it("refreshes lazy VectorIndex automatically when an external connection writes to the same file DB", () => {
    const tmpDir = makeTempDir("chronicle-ext-dv-");
    const dbPath = path.join(tmpDir, "shared.db");

    const connA = trackStore(new SqliteHistoryStore(dbPath));
    const connB = trackStore(new SqliteHistoryStore(dbPath));

    const query = makeAxisVector(4);

    connA.saveSession(makeSession("conn-a-sess"), [
      {
        turnIndex: 1,
        userPrompt: "Initial turn from A",
        assistantResponse: "Answer A",
        turnVector: makeAxisVector(5),
        createdAt: 1700000001000,
      },
    ]);

    // Warm connection A's VectorIndex
    const initial = connA.searchTurnsVector(query, 5);
    expect(connA.vectorIndexMode).toBe("fp32");
    expect(initial.map((r) => r.sessionId)).toEqual(["conn-a-sess"]);

    // External write on connection B bumps PRAGMA data_version
    connB.saveSession(makeSession("conn-b-sess"), [
      {
        turnIndex: 1,
        userPrompt: "External exact match from B",
        assistantResponse: "Answer B",
        turnVector: query,
        createdAt: 1700000002000,
      },
    ]);

    const refreshed = connA.searchTurnsVector(query, 5);
    expect(refreshed.map((r) => r.sessionId)).toEqual(["conn-b-sess", "conn-a-sess"]);
    expect(refreshed[0].similarity).toBeCloseTo(1.0, 5);
  });

  it("applies SQL candidate pre-filtering symmetrically with searchTurnsFTS across all metadata filters", () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));
    const query = makeAxisVector(0);

    store.saveSession(
      makeSession("filt-root-a", {
        projectPath: "C:\\Work\\AlphaRepo",
        role: "Architect",
        createdAt: 1700000001000,
        lastActiveAt: 1700000010000,
      }),
      [
        {
          turnIndex: 1,
          userPrompt: "sharedtoken alpha root clean",
          assistantResponse: "done",
          turnVector: query,
          errorCount: 0,
          createdAt: 1700000001000,
        },
      ],
    );

    store.saveSession(
      makeSession("filt-sub-a", {
        projectPath: "C:/Work/AlphaRepo",
        role: "Debugger",
        parentId: "filt-root-a",
        rootId: "filt-root-a",
        depth: 1,
        createdAt: 1700000020000,
        lastActiveAt: 1700000030000,
      }),
      [
        {
          turnIndex: 1,
          userPrompt: "sharedtoken alpha subagent error",
          assistantResponse: "failed",
          turnVector: query,
          errorCount: 2,
          createdAt: 1700000020000,
        },
      ],
    );

    store.saveSession(
      makeSession("filt-root-b", {
        adapter: "cursor",
        projectPath: "/srv/beta-repo",
        role: "Reviewer",
        createdAt: 1700000050000,
        lastActiveAt: 1700000060000,
      }),
      [
        {
          turnIndex: 1,
          userPrompt: "sharedtoken beta review",
          assistantResponse: "reviewed",
          turnVector: query,
          errorCount: 0,
          createdAt: 1700000050000,
        },
      ],
    );

    const filterCases: Array<{
      opts: Parameters<SqliteHistoryStore["searchTurnsVector"]>[2];
      expected: string[];
    }> = [
      { opts: { projectPath: "c:/work/alpharepo" }, expected: ["filt-root-a", "filt-sub-a"] },
      { opts: { scope: "workspace" as const }, expected: ["filt-root-b"] },
      { opts: { filter: { role: "debug" } }, expected: ["filt-sub-a"] },
      { opts: { filter: { hasErrors: true } }, expected: ["filt-sub-a"] },
      { opts: { filter: { hasErrors: false } }, expected: ["filt-root-a", "filt-root-b"] },
      { opts: { filter: { onlySubagents: true } }, expected: ["filt-sub-a"] },
      { opts: { filter: { timeRange: "1700000015000..1700000025000" } }, expected: ["filt-sub-a"] },
      { opts: { filter: { onlyUserPrompts: true } }, expected: ["filt-root-a", "filt-sub-a", "filt-root-b"] },
      { opts: { filter: { adapter: "cursor" } }, expected: ["filt-root-b"] },
      { opts: { filter: { sessionId: "filt-root-a" } }, expected: ["filt-root-a"] },
      { opts: { filter: { rootId: "filt-root-a" } }, expected: ["filt-sub-a"] },
      { opts: { filter: { onlyRoot: true } }, expected: ["filt-root-a", "filt-root-b"] },
    ];

    for (const { opts, expected } of filterCases) {
      const vecIds = new Set(store.searchTurnsVector(query, 10, opts).map((r) => r.sessionId));
      const ftsIds = new Set(store.searchTurnsFTS("sharedtoken", 10, opts).map((r) => r.sessionId));
      expect(vecIds).toEqual(ftsIds);
      expect(vecIds).toEqual(new Set(expected));
    }
  });

  it("releases SAVEPOINT vec_load cleanly on empty and undone-only DBs so subsequent writes succeed", () => {
    const query = makeAxisVector(2);

    // Case 1: Fresh empty DB
    const emptyStore = trackStore(new SqliteHistoryStore(":memory:"));
    expect(emptyStore.searchTurnsVector(query, 5)).toEqual([]);
    expect(emptyStore.vectorIndexMode).toBe("empty");

    expect(() =>
      emptyStore.saveSession(makeSession("after-empty-1"), [
        {
          turnIndex: 1,
          userPrompt: "Saved after empty search",
          assistantResponse: "Persisted cleanly",
          turnVector: query,
          createdAt: 1700000001000,
        },
      ]),
    ).not.toThrow();

    expect(() =>
      emptyStore.saveSessions([
        {
          session: makeSession("after-empty-2"),
          turns: [
            {
              turnIndex: 1,
              userPrompt: "Batch saved after empty search",
              assistantResponse: "Persisted cleanly",
              turnVector: makeAxisVector(3),
              createdAt: 1700000002000,
            },
          ],
        },
      ]),
    ).not.toThrow();

    expect(emptyStore.getSession("after-empty-1")?.id).toBe("after-empty-1");
    expect(emptyStore.getSession("after-empty-2")?.id).toBe("after-empty-2");

    const emptyFollowup = emptyStore.searchTurnsVector(query, 5);
    expect(emptyFollowup.map((r) => r.sessionId)).toContain("after-empty-1");
    expect(emptyStore.vectorIndexMode).toBe("fp32");

    // Case 2: Undone-only DB
    const undoneStore = trackStore(new SqliteHistoryStore(":memory:"));
    undoneStore.saveSession(makeSession("undone-only-sess"), [
      {
        turnIndex: 1,
        isUndone: true,
        userPrompt: "Undone prompt",
        assistantResponse: "Undone response",
        turnVector: query,
        createdAt: 1700000001000,
      },
    ]);

    expect(undoneStore.searchTurnsVector(query, 5)).toEqual([]);
    expect(undoneStore.vectorIndexMode).toBe("empty");

    expect(() =>
      undoneStore.saveSession(makeSession("after-undone-1"), [
        {
          turnIndex: 1,
          userPrompt: "Active after undone-only search",
          assistantResponse: "Persisted cleanly",
          turnVector: query,
          createdAt: 1700000002000,
        },
      ]),
    ).not.toThrow();

    expect(() =>
      undoneStore.saveSessions([
        {
          session: makeSession("after-undone-2"),
        },
      ]),
    ).not.toThrow();

    expect(undoneStore.getSession("after-undone-1")?.id).toBe("after-undone-1");
    expect(undoneStore.getSession("after-undone-2")?.id).toBe("after-undone-2");

    const undoneFollowup = undoneStore.searchTurnsVector(query, 5);
    expect(undoneFollowup.map((r) => r.sessionId)).toEqual(["after-undone-1"]);
    expect(undoneStore.vectorIndexMode).toBe("fp32");
  });

  it("short-circuits invalid/fractional limits and empty SQL filters before cold-load and rejects oversized/invalid vectors", () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));
    const query = makeAxisVector(0);

    store.saveSession(makeSession("short-circuit-sess", { projectPath: "/repo/a" }), [
      {
        turnIndex: 1,
        userPrompt: "Active turn in /repo/a",
        assistantResponse: "Answer",
        turnVector: query,
        createdAt: 1700000001000,
      },
    ]);

    expect(store.vectorIndexMode).toBe("empty");

    for (const invalidLimit of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(store.searchTurnsVector(query, invalidLimit)).toEqual([]);
      expect(store.vectorIndexMode).toBe("empty");
    }

    expect(store.searchTurnsVector(query, 5, { projectPath: "/no-match" })).toEqual([]);
    expect(store.vectorIndexMode).toBe("empty");

    // Matching query warms the index
    const matched = store.searchTurnsVector(query, 5);
    expect(matched).toHaveLength(1);
    expect(matched[0].sessionId).toBe("short-circuit-sess");
    expect(store.vectorIndexMode).toBe("fp32");

    // Oversized query and turn vectors throw descriptive RangeError
    expect(() => store.searchTurnsVector(new Float32Array(512), 5)).toThrow(
      new RangeError("Vector dimension 512 exceeds expected 384"),
    );
    expect(() =>
      store.saveSession(makeSession("oversized-turn-sess"), [
        {
          turnIndex: 1,
          userPrompt: "Oversized",
          assistantResponse: "Fail",
          turnVector: new Float32Array(512),
          createdAt: 1700000002000,
        },
      ]),
    ).toThrow(new RangeError("Vector dimension 512 exceeds expected 384"));

    // Undersized and oversized Buffer query vectors throw descriptive RangeError
    expect(() => store.searchTurnsVector(Buffer.alloc(100), 5)).toThrow(
      new RangeError("Invalid query vector byte length: expected 1536, received 100"),
    );
    expect(() => store.searchTurnsVector(Buffer.alloc(512 * 4), 5)).toThrow(
      new RangeError("Invalid query vector byte length: expected 1536, received 2048"),
    );
  });

  it("enforces static import boundary: src/storage/*.ts has zero imports from ../embeddings.js", () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const storageDir = path.resolve(testDir, "..", "storage");
    const files = fs.readdirSync(storageDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = fs.readFileSync(path.join(storageDir, file), "utf8");
      expect(source, `${file} must not import ../embeddings.js`).not.toMatch(
        /from\s+["']\.\.\/embeddings(?:\.[jt]s)?["']/,
      );
    }
  });

  it("decodes multi-dim embeddings in getTurnEmbeddingsMeta and skips malformed/invalid-dim blobs with stderr diagnostics", () => {
    const tmpDir = makeTempDir("chronicle-meta-dim-");
    const dbPath = path.join(tmpDir, "multidim.db");

    const store = trackStore(new SqliteHistoryStore(dbPath));
    store.saveSession(makeSession("multi-dim-sess"), [
      {
        turnIndex: 1,
        userPrompt: "Valid 8-dim turn",
        assistantResponse: "OK",
        createdAt: 1700000001000,
      },
      {
        turnIndex: 2,
        userPrompt: "Truncated 384-dim turn",
        assistantResponse: "Corrupt",
        createdAt: 1700000002000,
      },
      {
        turnIndex: 3,
        userPrompt: "Zero-dim turn",
        assistantResponse: "Corrupt",
        createdAt: 1700000003000,
      },
    ]);

    const expected8 = new Float32Array([0.1, -0.2, 0.3, -0.4, 0.5, -0.6, 0.7, -0.8]);
    const validBlob8 = encodeVectorBlob(expected8, 8);

    const rawDb = new DatabaseSync(dbPath);
    try {
      const turnRows = rawDb
        .prepare("SELECT id, turn_index FROM transcript_turns WHERE session_id = ? ORDER BY turn_index ASC")
        .all("multi-dim-sess") as Array<{ id: number; turn_index: number }>;

      const insertEmb = rawDb.prepare(
        "INSERT INTO turn_embeddings (turn_id, model, dim, text_hash, vector) VALUES (?, ?, ?, ?, ?)",
      );
      insertEmb.run(turnRows[0].id, "custom-8d-model", 8, "hash-1", validBlob8);
      insertEmb.run(turnRows[1].id, "Xenova/all-MiniLM-L6-v2", 384, "hash-2", Buffer.from([1, 2, 3]));
      insertEmb.run(turnRows[2].id, "Xenova/all-MiniLM-L6-v2", 0, "hash-3", Buffer.alloc(0));
    } finally {
      rawDb.close();
    }

    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const meta = store.getTurnEmbeddingsMeta("multi-dim-sess");
    expect(meta.size).toBe(1);

    const validEntry = meta.get(turnEmbeddingKey(1, false));
    expect(validEntry).toBeDefined();
    expect(validEntry?.model).toBe("custom-8d-model");
    expect(validEntry?.vector).toBeInstanceOf(Float32Array);
    expect(validEntry?.vector.length).toBe(8);
    for (let i = 0; i < 8; i++) {
      expect(validEntry?.vector[i]).toBeCloseTo(expected8[i], 6);
    }

    expect(meta.has(turnEmbeddingKey(2, false))).toBe(false);
    expect(meta.has(turnEmbeddingKey(3, false))).toBe(false);

    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledTimes(2);
    expect(stderrSpy).toHaveBeenCalledWith(
      "[Chronicle DB] Skipping malformed turn embedding vector:",
      expect.objectContaining({
        operation: "getTurnEmbeddingsMeta.decode",
        sessionId: "multi-dim-sess",
        turnIndex: 2,
        isUndone: false,
        expectedBytes: 1536,
        actualBytes: 3,
        timestamp: expect.any(String),
      }),
    );
    expect(stderrSpy).toHaveBeenCalledWith(
      "[Chronicle DB] Skipping malformed turn embedding vector:",
      expect.objectContaining({
        operation: "getTurnEmbeddingsMeta.decode",
        sessionId: "multi-dim-sess",
        turnIndex: 3,
        isUndone: false,
        expectedBytes: 0,
        actualBytes: 0,
        timestamp: expect.any(String),
      }),
    );
  });

  it("skips malformed persisted turn_embeddings.vector rows on VectorIndex load with stderr diagnostics and empty fallback", () => {
    const tmpDir = makeTempDir("chronicle-corrupt-vec-");
    const dbPath = path.join(tmpDir, "corrupt-vec.db");
    const query = makeAxisVector(0);

    const store = trackStore(new SqliteHistoryStore(dbPath));
    store.saveSession(makeSession("corrupt-vec-sess"), [
      {
        turnIndex: 1,
        userPrompt: "Valid vectorized turn",
        assistantResponse: "Good",
        turnVector: query,
        createdAt: 1700000001000,
      },
      {
        turnIndex: 2,
        userPrompt: "Soon-to-be corrupted turn",
        assistantResponse: "Corrupt",
        turnVector: makeAxisVector(1),
        createdAt: 1700000002000,
      },
    ]);

    let corruptTurnId = -1;
    const rawDb = new DatabaseSync(dbPath);
    try {
      const row = rawDb
        .prepare("SELECT id FROM transcript_turns WHERE session_id = ? AND turn_index = 2")
        .get("corrupt-vec-sess") as { id: number };
      corruptTurnId = Number(row.id);
      rawDb
        .prepare("UPDATE turn_embeddings SET vector = ? WHERE turn_id = ?")
        .run(Buffer.from([1, 2, 3]), corruptTurnId);
    } finally {
      rawDb.close();
    }

    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const results = store.searchTurnsVector(query, 5);
    expect(results).toHaveLength(1);
    expect(results[0].turnIndex).toBe(1);
    expect(results[0].similarity).toBeCloseTo(1.0, 5);
    expect(store.vectorIndexMode).toBe("fp32");

    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith(
      "[Chronicle DB] Skipping malformed turn embedding vector:",
      expect.objectContaining({
        operation: "vectorIndex.load",
        turnId: corruptTurnId,
        expectedBytes: 1536,
        actualBytes: 3,
        timestamp: expect.any(String),
      }),
    );

    // Now corrupt the remaining row too -> packedCount === 0 falls back to "empty"
    stderrSpy.mockClear();
    const rawDb2 = new DatabaseSync(dbPath);
    try {
      rawDb2.prepare("UPDATE turn_embeddings SET vector = ?").run(Buffer.from([1, 2, 3]));
    } finally {
      rawDb2.close();
    }

    const allBadResults = store.searchTurnsVector(query, 5);
    expect(allBadResults).toEqual([]);
    expect(store.vectorIndexMode).toBe("empty");
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledTimes(2);
  });

  it("verifies closeStore() singleton teardown idempotency and OS file handle release", () => {
    // 1. No-op when uninitialized
    expect(() => closeStore()).not.toThrow();

    // 2. Releases OS file handle and clears storeInstance
    const tmpDir = makeTempDir("chronicle-close-store-");
    const dbPath = path.join(tmpDir, "singleton.db");
    const store = new SqliteHistoryStore(dbPath);
    setStore(store);

    const closeSpy = vi.spyOn(store, "close");
    closeStore();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const renamedPath = `${dbPath}.closed`;
    expect(() => fs.renameSync(dbPath, renamedPath)).not.toThrow();
    expect(fs.existsSync(renamedPath)).toBe(true);

    // 3. Second closeStore() call is a safe no-op
    expect(() => closeStore()).not.toThrow();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("hydrates > 500 top-K results across multiple 500-ID chunks while preserving similarity order", () => {
    const store = trackStore(new SqliteHistoryStore(":memory:"));
    const totalTurns = 505;
    const turns: TurnData[] = [];

    for (let i = 0; i < totalTurns; i++) {
      // Strictly decreasing cosine similarity with axis-0 query [1, 0, ...]
      const angle = (i / totalTurns) * (Math.PI / 2);
      const vec = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
      vec[0] = Math.cos(angle);
      vec[1] = Math.sin(angle);
      turns.push({
        turnIndex: i + 1,
        userPrompt: `Chunked hydration prompt #${i + 1}`,
        assistantResponse: `Chunked hydration response #${i + 1}`,
        turnVector: vec,
        createdAt: 1700000000000 + i * 100,
      });
    }

    store.saveSession(makeSession("chunked-505-sess"), turns, []);

    const query = makeAxisVector(0);
    const results = store.searchTurnsVector(query, totalTurns);

    expect(results).toHaveLength(totalTurns);
    const seenTurnIndices = new Set<number>();
    for (let i = 0; i < results.length; i++) {
      seenTurnIndices.add(results[i].turnIndex);
      expect(results[i].userPrompt.length).toBeGreaterThan(0);
      if (i > 0) {
        expect(results[i - 1].similarity).toBeGreaterThanOrEqual(results[i].similarity);
      }
    }
    expect(seenTurnIndices.size).toBe(totalTurns);
    expect(results[0].turnIndex).toBe(1);
    expect(results[totalTurns - 1].turnIndex).toBe(totalTurns);
  });
});
