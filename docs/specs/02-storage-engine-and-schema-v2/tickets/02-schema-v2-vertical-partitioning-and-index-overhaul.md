# 02 — Implement Schema V2 vertical partitioning, zstd payloads, and index overhaul

## Epic
PRD: Storage Engine Overhaul and Schema V2

## Status
planned

## Blocked by
- `01.2` — Extract `SqliteHistoryStore`, `filters.ts`, and `types.ts` out of `src/db.ts`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Define the clean Schema V2 DDL (`user_version = 1`), canonical zstd payload codec, Node `>=22.15.0` engine floor, lossless V1->V2 migration (handling partial V1 schemas and nullable legacy columns), and direct V2 SQL cutover on `src/storage/SqliteHistoryStore.ts`.

- [x] 1. **Create Schema V2 DDL, zstd payload codec, `StepData`/`TurnData` token/text seams, and Node engine floor**:
  - **Files:** **[NEW]** [src/storage/schema.ts](file:///d:/Projects/chronicle-mcp/src/storage/schema.ts) (Replaces: DDL in [src/storage/migrations.ts](file:///d:/Projects/chronicle-mcp/src/storage/migrations.ts), originally [src/db.ts](file:///d:/Projects/chronicle-mcp/src/db.ts)), **[NEW]** [src/storage/payload-codec.ts](file:///d:/Projects/chronicle-mcp/src/storage/payload-codec.ts), **[MODIFY]** [src/adapters/types.ts](file:///d:/Projects/chronicle-mcp/src/adapters/types.ts), **[MODIFY]** [package.json](file:///d:/Projects/chronicle-mcp/package.json), **[MODIFY]** [pnpm-lock.yaml](file:///d:/Projects/chronicle-mcp/pnpm-lock.yaml)
  - `package.json` & `pnpm-lock.yaml`: Bump `"engines": { "node": ">=22.15.0" }` and `"@types/node": "^22.15.0"` to match the minimum Node.js version exposing `node:zlib` `zstdCompressSync` / `zstdDecompressSync`, and update `pnpm-lock.yaml` accordingly so CI `pnpm install --frozen-lockfile` stays in sync.
  - `src/adapters/types.ts`:
    - Add optional per-step token fields to `StepData`:
      ```ts
      export interface StepData {
        // ... existing fields
        inputTokens?: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        contextTokens?: number;
        thinkingTokens?: number;
        outputTokens?: number;
        tokenSource?: "exact" | "estimated";
      }
      ```
    - Relax `TurnData.turnText` (`src/adapters/types.ts:44`) to optional `turnText?: string`.
  - `payload-codec.ts`: Pure wrapper around Node's built-in `zlib.zstdCompressSync` / `zlib.zstdDecompressSync` with one canonical 1-byte framing format and an explicit synchronous decompression cap:
    - Return `null` for `null` / `undefined` / empty strings on encode, and `null` for `null` / `undefined` on decode.
    - When UTF-8 `byteLength <= 128`: prefix `0x00` + raw UTF-8 bytes.
    - When UTF-8 `byteLength > 128`: prefix `0x01` + `zstdCompressSync(buf)`.
    - On decode, enforce `DEFAULT_MAX_DECOMPRESSED_BYTES` (`64 * 1024 * 1024`, configurable via `DecodePayloadOptions.maxDecompressedBytes`), reject empty buffers and unknown framing prefix bytes with exported `PayloadCodecError`, and pass `{ maxOutputLength: maxBytes }` to `zlib.zstdDecompressSync`:
      ```ts
      import zlib from "node:zlib";

      export class PayloadCodecError extends Error {
        constructor(message: string, options?: ErrorOptions) {
          super(message, options);
          this.name = "PayloadCodecError";
        }
      }

      export const DEFAULT_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB

      export interface DecodePayloadOptions {
        maxDecompressedBytes?: number;
      }

      export function decodePayload(
        buf: Uint8Array | Buffer | null | undefined,
        options?: DecodePayloadOptions,
      ): string | null {
        if (buf === null || buf === undefined) return null;
        const maxBytes = options?.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
          throw new RangeError(`maxDecompressedBytes must be a positive safe integer, got: ${String(maxBytes)}`);
        }
        if (buf.byteLength === 0) {
          throw new PayloadCodecError("Invalid step payload framing: empty buffer");
        }
        const prefix = buf[0];
        if (prefix === 0x00) {
          if (buf.byteLength - 1 > maxBytes) {
            throw new RangeError(`Raw step payload exceeds maxDecompressedBytes (${maxBytes})`);
          }
          return Buffer.from(buf.buffer, buf.byteOffset + 1, buf.byteLength - 1).toString("utf8");
        }
        if (prefix === 0x01) {
          return zlib.zstdDecompressSync(buf.subarray(1), { maxOutputLength: maxBytes }).toString("utf8");
        }
        throw new PayloadCodecError(`Unknown step payload framing prefix: 0x${prefix.toString(16)}`);
      }
      ```
  - `schema.ts`: Declares fresh V2 schema (`user_version = 1`):
    - `sessions`: preserves all active persisted columns including `depth INTEGER NOT NULL DEFAULT 0`, `total_tokens INTEGER NOT NULL DEFAULT 0`, `last_step_index INTEGER`, `last_tool_executed TEXT`, plus `id`, `adapter`, `title`, `project_path`, `first_prompt`, `artifacts`, `files_touched`, `parent_id`, `root_id`, `role`, `created_at`, `last_active_at`, `total_turns`, `total_steps`, `log_mtime`, `log_size`, `metadata`, adds `error_count INTEGER NOT NULL DEFAULT 0`, and enforces exact enum/boolean defaults and `CHECK` constraints so parent/root/child stub `INSERT OR IGNORE` statements succeed without supplying optional lifecycle columns:
      ```sql
      lifecycle_status TEXT NOT NULL DEFAULT 'completed'
        CHECK (lifecycle_status IN ('completed', 'interrupted_mid_turn', 'in_flight', 'orphaned')),
      has_turn_completion INTEGER NOT NULL DEFAULT 1
        CHECK (has_turn_completion IN (0, 1))
      ```
      *(Keep `transcript_steps.status` free of a narrow enum `CHECK` because `SessionParser.ts:397,744` persists raw log status strings.)*
    - `transcript_turns`: drops `turn_text`, `turn_summary`, `turn_vector`; unifies `UNIQUE(session_id, is_undone, turn_index) ON CONFLICT REPLACE`.
    - `turn_embeddings(turn_id INTEGER PRIMARY KEY REFERENCES transcript_turns(id) ON DELETE CASCADE, model TEXT NOT NULL DEFAULT 'Xenova/all-MiniLM-L6-v2', dim INTEGER NOT NULL DEFAULT 384, text_hash TEXT NOT NULL, vector BLOB NOT NULL)`.
    - `transcript_turns_fts`: external-content FTS5 over `(user_prompt, assistant_response)` only, with `trg_turns_ai`, `trg_turns_ad`, `trg_turns_au` triggers.
    - `transcript_steps`: hot metadata only + `input_tokens INTEGER`, `cache_read_tokens INTEGER`, `cache_write_tokens INTEGER`, `context_tokens INTEGER`, `thinking_tokens INTEGER`, `output_tokens INTEGER`, `token_source TEXT CHECK (token_source IS NULL OR token_source IN ('exact', 'estimated'))`, removing inline `content`, `thinking`, `tool_args`, `tool_result`, `error_message`.
    - `step_payloads`: place `error_message TEXT` immediately after `step_id` (before the 4 BLOB columns) so SQLite stores `error_message` on the primary B-tree leaf page without traversing overflow chains:
      ```sql
      CREATE TABLE step_payloads (
        step_id INTEGER PRIMARY KEY REFERENCES transcript_steps(id) ON DELETE CASCADE,
        error_message TEXT,
        content_z BLOB,
        thinking_z BLOB,
        tool_args_z BLOB,
        tool_result_z BLOB
      );
      ```
    - Exact index set (exported as a shared V2 index DDL helper used by both `schema.ts` fresh initialization and `migrations.ts` V1->V2 migration): `idx_sessions_active`, `idx_sessions_created`, `idx_sessions_parent`, `idx_sessions_root`, `idx_sessions_id_lower` (`CREATE INDEX IF NOT EXISTS idx_sessions_id_lower ON sessions(LOWER(id));`), `idx_sessions_log_stats`, `idx_steps_session_turn`, `idx_steps_exec_stats`, `idx_steps_exec_err`, `idx_steps_subagent` (partial `WHERE subagent_session_id IS NOT NULL`). Drops all 7 unused/bloated legacy indexes.

- [x] 2. **Implement V1->V2 migration (`version: 1`) and `computeTurnTextHash` in `src/storage/migrations.ts`**:
  - **Files:** **[MODIFY]** [src/storage/migrations.ts](file:///d:/Projects/chronicle-mcp/src/storage/migrations.ts), **[MODIFY]** [src/db.ts](file:///d:/Projects/chronicle-mcp/src/db.ts)
  - Export canonical pure helper `computeTurnTextHash(userPrompt: string, assistantResponse?: string | null): string` (SHA-256 hex of `${userPrompt}\0${assistantResponse ?? ""}`) from `src/storage/migrations.ts` (and re-export via `src/db.ts`).
  - Have `initDatabaseSchema(db)` delegate directly to `runMigrations(db)` so `src/__tests__/HistoryStore.test.ts:971-1011` remains green unmodified.
  - Detect fresh empty DB (`sqlite_master` has no `sessions` table) inside migration `v1`'s `up(db)` (or gated strictly on `migrations === MIGRATIONS` so synthetic `runMigrations(freshMemDb, syntheticMigrations)` tests from Ticket `01.1` execute without interference) -> apply fresh V2 DDL directly and stamp `user_version = 1`.
  - Detect V1 DB (`user_version = 0` and `sessions` exists) -> execute 12-step safe migration with `disableForeignKeys: true`, introspecting existing tables (`sqlite_master`) and columns (`PRAGMA table_info(sessions)`, `PRAGMA table_info(transcript_steps)`) before copying rows so partial legacy V1 schemas (missing `root_id`, `log_mtime`, `lifecycle_status`, or lacking `transcript_turns`/`transcript_steps`) migrate cleanly:
    1. `DROP TABLE IF EXISTS session_steps; DROP TABLE IF EXISTS session_chunks;` (clears 235 MB + 80,194 legacy FK violations).
    2. Drop old triggers, FTS5 table, and unused indexes.
    3. Recreate `sessions`: copy `COALESCE(depth, 0)`, `COALESCE(total_tokens, 0)`, `COALESCE(total_turns, 0)`, and `COALESCE(total_steps, 0)` (since V1 allows `NULL`s while V2 enforces `NOT NULL DEFAULT 0` / clean integer counts), normalize `lifecycle_status` (`CASE WHEN lifecycle_status IN ('completed', 'interrupted_mid_turn', 'in_flight', 'orphaned') THEN lifecycle_status ELSE 'completed' END`) and `has_turn_completion` (`CASE WHEN has_turn_completion = 0 THEN 0 ELSE 1 END`) when those columns exist on V1 (so V1 stub rows with `NULL` or legacy values migrate cleanly), copy `last_step_index`, `last_tool_executed`, and all optional legacy columns (defaulting when absent on older V1 schemas); gate `error_count` backfill on `hasTurnsTable` (`COALESCE((SELECT SUM(error_count) FROM transcript_turns WHERE session_id = sessions.id AND is_undone = 0), 0)` when `transcript_turns` exists, else `0`).
    4. When `transcript_turns` exists, recreate it without `turn_text`/`turn_summary`/`turn_vector` (unified `UNIQUE(session_id, is_undone, turn_index) ON CONFLICT REPLACE`), explicitly preserving the primary key `id` column so `turn_embeddings.turn_id` stays 1-to-1 aligned with `transcript_turns.id` across `AUTOINCREMENT` rowid gaps:
       ```sql
       INSERT INTO transcript_turns_v2 (
         id, session_id, turn_index, user_prompt, assistant_response,
         input_tokens, output_tokens, thinking_tokens, tool_count, error_count,
         duration_ms, is_undone, created_at
       )
       SELECT
         id, session_id, turn_index, user_prompt, assistant_response,
         input_tokens, output_tokens, thinking_tokens, tool_count, error_count,
         duration_ms, COALESCE(is_undone, 0), created_at
       FROM transcript_turns;
       ```
       *(Or, if inserting inside the keyset/`stmt.iterate()` loop, explicitly bind `row.id` and `row.is_undone ?? 0` into `transcript_turns_v2(id, ...)` and `turn_embeddings(turn_id, ...)`.)* Migrate valid 1,536-byte vectors into `turn_embeddings` with `computeTurnTextHash(user_prompt, assistant_response)` using $O(N)$ keyset cursor (`WHERE id > ? ORDER BY id ASC LIMIT 1000`, advancing `lastId = rows[rows.length - 1].id`) or `stmt.iterate()` (NEVER `OFFSET` pagination or `.all()`), tracking a `skippedMalformedVectors` counter for any non-null `turn_vector` rows whose byte length differs from `1536`, and preparing the `INSERT INTO turn_embeddings` statement once outside the streaming loop (else create empty V2 `transcript_turns` and `turn_embeddings`).
    5. When `transcript_steps` exists, recreate it (hot metadata + nullable `input_tokens`/`cache_read_tokens`/`cache_write_tokens`/`context_tokens`/`thinking_tokens`/`output_tokens`/`token_source`), explicitly preserving the primary key `id` column and coalescing `COALESCE(is_undone, 0)` (`INSERT INTO transcript_steps_v2 (id, ..., is_undone, ...) SELECT id, ..., COALESCE(is_undone, 0), ... FROM transcript_steps`) so `step_payloads.step_id` stays 1-to-1 aligned with `transcript_steps.id` across `AUTOINCREMENT` rowid gaps *(or, preferably for single-pass disk I/O over V1 `transcript_steps` where trailing metadata columns follow large inline payload columns at `src/db.ts:694-706`, explicitly bind `row.id` and `row.is_undone ?? 0` into both `transcript_steps_v2(id, ...)` and `step_payloads(step_id, ...)` inside the same keyset/`stmt.iterate()` loop)*, and migrate payloads into framed zstd `step_payloads` using $O(N)$ keyset cursor (`WHERE id > ? ORDER BY id ASC LIMIT 1000`, advancing `lastId = rows[rows.length - 1].id`) or `stmt.iterate()` (explicitly prohibiting `OFFSET` pagination and `.all()`), preparing `INSERT INTO transcript_steps_v2` and `INSERT INTO step_payloads` once outside the streaming loop and skipping `INSERT INTO step_payloads` whenever all 5 payload columns (`error_message`, `content`, `thinking`, `tool_args`, `tool_result`) are `null`/empty (else create empty V2 `transcript_steps` and `step_payloads`).
    6. Create all V2 indexes via the shared V2 index DDL helper (including `idx_sessions_id_lower`), rebuild `transcript_turns_fts` via `INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('rebuild');` and verify `integrity-check`, and emit a concise one-time V1->V2 migration progress summary on `stderr` (start `[Chronicle DB] Migrating schema v0 -> v1...` and completion with migrated turn/step counts, `skippedMalformedVectors` when `> 0`, and monotonic elapsed duration `Math.round(performance.now() - startMs)` in `ms`).
    7. Run `PRAGMA foreign_key_check;` before `COMMIT`, and execute `VACUUM;` + `PRAGMA optimize;` in `postCommit`, wrapping each in its own defensive `try/catch` to log a structured `stderr` warning (NEVER `stdout`) if disk space is tight (e.g., `SQLITE_FULL`) rather than crashing startup after `user_version = 1` is already committed:
       ```ts
       // Inside VACUUM catch:
       console.error("[Chronicle DB] Post-migration VACUUM skipped:", {
         operation: "migration.postCommit.vacuum",
         version: 1,
         error: err instanceof Error ? err.message : String(err),
         timestamp: new Date().toISOString(),
       });
       // Inside PRAGMA optimize catch:
       console.error("[Chronicle DB] Post-migration PRAGMA optimize skipped:", {
         operation: "migration.postCommit.optimize",
         version: 1,
         error: err instanceof Error ? err.message : String(err),
         timestamp: new Date().toISOString(),
       });
       ```

- [x] 3. **Update `SqliteHistoryStore` SQL methods directly for Schema V2**:
  - **Files:** **[MODIFY]** [src/storage/types.ts](file:///d:/Projects/chronicle-mcp/src/storage/types.ts), **[MODIFY]** [src/storage/SqliteHistoryStore.ts](file:///d:/Projects/chronicle-mcp/src/storage/SqliteHistoryStore.ts)
  - Add `includePayloads?: boolean` (default `true` for full backward compatibility) to `GetStepsOptions` in `src/storage/types.ts`. In `SqliteHistoryStore.getSteps` and `SqliteHistoryStore.getStepsForTurns`, when `options.includePayloads === false`, query `SELECT st.*, sp.error_message FROM transcript_steps st LEFT JOIN step_payloads sp ON sp.step_id = st.id ...` and skip selecting/decompressing `content_z`, `thinking_z`, `tool_args_z`, and `tool_result_z` (leaving `content`, `thinking`, `toolArgs`, and `toolResult` as `undefined` while preserving `errorMessage` and all hot metadata columns).
  - Update `saveSession`, `getSession`, `getTurns`, `getSteps`, `getStepsForTurns`, `listSessions`, `getToolUsageStats`, `searchTurnsFTS`, and `searchTurnsVector` directly in `src/storage/SqliteHistoryStore.ts` to read/write Schema V2 tables and framed zstd `step_payloads`:
    - **Per-step tokens, sparse `step_payloads`, & bounded payload decoding:** `saveSession` binds `step.inputTokens ?? null`, `step.cacheReadTokens ?? null`, `step.cacheWriteTokens ?? null`, `step.contextTokens ?? null`, `step.thinkingTokens ?? null`, `step.outputTokens ?? null`, `step.tokenSource ?? null` into `transcript_steps`, and skips `INSERT INTO step_payloads` whenever all 5 payload fields (`errorMessage`, `content`, `thinking`, `toolArgs`, `toolResult`) are `null`/empty. `mapRowToStepData` (used by both `getSteps` and `getStepsForTurns`) routes all 4 compressed step payload columns (`content_z`, `thinking_z`, `tool_args_z`, `tool_result_z`) through `decodeStepPayloadColumn` (inheriting `DEFAULT_MAX_DECOMPRESSED_BYTES` via `decodePayload`, wrapping decode failures with `(session_id, turn_index, step_order, column)` entity context and `{ cause: err }`):
      ```ts
      function decodeStepPayloadColumn(
        row: { session_id: string; turn_index: number; step_order: number },
        column: "content_z" | "thinking_z" | "tool_args_z" | "tool_result_z",
        value: Uint8Array | Buffer | null | undefined,
      ): string | undefined {
        try {
          return decodePayload(value) ?? undefined;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Failed to decode step_payloads.${column} (session_id=${row.session_id}, turn_index=${row.turn_index}, step_order=${row.step_order}): ${detail}`,
            { cause: err },
          );
        }
      }
      ```
      and hydrates `inputTokens: r.input_tokens ?? undefined`, `cacheReadTokens: r.cache_read_tokens ?? undefined`, `cacheWriteTokens: r.cache_write_tokens ?? undefined`, `contextTokens: r.context_tokens ?? undefined`, `thinkingTokens: r.thinking_tokens ?? undefined`, `outputTokens: r.output_tokens ?? undefined`, `tokenSource: (r.token_source as StepData["tokenSource"]) ?? undefined`.
    - **Internal SQL builder seams (exported from `src/storage/SqliteHistoryStore.ts` ONLY — do NOT re-export on `src/db.ts`)**:
      - `export function buildListSessionsSql(options: ListSessionsOptions = {}, resolvedProjectPath?: string): { sql: string; params: (string | number)[] }` (accepting caller-resolved `resolvedProjectPath` so `SqliteHistoryStore.listSessions` stays decoupled from `this.getActiveProjectPath()`, and clamping finite `limit` to `[1, Number.MAX_SAFE_INTEGER]` and finite `offset` to `[0, Number.MAX_SAFE_INTEGER]` to prevent SQLite `REAL` `datatype mismatch` on values `>= 2^63`).
      - `export function buildToolUsageStatsSql(sessionSubquery: string): string` pinning `FROM transcript_steps st INDEXED BY idx_steps_exec_stats` so un-`ANALYZE`d databases (including fresh production V2 DBs prior to first `PRAGMA optimize;`) deterministically select `idx_steps_exec_stats` instead of falling back to `idx_steps_session_turn`.
    - **`sessions.error_count` & metadata-only counter preservation:** `saveSession` projects `error_count, total_turns, total_steps` in its existing-row lookup (`SELECT parent_id, root_id, depth, title, error_count, total_turns, total_steps FROM sessions WHERE id = ?`), computes `error_count` over active (`!t.isUndone`) turns when `turns !== undefined`, and when `turns === undefined` / `steps === undefined` preserves existing counts on metadata-only updates (`session.errorCount ?? existing?.error_count ?? 0`, `session.totalTurns ?? existing?.total_turns ?? 0`, `session.totalSteps ?? existing?.total_steps ?? 0`), persisting `error_count = excluded.error_count`. `getSession` maps `errorCount: row.error_count ?? 0`; `listSessions` reads `s.error_count` directly and replaces both `EXISTS`/`NOT EXISTS (SELECT 1 FROM transcript_turns ...)` predicates with `s.error_count > 0` / `s.error_count = 0`.
    - **`getToolUsageStats` (`thrashSql`):** Scan `transcript_steps` via `idx_steps_exec_err` and `LEFT JOIN step_payloads sp ON sp.step_id = st.id` for `sample_error` (since `error_message` moved to `step_payloads`).
    - **`getTurns()` non-join contract:** `getTurns()` does NOT join `turn_embeddings` (leaving `turnVector: undefined` to preserve vertical-partitioning latency). Do NOT modify `src/__tests__/SessionParser.test.ts` in this ticket (it still uses `InMemoryHistoryStore` until Ticket `04.2`).
    - **Sparse `saveSession` embeddings & non-empty `normalizeTurnVector` contract:** Mirror the sparse `step_payloads` rule for `turn_embeddings` — only execute `INSERT INTO turn_embeddings` (with `computeTurnTextHash(t.userPrompt, t.assistantResponse)`) when `turn.turnVector != null && turn.turnVector.length > 0` (covering `undefined`, runtime `null`, `[]`, and `new Float32Array(0)` while preserving explicit zero-magnitude vectors such as `new Float32Array(384)` required by Ticket `03.2`'s zero-norm test). Update `normalizeTurnVector(vector: Float32Array | number[]): Buffer` to throw `RangeError("Turn vector must be non-empty")` when `vector.length === 0` (matching the fail-fast `RangeError` for `vector.length > EMBEDDING_DIMENSION` in Ticket `03.2`) instead of synthesizing a 1,536-byte all-zero `Buffer`.

- [ ] 4. **Add V1->V2 migration, FTS5 integrity, payload compression, and token round-trip tests**:
  - **Files:** **[NEW]** [src/__tests__/SchemaV2Migration.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SchemaV2Migration.test.ts)
  - Build a synthetic V1 database containing legacy `session_steps`/`session_chunks` with broken FKs, sessions with `depth`, `total_tokens`, `last_step_index`, `last_tool_executed` (plus a row with `depth = NULL, total_tokens = NULL` and a V1 stub session row with `lifecycle_status = NULL, has_turn_completion = NULL`), turns with `turn_vector`, steps with large `tool_result`/`thinking` text, and undone turns.
  - Also test a partial V1 database containing only a minimal `sessions` table lacking `transcript_turns`/`transcript_steps` and optional columns (`root_id`, `log_mtime`, `lifecycle_status`).
  - Run migration and assert: `PRAGMA user_version === 1`, zero `PRAGMA foreign_key_check` rows, `session_steps`/`session_chunks` absent, `depth`/`total_tokens`/`last_step_index`/`last_tool_executed` preserved (with `NULL` `depth`/`total_tokens` coalesced to `0` and `NULL` `lifecycle_status`/`has_turn_completion` normalized to `'completed'`/`1` with zero constraint errors), `sessions.error_count` accurately backfilled, `transcript_turns_fts` passes `'integrity-check'` and returns expected hits, `step_payloads` round-trips exact UTF-8 payloads (including emojis/surrogates) with >2x compression on repetitive JSON and rejects unknown framing bytes with `PayloadCodecError`, `encodePayload` respects UTF-8 byte-length `128`/`129` framing (`encodePayload("a".repeat(128))![0] === 0x00`, `encodePayload("a".repeat(129))![0] === 0x01`, and `encodePayload("🚀".repeat(40))![0] === 0x01` where `length === 80 <= 128` and `Buffer.byteLength === 160 > 128`), `turn_embeddings` preserves exact `Float32Array` values + `text_hash`, `getTurns()` leaves `turnVector === undefined`, `ON CONFLICT REPLACE` on duplicate turn keys leaves zero FTS5 ghost hits, per-step token fields (`inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `contextTokens`, `thinkingTokens`, `outputTokens`, `tokenSource`) round-trip positive integers, explicit `0`, `"exact"`/`"estimated"`, and `undefined` accurately (and invalid `token_source` values are rejected by the `CHECK` constraint), and saving thrashing `ERROR` steps under Schema V2 asserts `expect(report.thrashingTools[0].sampleError).toBe("Patch target mismatch at line 42")` (verifying the `LEFT JOIN step_payloads sp ON sp.step_id = st.id` join key and `sample_error` hydration end-to-end).
  - **Adversarial & boundary `decodePayload` tests**:
    - Assert `decodePayload(Buffer.alloc(0))` throws `PayloadCodecError` (empty-buffer framing rejection).
    - Encode a 1 MiB repetitive payload (`encodePayload("A".repeat(1024 * 1024))`) and assert `decodePayload(encoded, { maxDecompressedBytes: 1024 })` throws an error satisfying both `instanceof RangeError` and `(err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"` without allocating the full uncompressed payload.
    - Assert exact-limit boundary behavior: `decodePayload` succeeds when uncompressed `byteLength === maxDecompressedBytes` (e.g., 4-byte `0x00` raw payload with `{ maxDecompressedBytes: 4 }` and 1024-byte `0x01` zstd payload with `{ maxDecompressedBytes: 1024 }`) and throws `RangeError` at `maxDecompressedBytes + 1` (5-byte raw / 1025-byte compressed), plus `maxDecompressedBytes: 0` / `-1` / `1.5` throwing `RangeError`.
    - Exercise a non-`Buffer` `Uint8Array` subarray with `byteOffset > 0` (matching `node:sqlite` `DatabaseSync` BLOB returns) in `decodePayload` round-trip and oversized-raw assertions.
    - **`mapRowToStepData` corrupted-payload error-chaining test**: On a temp file DB (`try/finally` close + cleanup), seed a session and step via `SqliteHistoryStore`, corrupt `step_payloads.tool_result_z = X'ff0102'` via a second `DatabaseSync(dbPath)` handle (avoiding `(store as any).db`), invoke both `store.getSteps(sessionId)` and `store.getStepsForTurns(sessionId, [1])`, and assert each throws an `Error` whose `message` contains `session_id`, `turn_index`, `step_order`, and `tool_result_z` AND whose `cause` is an instance of `PayloadCodecError`.
  - **`idx_sessions_id_lower` migration presence, `includePayloads: false`, sparse `step_payloads`, multi-batch keyset migration, and `postCommit` `VACUUM` fault-injection tests**:
    - Assert `sqlite_master` contains `type = 'index' AND name = 'idx_sessions_id_lower'` after running the V1->V2 migration.
    - Seed a step with non-empty `content`, `thinking`, `toolArgs`, `toolResult`, and `errorMessage`; assert `getSteps(id, { includePayloads: false })` and `getStepsForTurns(id, [1], { includePayloads: false })` leave `content`/`thinking`/`toolArgs`/`toolResult` as `undefined` while preserving `errorMessage`, `toolName`, `filePath`, and `status`, and assert default `getSteps(id)` hydrates all 5 fields.
    - Seed a step with all-`NULL`/empty payload columns and assert zero corresponding row exists in `step_payloads` after migration and after `saveSession`, while `getSteps` still returns the step intact.
    - **Sparse `turn_embeddings` public-seam test**: On a temp file DB (`try/finally` store/handle close + temp-dir cleanup, inspecting `turn_embeddings` via a second `DatabaseSync(dbPath)` handle without `(store as any).db`), persist three turns via `saveSession` — one with `turnVector: undefined`, one with `turnVector: []`, and one with `turnVector: new Float32Array(384)` — and assert all three `transcript_turns` rows exist while `SELECT COUNT(*) FROM turn_embeddings` equals `1` (matching only the `Float32Array(384)` turn).
    - Seed `2,500` V1 `transcript_steps` rows with a deleted middle range (`DELETE FROM transcript_steps WHERE id BETWEEN 950 AND 1050`), execute `runMigrations(db)` with zero test-only options, and assert exact surviving row count (`2,399`), exact ordered `step_order`/payload fidelity across batch boundaries, and zero duplicates or skips.
    - **Non-contiguous `transcript_turns` rowid-gap fixture**: Insert 3 V1 `transcript_turns` rows with distinct `turn_vector` blobs, delete the middle turn row (`DELETE FROM transcript_turns WHERE id = 2`) so surviving `transcript_turns.id` values are `[1, 3]`, execute `runMigrations(db)`, and assert: (a) zero `PRAGMA foreign_key_check` violations, (b) `rows.length === 2` on the joined `transcript_turns` / `turn_embeddings` query, (c) `rows.map((r) => r.id)` equals `[1, 3]` with `r.turn_id === r.id` for every row, (d) exact byte-level equality of each `vector` against that turn's distinct pre-migration `turn_vector`, and (e) `text_hash` equals the expected SHA-256 hex digest of `${user_prompt}\0${assistant_response ?? ""}` (via `computeTurnTextHash`).
    - Intercept `db.exec` via `vi.spyOn(db, "exec")` to throw a synthetic `SQLITE_FULL` error (`Object.assign(new Error("database or disk is full"), { errcode: 13 })`) when the SQL contains `"VACUUM"`, spy on `console.error` and `process.stdout.write`, run `runMigrations(db)`, and assert `runMigrations(db)` completes without throwing, `PRAGMA user_version === 1`, `console.error` received `{ operation: "migration.postCommit.vacuum", version: 1, error: ... }`, and zero `stdout` writes occurred.
  - **`EXPLAIN QUERY PLAN` index verification**: On a standalone `DatabaseSync(":memory:")` handle initialized via `initDatabaseSchema(db)` (with `try { ... } finally { db.close(); }` teardown) and seeded with representative `sessions` + `transcript_steps` rows, verify directly against exported `buildListSessionsSql({ sortBy: "created" })` and `buildToolUsageStatsSql(...)` that `listSessions({ sortBy: "created" })` emits `SCAN s USING INDEX idx_sessions_created` (no `TEMP B-TREE FOR ORDER BY`) and `buildToolUsageStatsSql(...)` emits `SEARCH st USING INDEX idx_steps_exec_stats` both before and after `ANALYZE;`.

