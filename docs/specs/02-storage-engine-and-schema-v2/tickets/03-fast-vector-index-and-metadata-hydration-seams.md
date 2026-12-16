# 03 — Add lazy packed vector index, metadata hydration seam, and BEGIN IMMEDIATE writes

## Epic
PRD: Storage Engine Overhaul and Schema V2

## Status
planned

## Blocked by
- `02` — Implement Schema V2 vertical partitioning, zstd payloads, and index overhaul

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Eliminate the three dominant storage runtime bottlenecks proven by T2 profiling: full-table vector scanning (221–973 ms), eager full-session hydration on `getSession` (618 ms on `queryTranscript`), and `BEGIN DEFERRED` multi-process write deadlocks + `AntigravityAdapter` storage coupling.

- [ ] 1. **Create lazy in-memory packed vector index (`Float32Array` + SQ8 `Int8Array` tier)**:
  - **Files:** **[NEW]** [src/storage/vector-index.ts](file:///d:/Projects/chronicle-mcp/src/storage/vector-index.ts)
  - On first `searchTurnsVector` call (never at boot), load `(turn_id, vector)` from slim `turn_embeddings` into a contiguous packed `Float32Array` (`N * dim`, ~23 MB for 16k turns) when `N <= 50_000`, or SQ8 quantized `Int8Array` + `Float32Array` per-vector scales (~36 MB for 100k turns) when `N > 50_000`.
  - Pre-normalize vectors on ingest (`normalizeUnitVector`) and query time so similarity scoring executes a pure unrolled dot product with a bounded top-K min-heap (avoiding `normA`/`normB`/`Math.sqrt` and full $O(N \log N)$ sort).
  - Pre-filter candidates using a fast SQL metadata query (`SELECT t.id FROM transcript_turns t JOIN sessions s ... WHERE ...`) returning allowed `turn_id` set when filters are present, then score only matching rows and fetch snippets (`user_prompt`, `assistant_response`, session metadata) exclusively for the top-K winners in a second pass.
  - Track a monotonic `vectorEpoch` incremented on `saveSession` / `deleteSession` (and check SQLite `PRAGMA data_version` on file-backed DBs so writes from external MCP server processes also invalidate the in-process cache!).

- [ ] 2. **Extract `SqliteHistoryStore` with metadata-only `getSession`, `BEGIN IMMEDIATE`, and cached prepared statements**:
  - **Files:** **[NEW]** [src/storage/SqliteHistoryStore.ts](file:///d:/Projects/chronicle-mcp/src/storage/SqliteHistoryStore.ts) (Replaces: [src/db.ts](file:///d:/Projects/chronicle-mcp/src/db.ts)), **[MODIFY]** [src/db.ts](file:///d:/Projects/chronicle-mcp/src/db.ts), **[MODIFY]** [src/adapters/types.ts](file:///d:/Projects/chronicle-mcp/src/adapters/types.ts), **[MODIFY]** [src/search.ts](file:///d:/Projects/chronicle-mcp/src/search.ts), **[MODIFY]** [src/index.ts](file:///d:/Projects/chronicle-mcp/src/index.ts)
  - Change `getSession(id)` to return session metadata ONLY (do NOT eagerly load `turns` or `steps`), updating callers (`queryTranscript`, `computeSessionBenchmarks`, `getSessionRelationship`, `getArtifactDescriptors`, and tests) to call `getTurns`/`getSteps`/`getStepsForTurns` only when needed and removing the redundant double `getSession` call in `queryTranscript`.
  - Add `getTurnEmbeddingsMeta(sessionId: string): Map<string, { textHash: string; model: string; vector: Float32Array }>` on `HistoryStore` so Epic 03's sync can reuse unchanged turn vectors without re-running ONNX.
  - Update `saveSession` to execute inside `BEGIN IMMEDIATE;` with guarded `ROLLBACK` (`try { db.exec("ROLLBACK;"); } catch {}` never masking the original error), reuse cached `StatementSync` prepared statements on the store instance, skip descendant root-cascade CTE on leaf sessions (`childCount === 0`), and support batched multi-session saves.
  - Remove `import { getAntigravityAdapter } from "./adapters/Antigravity.js"` from storage completely: add an optional `inboxProvider?: (sessionId: string) => { pendingCount: number; details: ... } | null` option to `getSessionRelationship(id, options)` (defaulting to off/skipped unless explicitly requested, eliminating 2,130 sync FS calls by default while preserving optional inbox enrichment via the caller seam).
  - Update `src/db.ts` to re-export `SqliteHistoryStore` and types from `src/storage/`.

- [ ] 3. **Add concurrency, cross-process invalidation, and vector-index parity tests**:
  - **Files:** **[NEW]** [src/__tests__/StorageConcurrencyAndVectors.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/StorageConcurrencyAndVectors.test.ts)
  - Open two `SqliteHistoryStore` instances against the same temp file DB; verify concurrent `saveSession` calls succeed via `BEGIN IMMEDIATE` + `busy_timeout` without 0ms `SQLITE_BUSY` errors.
  - Verify external write on connection B bumps `PRAGMA data_version`, causing connection A's lazy vector index to refresh and return the newly inserted turn.
  - Verify `Float32Array` and SQ8 `Int8Array` vector search ranking parity against brute-force cosine similarity (top-5 recall >= 99% on normalized vectors), and verify `getSession(id)` returns metadata without loading `turns`/`steps`.

## Acceptance Criteria
- [ ] Two concurrent `SqliteHistoryStore` connections writing to the same file DB complete without `SQLITE_BUSY` deadlock.
- [ ] `src/storage/` has zero imports from `src/adapters/Antigravity.ts` or `src/adapters/Cursor.ts`.
- [ ] `getSession(id)` loads zero rows from `transcript_turns`, `transcript_steps`, or `step_payloads`; `queryTranscript` calls `getSession` at most once.
- [ ] `searchTurnsVector` uses the lazy packed vector index, refreshes automatically on local writes and external `PRAGMA data_version` changes, and honors `onlyUserPrompts` and all session filters symmetrically with `searchTurnsFTS`.
- [ ] Execute automated verification command: `pnpm run check`.

## Verification Command
```bash
pnpm run check
```
