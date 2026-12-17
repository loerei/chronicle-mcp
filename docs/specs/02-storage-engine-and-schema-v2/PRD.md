# PRD: Storage Engine Overhaul and Schema V2

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `898a0709495c1c0f2f0a3723557b7c4d3202e06d`

## Problem Statement

Empirical profiling of the live local SQLite database (`~/.config/chronicle-mcp/history.db`: **3.97 GB**, `8,727` sessions, `16,771` turns, `637,751` steps) and static/runtime auditing of `src/db.ts` (2,839 lines) revealed severe storage, concurrency, correctness, and architecture failures:
1. **3.97 GB database bloat and 80,194 foreign-key violations:** `transcript_steps` consumes 3.21 GB (84.8% of DB) storing 2.83 GiB of raw uncompressed cold payloads (`tool_result` = 2.24 GiB, 2.6x zstd-compressible) inline in the main B-tree. Abandoned 1-layer tables (`session_steps`, `session_chunks`) still occupy 235 MB with 80,194 active `PRAGMA foreign_key_check` violations, causing `PRAGMA quick_check` to take 58.3 seconds. Seven secondary indexes (~63 MB) are unused or unusable by any query, while `idx_steps_status` (36.3 MB) indexes 99.3% `'DONE'` rows.
2. **FTS5 silent index corruption and double-indexing:** `transcript_turns` declares `UNIQUE(session_id, turn_index, is_undone) ON CONFLICT REPLACE` while `PRAGMA recursive_triggers` defaults to `0`, causing conflict replacements to bypass `trg_turns_ad` and leave ghost FTS5 hits. Indexing `turn_text` (a 32.4 MB verbatim copy of `user_prompt + assistant_response`) doubles FTS5 size (43.4 MB) and distorts BM25 weights.
3. **Migration hazards, multi-process deadlocks, and suboptimal PRAGMAs:** `PRAGMA user_version` is `0` with ad-hoc swallow-all `ALTER TABLE` loops on every open and import-time `fs.mkdirSync`. `PRAGMA journal_mode = WAL` runs before `busy_timeout = 5000`, and `saveSession` uses `BEGIN TRANSACTION` (`DEFERRED`) with read-before-write, failing immediately (`0 ms`, bypassing `busy_timeout`) with `SQLITE_BUSY` under concurrent MCP processes. Default `synchronous = FULL`, `cache_size = -2000` (2 MB), `mmap_size = 0`, `temp_store = DEFAULT`, missing `PRAGMA optimize`, and missing WAL checkpointing throttle reads and writes.
4. **Query hotspots and verified SQLite bugs:**
   - `getSession(id)` eagerly loads every turn (deserializing all 1,536-byte vectors) and every step (up to 22k rows / 319 ms / +325 MB heap) even for metadata-only callers (`queryTranscript` calls it twice -> 618 ms on max session).
   - `searchTurnsVector` scans all 102.5 MB of mixed-row `transcript_turns` pages and recomputes unit norms/sqrts (`221 ms` live / `973 ms` at 100k turns vs `25.7 ms` slim SQL / `3.3 ms` packed `Float32Array`).
   - Verified bugs diverge from `InMemoryHistoryStore` (915 lines of test-only code shipped in production `src/db.ts`): `MAX(turn_index)` omitting `is_undone = 0`, `lastTurns` dropping `order`/`limit`, missing prefix resolution in `getStepsForTurns`/`getArtifactDescriptors`/`getSubtreeSessionIds`, `AVG(COALESCE(tool_duration_ms, 0))` skewing durations, non-consecutive `thrashingTools` counts, empty `turns = []` leaving stale rows, `totalTurns`/`totalSteps` including undone items, Windows `\` `projectPath` mismatches + unescaped `LIKE`, `parseTimeRange` failing on ISO-8601 colons, and recursive CTE cycles / full `sessions` scan.
   - `SqliteHistoryStore` directly imports concrete `AntigravityAdapter` (`src/db.ts:5`), violating dependency inversion and causing 2,130 sync FS calls (76 ms) inside `getSessionRelationship`.

## Solution

Refactor `src/db.ts` into a cohesive `src/storage/` subsystem remaining on zero-dependency `node:sqlite` (SQLite 3.54.1, WAL mode) and Node.js `>=22.15.0` (for built-in `node:zlib` zstd):
1. **Isolated Storage Bootstrap & Versioned Migration Runner (`PRAGMA user_version`):** Remove import-time `fs.mkdirSync`; configure optimal PRAGMAs in safe order (`busy_timeout` before `WAL`, `synchronous=NORMAL`, `cache_size=-65536`, `temp_store=MEMORY`, `mmap_size=268435456`, `recursive_triggers=ON`, `journal_size_limit=67108864`) parameterized via `OpenDatabaseOptions`; add corruption quarantine (`.corrupt.<timestamp>.<pid>`) on `SQLITE_CORRUPT`/`SQLITE_NOTADB` with bounded Windows `EBUSY`/`EPERM` retry backoff; execute `PRAGMA optimize` + `PRAGMA wal_checkpoint(TRUNCATE)` on `close()`, wired to production process shutdown (`SIGINT`/`SIGTERM`/`server.onclose`/`stdin` EOF/`beforeExit`) via `closeStore()`.
2. **Pure Structural Extraction ($S \to B$):** Extract `src/storage/types.ts`, `src/storage/filters.ts`, and `src/storage/SqliteHistoryStore.ts` out of `src/db.ts` with a strict one-way import hierarchy (`src/db.ts` imports downward from `./storage/*`; `src/storage/*` has zero imports from `../db.js`).
3. **Schema V2 Migration (`user_version = 1`):** Safely drop abandoned `session_steps`/`session_chunks` (reclaiming 235 MB + resolving 80,194 FK violations), prune 7 unused indexes (~63 MB), vertically partition cold step payloads into zstd-compressed `step_payloads` (`node:zlib` `zstdCompressSync`, 2.6x compression), split embeddings into `turn_embeddings(turn_id, model, dim, text_hash, vector)` and drop redundant `turn_text`/`turn_summary`, add precomputed per-step token columns (`context_tokens`, `thinking_tokens`, `output_tokens`) exposed on `StepData` + `sessions.error_count` (preserving `depth`, `total_tokens`, `last_step_index`, `last_tool_executed`), rebuild FTS5 over `(user_prompt, assistant_response)` with column-weighted BM25, add covering/partial indexes, and run one-time `VACUUM`.
4. **Bug Fixes & Deletion of `InMemoryHistoryStore`:** Fix all verified SQLite query/filter/CTE/time-range bugs, migrate all live production callers and all 6 test suites from `InMemoryHistoryStore` to `new SqliteHistoryStore(":memory:")` (`0.49 ms/inst`), and delete the 915-line `InMemoryHistoryStore`, dual-connection `getDb`/`setDb`, `legacy*Shim` helpers, and dead step-matcher code.
5. **Metadata/Hydration Separation, Concurrency, Adapter Decoupling & Fast Vector Index:** Make `getSession(id)` metadata-only (eliminating eager full-session hydration), expose `getTurnEmbeddingsMeta(sessionId)` + `computeTurnTextHash` + `turnEmbeddingKey` for collision-free incremental vector reuse, switch `saveSession` and batched `saveSessions(items)` to single-transaction `BEGIN IMMEDIATE` with guarded `ROLLBACK` + cached `StatementSync` + post-commit `vectorEpoch` invalidation, decouple `AntigravityAdapter` via `GetSessionRelationshipOptions.inboxProvider`, and implement a lazily-populated contiguous `Float32Array` / SQ8 `Int8Array` dot-product search index invalidated via monotonic `vectorEpoch` and `PRAGMA data_version`.

## User Stories

1. As a developer running multiple IDE windows with Chronicle MCP, I want concurrent writes and reads to never fail with immediate `SQLITE_BUSY` deadlocks or silently corrupt FTS5 search results.
2. As a power user with thousands of sessions, I want `history.db` to stay compact (~1 GB instead of 4 GB), semantic search to complete in under 10 ms, and `query_transcript` / `list_sessions` / `get_tool_usage_stats` to return in single-digit milliseconds.
3. As a maintainer, I want a single `SqliteHistoryStore` implementation tested directly via `:memory:` SQLite with versioned migrations, so test behavior matches production 100%.

## Implementation Decisions

- **Engine & Runtime Floor (`node:sqlite` + Node `>=22.15.0`):** Stay on built-in `node:sqlite` (zero native SQLite extension ABI risk) and bump `package.json` `"engines": { "node": ">=22.15.0" }` and `"@types/node": "^22.15.0"` for built-in `node:zlib` `zstdCompressSync` / `zstdDecompressSync`. Reject DuckDB (single-writer lock, no FTS triggers) and LanceDB (no relational ACID/CTE graph). Defer `sqlite-vec` / Rust USearch unless corpus exceeds ~500k turns.
- **Module Layout (`src/storage/` — Strict One-Way Import Hierarchy):**
  `src/db.ts` imports strictly downward from `./storage/*`; `src/storage/*` MUST have zero imports from `../db.js` at every ticket gate, and zero imports from `../embeddings.js` at terminal cutover (`03.2`) so importing storage never eagerly loads `@huggingface/transformers` or mutates `env.cacheDir`.
  - `src/storage/types.ts`: Owns `HistoryStore`, `OpenDatabaseOptions`, `SqliteHistoryStoreOptions`, `GetSessionRelationshipOptions`, `TurnEmbeddingMeta`, `SessionSaveBatchItem`, and all storage option/result interfaces (`ListSessionsOptions`, `GetTurnsOptions`, `GetStepsOptions`, `VectorSearchResult`, `FTSSearchResult`, `SearchHistoryFilter`, `SearchResult`).
  - `src/storage/pragmas.ts`: Connection bootstrap pragmas (`busy_timeout` first, `journal_mode=WAL` for file DBs, `foreign_keys=ON`, `synchronous=NORMAL`, `cache_size=-65536`, `temp_store=MEMORY`, `mmap_size=268435456`, `recursive_triggers=ON`, `journal_size_limit=67108864`) parameterized via `OpenDatabaseOptions` (`??` defaults + `Number.isSafeInteger(v) && v >= 0` validation), `0o700` parent directory creation, single-retry corruption quarantine (closing handles before renaming `dbPath`/`-wal`/`-shm` to `.corrupt.<timestamp>.<pid>`), and graceful shutdown (`PRAGMA optimize`, `wal_checkpoint(TRUNCATE)`).
  - `src/storage/migrations.ts`: Sequential `PRAGMA user_version` runner executing each migration inside `BEGIN IMMEDIATE` (with `PRAGMA foreign_keys = OFF` strictly outside the transaction for 12-step table recreations and `PRAGMA foreign_key_check` inside before `COMMIT`), plus `computeTurnTextHash` and `initDatabaseSchema` delegation.
  - `src/storage/schema.ts`: Fresh Schema V2 DDL (`user_version = 1`) and exact covering/partial index definitions.
  - `src/storage/payload-codec.ts`: Pure zstd framing codec (`0x00` + raw UTF-8 when `byteLength <= 128`, `0x01` + `zstdCompressSync(buf)` when `byteLength > 128`), enforcing `DEFAULT_MAX_DECOMPRESSED_BYTES` (`64 * 1024 * 1024`, configurable via `DecodePayloadOptions.maxDecompressedBytes`) on both `0x00` raw and `0x01` `zlib.zstdDecompressSync(..., { maxOutputLength })` paths, and rejecting empty buffers or unknown prefix bytes with exported `PayloadCodecError`.
  - `src/storage/filters.ts`: Pure query-clause helpers (`escapeLikePattern`, allowlist-constrained `buildNormalizedPathLikeClause`, `applySqliteTurnFilters`, `buildStepFilterClauses`, `parseTimeRange`, `sanitizeFts5Query`) with Windows `\` -> `/` normalization, SQL `LIKE` escaping with `ESCAPE '\'` shared symmetrically across `filters.ts`, `listSessions`, and `getToolUsageStats`, and fixed ISO-8601 `parseTimeRange`.
  - `src/storage/vector-index.ts`: Owns the zero-dependency binary vector framing contract (`DEFAULT_EMBEDDING_DIMENSION = 384`, `encodeVectorBlob`, `decodeVectorBlob` with `Number.isSafeInteger(dim) && dim > 0` validation) and the in-process lazy packed vector matrix (`Float32Array` <= `sq8Threshold`, SQ8 `Int8Array` + per-vector abs-max scale > `sq8Threshold`, default `50_000`) populated strictly over active turns (`SELECT te.turn_id, te.vector FROM turn_embeddings te JOIN transcript_turns t ON t.id = te.turn_id WHERE t.is_undone = 0`), unit-normalizing vectors non-mutatingly at matrix-load and query time (`!Number.isFinite(norm) || norm === 0` -> zero vector; SQ8 `absMax === 0` -> zero scale/slice) with dot-product top-K min-heap, pre-filtered by candidate `turn_id` set from `filters.ts`, invalidated via monotonic `vectorEpoch` on every write and `PRAGMA data_version` on file-backed DBs.
  - `src/storage/SqliteHistoryStore.ts`: Deep repository module implementing `HistoryStore` with zero imports from `../embeddings.js` (routing vector BLOB encoding/decoding and `dim`-aware `getTurnEmbeddingsMeta(sessionId)` through `./vector-index.js`), prepared statement caching, single-transaction `BEGIN IMMEDIATE` writes (`saveSession` & `saveSessions`), metadata-only `getSession(id)`, `getTurnEmbeddingsMeta(sessionId)`, and pure DB graph queries (`getSessionRelationship(id, options)` accepting optional `inboxProvider?: (sessionId: string, adapter: string) => SessionInbox | undefined`).
  - `src/db.ts`: Thin compatibility barrel (retained until Epic 04 removes global singletons) exporting `SqliteHistoryStore`, `HistoryStore`, `initDatabaseSchema`, `getStore`, `setStore`, `closeStore`, `parseTimeRange`, `sanitizeFts5Query`, `computeTurnTextHash`, `turnEmbeddingKey`, `OpenDatabaseOptions`, `SqliteHistoryStoreOptions`, `GetSessionRelationshipOptions`, `TurnEmbeddingMeta`, `SessionSaveBatchItem`, and actively imported legacy types (`StepCategory`, `SearchHistoryFilter`, `SearchResult`).
- **Key Storage Interfaces (`src/storage/types.ts` & `src/adapters/types.ts`):**
  ```ts
  export interface OpenDatabaseOptions {
    busyTimeoutMs?: number;         // default: 5000
    quickCheckMaxBytes?: number;    // default: 64 * 1024 * 1024 (64 MiB)
    cacheSizeKiB?: number;          // default: 65536 (PRAGMA cache_size = -65536)
    mmapSizeBytes?: number;         // default: 268435456 (256 MiB)
    journalSizeLimitBytes?: number; // default: 67108864 (64 MiB)
  }

  export interface SqliteHistoryStoreOptions extends OpenDatabaseOptions {
    sq8Threshold?: number; // default: 50_000; validated as Number.isSafeInteger(v) && v >= 0 (RangeError otherwise)
  }

  export interface GetSessionRelationshipOptions {
    maxDepth?: number;
    includeAncestors?: boolean;
    includeMandate?: boolean;
    inboxProvider?: (sessionId: string, adapter: string) => SessionInbox | undefined;
  }

  export interface TurnEmbeddingMeta {
    turnIndex: number;
    isUndone: boolean;
    textHash: string;
    model: string;
    vector: Float32Array;
  }

  export interface SessionSaveBatchItem {
    session: SessionData;
    turns?: TurnData[];
    steps?: StepData[];
  }

  export function computeTurnTextHash(userPrompt: string, assistantResponse?: string | null): string;
  export function turnEmbeddingKey(turnIndex: number, isUndone: boolean): string; // `${turnIndex}:${isUndone ? 1 : 0}`
  ```
  - `StepData` (`src/adapters/types.ts`) adds optional `inputTokens?: number`, `cacheReadTokens?: number`, `cacheWriteTokens?: number`, `contextTokens?: number`, `thinkingTokens?: number`, `outputTokens?: number`, `tokenSource?: "exact" | "estimated"`.
  - `TurnData` (`src/adapters/types.ts`) relaxes `turnText?: string` to optional.
- **Schema V2 Contract (`user_version = 1`):**
  ```sql
  -- Cold payload vertical partition (zstd-compressed BLOBs via node:zlib; error_message first to stay on primary B-tree leaf page)
  CREATE TABLE step_payloads (
    step_id INTEGER PRIMARY KEY REFERENCES transcript_steps(id) ON DELETE CASCADE,
    error_message TEXT,
    content_z BLOB,
    thinking_z BLOB,
    tool_args_z BLOB,
    tool_result_z BLOB
  );

  -- Vertical vector partition + incremental hash reuse + model metadata
  CREATE TABLE turn_embeddings (
    turn_id INTEGER PRIMARY KEY REFERENCES transcript_turns(id) ON DELETE CASCADE,
    model TEXT NOT NULL DEFAULT 'Xenova/all-MiniLM-L6-v2',
    dim INTEGER NOT NULL DEFAULT 384,
    text_hash TEXT NOT NULL,
    vector BLOB NOT NULL
  );
  ```
  - `sessions` preserves all active columns (`id`, `adapter`, `title`, `project_path`, `first_prompt`, `artifacts`, `files_touched`, `parent_id`, `root_id`, `role`, `depth INTEGER NOT NULL DEFAULT 0`, `total_tokens INTEGER NOT NULL DEFAULT 0`, `last_step_index INTEGER`, `last_tool_executed TEXT`, `created_at`, `last_active_at`, `total_turns`, `total_steps`, `lifecycle_status TEXT NOT NULL DEFAULT 'completed' CHECK (lifecycle_status IN ('completed', 'interrupted_mid_turn', 'in_flight', 'orphaned'))`, `has_turn_completion INTEGER NOT NULL DEFAULT 1 CHECK (has_turn_completion IN (0, 1))`, `log_mtime`, `log_size`, `metadata`) and adds `error_count INTEGER NOT NULL DEFAULT 0` (eliminating `listSessions` correlated subquery).
  - `transcript_steps` retains hot metadata columns plus `input_tokens INTEGER`, `cache_read_tokens INTEGER`, `cache_write_tokens INTEGER`, `context_tokens INTEGER`, `thinking_tokens INTEGER`, `output_tokens INTEGER`, `token_source TEXT CHECK (token_source IS NULL OR token_source IN ('exact', 'estimated'))` (all nullable for legacy rows prior to re-sync; populated by Epic 03 ingestion from Antigravity server-side usage protobufs or byte-length estimation fallback).
  - `transcript_turns` drops `turn_text`, `turn_summary`, and `turn_vector`, unifying uniqueness on `UNIQUE(session_id, is_undone, turn_index) ON CONFLICT REPLACE`.
  - `transcript_turns_fts` indexes `(user_prompt, assistant_response)` with external content `transcript_turns` and `AFTER INSERT`/`DELETE`/`UPDATE` triggers safeguarded by `PRAGMA recursive_triggers = ON`.
  - Covering/partial/expression indexes:
    - `idx_sessions_active ON sessions(last_active_at DESC)`
    - `idx_sessions_created ON sessions(created_at DESC)`
    - `idx_sessions_parent ON sessions(parent_id)`
    - `idx_sessions_root ON sessions(root_id)`
    - `idx_sessions_id_lower ON sessions(LOWER(id))`
    - `idx_sessions_log_stats ON sessions(id, log_mtime, log_size) WHERE log_mtime IS NOT NULL AND log_size IS NOT NULL`
    - `idx_steps_session_turn ON transcript_steps(session_id, turn_index, step_order)`
    - `idx_steps_exec_stats ON transcript_steps(session_id, server_name, tool_name, status, tool_duration_ms) WHERE category = 'execution' AND is_undone = 0 AND tool_name IS NOT NULL`
    - `idx_steps_exec_err ON transcript_steps(session_id, turn_index, step_order, server_name, tool_name) WHERE category = 'execution' AND status = 'ERROR' AND is_undone = 0`
    - `idx_steps_subagent ON transcript_steps(subagent_session_id) WHERE subagent_session_id IS NOT NULL`

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Breaking removal of `InMemoryHistoryStore`, `getDb`, `setDb`, `legacySaveShim`, `legacyQueryShim`, `legacySearchShim`, `HistoryStore.save`/`query`/`search`/`getArtifacts`, `matchToolCall`, `matchStepCategory`, and `isConversationStep` (authorized breaking changes; live callers migrated prior to deletion, and `searchHistory(queryVector, limit, opts)` overload preserved via `store.searchTurnsVector`).
- **`INTENTIONALLY_CHANGED`**: `getSession(id)` returns session metadata only (`turns: undefined`, `steps: undefined`, mapping `errorCount: row.error_count ?? 0`); callers needing turns or steps call `getTurns` / `getSteps` / `getStepsForTurns` explicitly (existing callers in `src/search.ts` and `src/index.ts` updated symmetrically in Ticket `03.1`).
- **`INTENTIONALLY_CHANGED`**: `getSessionRelationship(id, options)` accepts `GetSessionRelationshipOptions` and no longer performs live Antigravity disk `getInbox()` calls internally unless an optional `inboxProvider` callback is passed by the caller (`handleGetSessionRelationship` in `src/index.ts` supplies `inboxProvider` when `includeInbox = args?.includeInbox === true || (args?.includeInbox !== false && detailLevel === "full")`, preserving `McpTools.test.ts` parity while keeping default `compact` requests at zero FS calls).
- **`INTENTIONALLY_CHANGED`**: One-time V1->V2 SQLite migration drops legacy `session_steps`/`session_chunks` tables, removes `turn_text`/`turn_summary`, compresses step payloads with zstd, and compacts disk space via `VACUUM`.
- **`INTENTIONALLY_CHANGED`**: `parseTimeRange` supports ISO-8601 timestamps containing colons (via `..` separator or anchored ISO pair parsing) and throws/rejects malformed non-empty ranges instead of silently returning unfiltered history.

## Testing Decisions

- Test every storage invariant directly against real `SqliteHistoryStore(":memory:")` and temp file-backed SQLite DBs (never mocked SQL drivers).
- Include dedicated V1->V2 migration tests using a realistic V1 fixture DB populated with legacy `session_steps`/`session_chunks` (with dangling FKs), partial V1 schemas, nullable `depth`/`total_tokens`/`lifecycle_status`/`has_turn_completion` stub rows, FTS5 rows, and `turn_vector` blobs, asserting zero data loss, zero `PRAGMA foreign_key_check` violations, valid FTS5 `integrity-check`, and `PRAGMA user_version === 1`.
- Include multi-thread concurrency tests (`node:worker_threads` + `SharedArrayBuffer` holding an active `BEGIN IMMEDIATE` write lock against the same temp file DB) verifying `BEGIN IMMEDIATE` respects `busy_timeout` without 0ms `SQLITE_BUSY` deadlocks, atomic `saveSessions` commit/rollback tests, corruption quarantine tests using a truncated/corrupt temp DB file (plus page-2 corruption `quickCheckMaxBytes` gating and `-wal`/`-shm` sidecar quarantine), and deterministic seeded-PRNG `Float32Array`/SQ8 recall parity tests.

## Out of Scope

- Refactoring `SessionParser.ts`, vendor adapters, `embeddings.ts`, or `syncHistory` (covered in Epic 03).
- Migrating MCP `Server` to `McpServer` + Zod or decomposing `search.ts` / `index.ts` (covered in Epic 04).

## Tickets

**Dependency DAG & Critical Path:**
```text
01.1 -> 01.2 -> 02 -> 04.1 -> 04.2 -> 03.1 -> 03.2
```
*(Strict linear critical path: structural extraction `01.1 -> 01.2` precedes Schema V2 `02`; verified SQLite bug fixes (`04.1`) & `InMemoryHistoryStore` decommissioning (`04.2`) precede `HistoryStore` seam expansion `03.1` and lazy packed vector index cutover `03.2`.)*

- `01.1` — Extract storage bootstrap, safe PRAGMAs, and versioned migration runner (`tickets/01.1-extract-storage-bootstrap-and-migration-runner.md`)
- `01.2` — Extract `SqliteHistoryStore`, `filters.ts`, and `types.ts` out of `src/db.ts` (`tickets/01.2-extract-sqlite-history-store-and-filters-module.md`)
- `02` — Implement Schema V2 vertical partitioning, zstd payloads, and index overhaul (`tickets/02-schema-v2-vertical-partitioning-and-index-overhaul.md`)
- `04.1` — Fix all SQLite query, filter, time-range, and recursive CTE bugs with regression tests (`tickets/04.1-fix-sqlite-query-filter-and-cte-bugs.md`)
- `04.2` — Migrate callers & test suites and delete `InMemoryHistoryStore` (`tickets/04.2-migrate-callers-and-delete-inmemory-store.md`)
- `03.1` — Metadata-only `getSession`, `BEGIN IMMEDIATE` batch writes, `getTurnEmbeddingsMeta`, and `AntigravityAdapter` decoupling (`tickets/03.1-metadata-hydration-concurrency-and-adapter-decoupling.md`)
- `03.2` — Lazy packed vector index (`Float32Array` / SQ8) and terminal cutover (`tickets/03.2-lazy-packed-vector-index-and-cutover.md`)
