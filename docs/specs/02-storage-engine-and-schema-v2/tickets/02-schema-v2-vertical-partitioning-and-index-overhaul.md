# 02 — Implement Schema V2 vertical partitioning, zstd payloads, and index overhaul

## Epic
PRD: Storage Engine Overhaul and Schema V2

## Status
planned

## Blocked by
- `01` — Extract storage bootstrap, safe PRAGMAs, and versioned migration runner

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Define the clean Schema V2 DDL (`user_version = 1`) and lossless V1->V2 migration that drops dead legacy tables and unused indexes, compresses cold step payloads with `node:zlib` zstd, separates `turn_embeddings`, removes `turn_text`/`turn_summary`, fixes FTS5 double-indexing, adds precomputed step token columns, and installs covering/partial indexes.

- [ ] 1. **Create Schema V2 DDL and zstd payload codec**:
  - **Files:** **[NEW]** [src/storage/schema.ts](file:///d:/Projects/chronicle-mcp/src/storage/schema.ts), **[NEW]** [src/storage/payload-codec.ts](file:///d:/Projects/chronicle-mcp/src/storage/payload-codec.ts)
  - `payload-codec.ts`: Pure wrapper around Node's built-in `zlib.zstdCompressSync` / `zlib.zstdDecompressSync` compressing non-empty strings above a small threshold (e.g., `> 128` bytes, or uniform zstd BLOBs with 1-byte framing flag `0x00` raw / `0x01` zstd so tiny strings avoid header overhead) and returning `null` for empty/null payloads.
  - `schema.ts`: Declares fresh V2 schema (`user_version = 1`):
    - `sessions` (adds `error_count INTEGER NOT NULL DEFAULT 0`, keeps `id`, `adapter`, `title`, `project_path`, `first_prompt`, `artifacts`, `files_touched`, `parent_id`, `root_id`, `role`, `created_at`, `last_active_at`, `total_turns`, `total_steps`, `lifecycle_status`, `has_turn_completion`, `log_mtime`, `log_size`, `metadata` with `CHECK` constraints on enums/booleans).
    - `transcript_turns` (drops `turn_text`, `turn_summary`, `turn_vector`; unifies `UNIQUE(session_id, is_undone, turn_index)`).
    - `turn_embeddings(turn_id INTEGER PRIMARY KEY REFERENCES transcript_turns(id) ON DELETE CASCADE, model TEXT NOT NULL, dim INTEGER NOT NULL, text_hash TEXT NOT NULL, vector BLOB NOT NULL)`.
    - `transcript_turns_fts` external-content FTS5 over `(user_prompt, assistant_response)` only, with `trg_turns_ai`, `trg_turns_ad`, `trg_turns_au` triggers.
    - `transcript_steps` (hot metadata only + `context_tokens INTEGER`, `thinking_tokens INTEGER`, `output_tokens INTEGER`, removing inline `content`, `thinking`, `tool_args`, `tool_result`, `error_message`).
    - `step_payloads(step_id INTEGER PRIMARY KEY REFERENCES transcript_steps(id) ON DELETE CASCADE, content_z BLOB, thinking_z BLOB, tool_args_z BLOB, tool_result_z BLOB, error_message TEXT)`.
    - Exact index set: `idx_sessions_active`, `idx_sessions_created`, `idx_sessions_parent`, `idx_sessions_root`, `idx_sessions_log_stats`, `idx_steps_session_turn`, `idx_steps_exec_stats`, `idx_steps_exec_err`, `idx_steps_subagent` (partial `WHERE subagent_session_id IS NOT NULL`). Drops all 7 unused/bloated legacy indexes.

- [ ] 2. **Implement V1->V2 migration (`version: 1`) in `src/storage/migrations.ts`**:
  - **Files:** **[MODIFY]** [src/storage/migrations.ts](file:///d:/Projects/chronicle-mcp/src/storage/migrations.ts), **[MODIFY]** [src/db.ts](file:///d:/Projects/chronicle-mcp/src/db.ts)
  - Detect fresh empty DB (`sqlite_master` has no `sessions` table) -> apply fresh V2 DDL directly and stamp `user_version = 1`.
  - Detect V1 DB (`user_version = 0` and `sessions` exists) -> execute 12-step safe migration with `disableForeignKeys: true`:
    1. `DROP TABLE IF EXISTS session_steps; DROP TABLE IF EXISTS session_chunks;` (clears 235 MB + 80,194 legacy FK violations).
    2. Drop old triggers, FTS5 table, and unused indexes.
    3. Backfill `sessions.error_count` from `transcript_turns` while recreating/updating `sessions`.
    4. Recreate `transcript_turns` without `turn_text`/`turn_summary`/`turn_vector` (unified `UNIQUE(session_id, is_undone, turn_index)`), migrating valid 1,536-byte vectors into `turn_embeddings` with computed SHA-256 `text_hash` of `(user_prompt + "\0" + assistant_response)`.
    5. Recreate `transcript_steps` (hot metadata + nullable `context_tokens`/`thinking_tokens`/`output_tokens`) and migrate payloads into zstd-compressed `step_payloads` in batched chunks so peak memory stays bounded.
    6. Rebuild `transcript_turns_fts` via `INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('rebuild');` and verify `integrity-check`.
    7. Run `PRAGMA foreign_key_check;` before `COMMIT`, and execute `VACUUM;` + `PRAGMA optimize;` in `postCommit`.
  - Update `SqliteHistoryStore` read/write SQL in `src/db.ts` (interim wiring until Ticket 03 completes `SqliteHistoryStore` extraction) so `saveSession`, `getTurns`, `getSteps`, `getStepsForTurns`, `listSessions`, `searchTurnsFTS`, and `searchTurnsVector` operate seamlessly against V2 tables and zstd `step_payloads`.

- [ ] 3. **Add V1->V2 migration, FTS5 integrity, and payload compression tests**:
  - **Files:** **[NEW]** [src/__tests__/SchemaV2Migration.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SchemaV2Migration.test.ts)
  - Build a synthetic V1 database containing legacy `session_steps`/`session_chunks` with broken FKs, sessions, turns with `turn_vector`, steps with large `tool_result`/`thinking` text, and undone turns.
  - Run migration and assert: `PRAGMA user_version === 1`, zero `PRAGMA foreign_key_check` rows, `session_steps`/`session_chunks` absent, `transcript_turns_fts` passes `'integrity-check'` and returns expected hits, `step_payloads` round-trips exact UTF-8 payloads (including emojis/surrogates) with >2x compression on repetitive JSON, `turn_embeddings` preserves exact `Float32Array` values + `text_hash`, and `ON CONFLICT REPLACE` on duplicate turn keys leaves zero FTS5 ghost hits.

## Acceptance Criteria
- [ ] Fresh DBs initialize directly to `PRAGMA user_version = 1` with zero legacy tables or unused indexes.
- [ ] V1 databases containing dangling `session_steps`/`session_chunks` migrate cleanly with zero `PRAGMA foreign_key_check` errors, lossless text/vector round-trip, and valid FTS5 `'integrity-check'`.
- [ ] `step_payloads` compresses realistic >4 KB `tool_result` payloads by >=2x using built-in `node:zlib` zstd.
- [ ] `EXPLAIN QUERY PLAN` verifies `listSessions({ sortBy: "created" })` uses `idx_sessions_created` (no temp B-tree sort) and `getToolUsageStats` uses covering `idx_steps_exec_stats` / `idx_steps_exec_err`.
- [ ] Execute automated verification command: `pnpm run check`.

## Verification Command
```bash
pnpm run check
```
