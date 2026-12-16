# PRD: Storage Engine Overhaul and Schema V2

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `7556ad5f9e08075c080042d521b6931fa467fa2e`

## Problem Statement

Empirical profiling of the live local SQLite database (`~/.config/chronicle-mcp/history.db`: **3.97 GB**, `8,727` sessions, `16,771` turns, `637,751` steps) and static/runtime auditing of `src/db.ts` (2,948 lines) revealed severe storage, concurrency, correctness, and architecture failures:
1. **3.97 GB database bloat and 80,194 foreign-key violations:** `transcript_steps` consumes 3.21 GB (84.8% of DB) storing 2.83 GiB of raw uncompressed cold payloads (`tool_result` = 2.24 GiB, 2.6x zstd-compressible) inline in the main B-tree. Abandoned 1-layer tables (`session_steps`, `session_chunks`) still occupy 235 MB with 80,194 active `PRAGMA foreign_key_check` violations, causing `PRAGMA quick_check` to take 58.3 seconds. Seven secondary indexes (~63 MB) are unused or unusable by any query, while `idx_steps_status` (36.3 MB) indexes 99.3% `'DONE'` rows.
2. **FTS5 silent index corruption and double-indexing:** `transcript_turns` declares `UNIQUE(session_id, turn_index, is_undone) ON CONFLICT REPLACE` while `PRAGMA recursive_triggers` defaults to `0`, causing conflict replacements to bypass `trg_turns_ad` and leave ghost FTS5 hits. Indexing `turn_text` (a 32.4 MB verbatim copy of `user_prompt + assistant_response`) doubles FTS5 size (43.4 MB) and distorts BM25 weights.
3. **Migration hazards, multi-process deadlocks, and suboptimal PRAGMAs:** `PRAGMA user_version` is `0` with ad-hoc swallow-all `ALTER TABLE` loops on every open and import-time `fs.mkdirSync`. `PRAGMA journal_mode = WAL` runs before `busy_timeout = 5000`, and `saveSession` uses `BEGIN TRANSACTION` (`DEFERRED`) with read-before-write, failing immediately (`0 ms`, bypassing `busy_timeout`) with `SQLITE_BUSY` under concurrent MCP processes. Default `synchronous = FULL`, `cache_size = -2000` (2 MB), `mmap_size = 0`, `temp_store = DEFAULT`, missing `PRAGMA optimize`, and missing WAL checkpointing throttle reads and writes.
4. **Query hotspots and 7 verified SQLite bugs:**
   - `getSession(id)` eagerly loads every turn (deserializing all 1,536-byte vectors) and every step (up to 22k rows / 319 ms / +325 MB heap) even for metadata-only callers (`queryTranscript` calls it twice -> 618 ms on max session).
   - `searchTurnsVector` scans all 102.5 MB of mixed-row `transcript_turns` pages and recomputes unit norms/sqrts (`221 ms` live / `973 ms` at 100k turns vs `25.7 ms` slim SQL / `3.3 ms` packed `Float32Array`).
   - Seven verified bugs diverge from `InMemoryHistoryStore` (915 lines of test-only code shipped in production `src/db.ts`): `MAX(turn_index)` omitting `is_undone = 0`, `lastTurns` dropping `order`/`limit`, missing prefix resolution in `getStepsForTurns`/`getArtifactDescriptors`/`getSubtreeSessionIds`, `AVG(COALESCE(tool_duration_ms, 0))` skewing durations, non-consecutive `thrashingTools` counts, empty `turns = []` leaving stale rows, `totalTurns`/`totalSteps` including undone items, Windows `\` `projectPath` mismatches + unescaped `LIKE`, `parseTimeRange` failing on ISO-8601 colons, and recursive CTE cycles / full `sessions` scan.
   - `SqliteHistoryStore` directly imports concrete `AntigravityAdapter` (`src/db.ts:26`), violating dependency inversion and causing 2,130 sync FS calls (76 ms) inside `getSessionRelationship`.

## Solution

Refactor `src/db.ts` into a cohesive `src/storage/` subsystem remaining on zero-dependency `node:sqlite` (SQLite 3.54.1, WAL mode):
1. **Isolated Storage Bootstrap & Versioned Migration Runner (`PRAGMA user_version`):** Remove import-time `fs.mkdirSync`; configure optimal PRAGMAs in safe order (`busy_timeout` before `WAL`, `synchronous=NORMAL`, `cache_size=-65536`, `temp_store=MEMORY`, `mmap_size=268435456`, `recursive_triggers=ON`, `journal_size_limit=67108864`); add corruption quarantine (`.corrupt.<timestamp>`) on `SQLITE_CORRUPT`/`SQLITE_NOTADB`; execute `PRAGMA optimize` + `PRAGMA wal_checkpoint(TRUNCATE)` on `close()`.
2. **Schema V2 Migration (`user_version = 1`):** Safely drop abandoned `session_steps`/`session_chunks` (reclaiming 235 MB + resolving 80,194 FK violations), prune 7 unused indexes (~63 MB), vertically partition cold step payloads into zstd-compressed `step_payloads` (`node:zlib` `zstdCompressSync`, 2.6x compression), split embeddings into `turn_embeddings(turn_id, model, text_hash, vector)` and drop redundant `turn_text`/`turn_summary`, add precomputed per-step token columns (`context_tokens`, `thinking_tokens`, `output_tokens`) + `sessions.error_count`, rebuild FTS5 over `(user_prompt, assistant_response)` with column-weighted BM25, add covering/partial indexes (`idx_sessions_created`, `idx_sessions_log_stats`, `idx_steps_exec_stats`, `idx_steps_exec_err`, unified `transcript_turns` unique key), and run one-time `VACUUM`.
3. **Fast Vector Index & Metadata/Hydration Separation:** Introduce `getSessionMeta(id)` (eliminating eager full-session hydration), expose `getTurnEmbeddingsMeta(sessionId)` for hash-based incremental vector reuse, implement a lazily-populated contiguous `Float32Array` dot-product search index (switching to SQ8 `Int8Array` above 50k turns, invalidated on write via monotonic `vectorEpoch`, cutting 16.8k-turn search from 221 ms -> ~3.3 ms and 100k-turn search from 973 ms -> ~25–35 ms), switch `saveSession` to `BEGIN IMMEDIATE` with guarded `ROLLBACK` + prepared statement caching + incremental diffing, and remove concrete `AntigravityAdapter` coupling from storage.
4. **Bug Fixes & Deletion of `InMemoryHistoryStore`:** Fix all verified SQLite query/filter/CTE/time-range bugs, migrate all test suites from `InMemoryHistoryStore` to `new SqliteHistoryStore(":memory:")` (`0.49 ms/inst`), and delete the 915-line `InMemoryHistoryStore`, dual-connection `getDb`/`setDb`, `legacy*Shim` helpers, and orphaned dead code.

## User Stories

1. As a developer running multiple IDE windows with Chronicle MCP, I want concurrent writes and reads to never fail with immediate `SQLITE_BUSY` deadlocks or silently corrupt FTS5 search results.
2. As a power user with thousands of sessions, I want `history.db` to stay compact (~1 GB instead of 4 GB), semantic search to complete in under 10 ms, and `query_transcript` / `list_sessions` / `get_tool_usage_stats` to return in single-digit milliseconds.
3. As a maintainer, I want a single `SqliteHistoryStore` implementation tested directly via `:memory:` SQLite with versioned migrations, so test behavior matches production 100%.

## Implementation Decisions

- **Engine Choice (`node:sqlite` Retained):** Stay on built-in `node:sqlite` (zero native SQLite extension ABI risk). Reject DuckDB (single-writer lock, no FTS triggers) and LanceDB (no relational ACID/CTE graph). Defer `sqlite-vec` / Rust USearch unless corpus exceeds ~500k turns.
- **Module Layout (`src/storage/`):**
  - `src/storage/pragmas.ts`: Connection bootstrap pragmas (`busy_timeout` first, `journal_mode=WAL` for file DBs, `foreign_keys=ON`, `synchronous=NORMAL`, `cache_size=-65536`, `temp_store=MEMORY`, `mmap_size=268435456`, `recursive_triggers=ON`, `journal_size_limit=67108864`), corruption quarantine helper, and graceful shutdown (`PRAGMA optimize`, `wal_checkpoint(TRUNCATE)`).
  - `src/storage/migrations.ts`: Sequential `PRAGMA user_version` runner executing each migration inside `BEGIN IMMEDIATE` (with `PRAGMA foreign_keys = OFF` strictly outside the transaction for 12-step table recreations and `PRAGMA foreign_key_check` inside before `COMMIT`).
  - `src/storage/vector-index.ts`: In-process lazy packed vector matrix (`Float32Array` <= 50k active turns, SQ8 `Int8Array` + per-vector abs-max scale > 50k turns) with dot-product top-K min-heap, pre-filtered by candidate `turn_id` bitset/set from SQL metadata filters, invalidated via monotonic `vectorEpoch` on every write.
  - `src/storage/SqliteHistoryStore.ts`: Deep repository module implementing `HistoryStore` with prepared statement caching, `BEGIN IMMEDIATE` writes, `getSessionMeta`, `getTurnEmbeddingsMeta`, and pure DB graph queries (accepting an optional `InboxProvider` callback rather than importing `AntigravityAdapter`).
  - `src/storage/filters.ts`: Pure query-clause helpers (Windows `\` -> `/` normalization, SQL `LIKE` wildcard escaping with `ESCAPE '\'`, fixed ISO-8601 `parseTimeRange`, FTS5 sanitizer).
  - `src/db.ts`: Thin compatibility barrel exporting `SqliteHistoryStore`, `HistoryStore`, `getStore`, `setStore`, `parseTimeRange`, `sanitizeFts5Query` until Epic 04 removes global singletons.