## Acceptance Criteria
- [x] `package.json` declares `"engines": { "node": ">=22.15.0" }` and `"@types/node": "^22.15.0"` (with `pnpm-lock.yaml` synchronized).
- [ ] Fresh DBs initialize directly to `PRAGMA user_version = 1` with zero legacy tables or unused indexes, preserving `depth`, `total_tokens`, `last_step_index`, `last_tool_executed`, `error_count`, and `CHECK`-constrained `lifecycle_status`/`has_turn_completion` defaults on `sessions`.
- [ ] V1 databases (including partial V1 schemas, rows with `NULL` `depth`/`total_tokens`, V1 stub rows with `NULL` `lifecycle_status`/`has_turn_completion`, dangling `session_steps`/`session_chunks`, non-contiguous `transcript_turns` rowid gaps `[1, 3]` preserving exact `id`/`turn_id`, byte-level `vector`, and `computeTurnTextHash` `text_hash` across `rows.length === 2`, and `2,500`-row multi-batch `transcript_steps` tables with non-contiguous rowid gaps) migrate cleanly via $O(N)$ keyset cursor / `stmt.iterate()` (no `OFFSET` or `.all()`), explicitly preserving primary key `id` values across both `transcript_turns` and `transcript_steps` recreation, creating `idx_sessions_id_lower` (verified in `sqlite_master`), skipping all-`NULL`/empty `step_payloads` rows, logging structured `stderr` warnings with zero `stdout` writes if `postCommit` `VACUUM` fails (without crashing startup), with zero `PRAGMA foreign_key_check` or constraint errors, lossless text/vector round-trip, and valid FTS5 `'integrity-check'`.
- [ ] `step_payloads` orders `error_message TEXT` before the 4 BLOB columns, uses canonical framing (`0x00` raw `<= 128` UTF-8 bytes, `0x01` zstd `> 128` UTF-8 bytes, verified at the `128`/`129` ASCII and multi-byte UTF-8 boundary), compresses realistic >4 KB `tool_result` payloads by >=2x using built-in `node:zlib` zstd, enforces `DEFAULT_MAX_DECOMPRESSED_BYTES` (`maxOutputLength` on zstd / byte-length cap on raw) across all 4 step payload columns, rejects empty buffers and unknown prefix bytes with `PayloadCodecError`, passes exact-limit, `ERR_BUFFER_TOO_LARGE` bomb, invalid-option `RangeError`, and non-`Buffer` `Uint8Array` subarray tests, skips all-`NULL`/empty `step_payloads` rows on `saveSession`, and honors `GetStepsOptions.includePayloads === false` in `getSteps` and `getStepsForTurns` (leaving `content`/`thinking`/`toolArgs`/`toolResult` as `undefined` while preserving `errorMessage` and hot metadata).
- [ ] `mapRowToStepData` wraps `decodePayload` failures across all 4 compressed payload columns (`content_z`, `thinking_z`, `tool_args_z`, `tool_result_z`) with `(session_id, turn_index, step_order, column)` entity context and `{ cause: err }` (verified via corrupted-row tests on both `getSteps` and `getStepsForTurns` asserting `cause instanceof PayloadCodecError`).
- [ ] `StepData` per-step token fields (`inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `contextTokens`, `thinkingTokens`, `outputTokens`, `tokenSource`) round-trip positive integers, explicit `0`, `"exact"`/`"estimated"`, and `undefined` through `saveSession` -> `getSteps` / `getStepsForTurns` (with invalid `token_source` values rejected by the SQLite `CHECK` constraint).
- [ ] `getTurns()` leaves `turnVector === undefined` without joining `turn_embeddings`, `saveSession` inserts into `turn_embeddings` sparsely only when `turn.turnVector != null && turn.turnVector.length > 0` (with `normalizeTurnVector` throwing `RangeError` on empty vectors instead of synthesizing all-zero blobs, verified via temp-file public-seam test asserting `undefined` and `[]` create 0 `turn_embeddings` rows while `new Float32Array(384)` creates 1 row), and `getToolUsageStats` joins `step_payloads` for `sample_error` (verified by asserting exact non-empty `thrashingTools[0].sampleError` string equality).
- [ ] `EXPLAIN QUERY PLAN` against exported `buildListSessionsSql({ sortBy: "created" })` and `buildToolUsageStatsSql(...)` (on an `initDatabaseSchema(db)`-initialized `:memory:` handle with `try/finally` close) verifies `SCAN s USING INDEX idx_sessions_created` (no `TEMP B-TREE FOR ORDER BY`) and `SEARCH st USING INDEX idx_steps_exec_stats` both before and after `ANALYZE;` (`idx_steps_exec_err` `buildThrashStatsSql` EQP is verified in Ticket `04.1`).
- [ ] Execute automated verification command: `pnpm run check`.

## Verification Command
```bash
pnpm run check
```