- **Schema V2 Contract (`user_version = 1`):**
  ```sql
  -- Cold payload vertical partition (zstd-compressed BLOBs via node:zlib)
  CREATE TABLE step_payloads (
    step_id INTEGER PRIMARY KEY REFERENCES transcript_steps(id) ON DELETE CASCADE,
    content_z BLOB,
    thinking_z BLOB,
    tool_args_z BLOB,
    tool_result_z BLOB,
    error_message TEXT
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
  - `transcript_steps` retains hot metadata columns plus `context_tokens INTEGER`, `thinking_tokens INTEGER`, `output_tokens INTEGER` (nullable for legacy rows prior to re-sync; populated by Epic 03 parser).
  - `sessions` adds `error_count INTEGER NOT NULL DEFAULT 0` (eliminating `listSessions` correlated subquery).
  - `transcript_turns` drops `turn_text`, `turn_summary`, and `turn_vector`, unifying uniqueness on `UNIQUE(session_id, is_undone, turn_index)`.
  - `transcript_turns_fts` indexes `(user_prompt, assistant_response)` with external content `transcript_turns` and `AFTER INSERT`/`DELETE`/`UPDATE` triggers safeguarded by `PRAGMA recursive_triggers = ON`.
  - Covering/partial indexes:
    - `idx_sessions_created ON sessions(created_at DESC)`
    - `idx_sessions_log_stats ON sessions(id, log_mtime, log_size) WHERE log_mtime IS NOT NULL AND log_size IS NOT NULL`
    - `idx_steps_exec_stats ON transcript_steps(session_id, server_name, tool_name, status, tool_duration_ms) WHERE category = 'execution' AND is_undone = 0 AND tool_name IS NOT NULL`
    - `idx_steps_exec_err ON transcript_steps(session_id, turn_index, step_order, server_name, tool_name) WHERE category = 'execution' AND status = 'ERROR' AND is_undone = 0`
    - `idx_steps_subagent ON transcript_steps(subagent_session_id) WHERE subagent_session_id IS NOT NULL`

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Breaking removal of `InMemoryHistoryStore`, `getDb`, `setDb`, `legacySaveShim`, `legacyQueryShim`, `legacySearchShim`, and `HistoryStore.save`/`query`/`search` transitional methods (authorized breaking changes).
- **`INTENTIONALLY_CHANGED`**: `getSession(id)` returns session metadata only (no eager `turns`/`steps` array hydration); callers needing turns or steps call `getTurns` / `getSteps` / `getStepsForTurns` explicitly (existing callers in `src/search.ts` and `src/index.ts` updated symmetrically in Ticket 03).
- **`INTENTIONALLY_CHANGED`**: `getSessionRelationship(id, options)` no longer performs live Antigravity disk `getInbox()` calls internally unless an optional `inboxProvider` callback is passed by the caller (`includeInbox` opt-in).
- **`INTENTIONALLY_CHANGED`**: One-time V1->V2 SQLite migration drops legacy `session_steps`/`session_chunks` tables, removes `turn_text`/`turn_summary`, compresses step payloads with zstd, and compacts disk space via `VACUUM`.
- **`INTENTIONALLY_CHANGED`**: `parseTimeRange` supports ISO-8601 timestamps containing colons (via `..` separator or anchored ISO pair parsing) and throws/rejects malformed non-empty ranges instead of silently returning unfiltered history.

## Testing Decisions

- Test every storage invariant directly against real `SqliteHistoryStore(":memory:")` and temp file-backed SQLite DBs (never mocked SQL drivers).
- Include dedicated V1->V2 migration tests using a realistic V1 fixture DB populated with legacy `session_steps`/`session_chunks` (with dangling FKs), FTS5 rows, and `turn_vector` blobs, asserting zero data loss, zero `PRAGMA foreign_key_check` violations, valid FTS5 `integrity-check`, and `PRAGMA user_version === 1`.
- Include multi-connection concurrency tests (two `DatabaseSync` handles on the same temp file DB) verifying `BEGIN IMMEDIATE` respects `busy_timeout` without 0ms `SQLITE_BUSY` deadlocks, and corruption quarantine tests using a truncated/corrupt temp DB file.

## Out of Scope

- Refactoring `SessionParser.ts`, vendor adapters, `embeddings.ts`, or `syncHistory` (covered in Epic 03).
- Migrating MCP `Server` to `McpServer` + Zod or decomposing `search.ts` / `index.ts` (covered in Epic 04).

## Tickets

- `01` — Extract storage bootstrap, safe PRAGMAs, and versioned migration runner (`tickets/01-extract-storage-bootstrap-and-migration-runner.md`)
- `02` — Implement Schema V2 vertical partitioning, zstd payloads, and index overhaul (`tickets/02-schema-v2-vertical-partitioning-and-index-overhaul.md`)
- `03` — Add lazy packed vector index, metadata hydration seam, and BEGIN IMMEDIATE writes (`tickets/03-fast-vector-index-and-metadata-hydration-seams.md`)
- `04` — Fix all SQLite query/filter/CTE bugs and delete InMemoryHistoryStore (`tickets/04-fix-sqlite-query-bugs-and-delete-inmemory-store.md`)
