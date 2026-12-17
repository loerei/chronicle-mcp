# 02 — Isolate vendor adapters and fix Antigravity and Cursor parser bugs

## Epic
PRD: Ingestion Pipeline, Vendor Adapter Isolation, and Embedding Hardening

## Status
planned

## Blocked by
- `01` — Remove `js-tiktoken`, add fallback token estimator and cross-platform parsing utilities

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Split the monolithic parser into self-contained vendor adapter modules behind an extended host-adapter capability seam, fix all verified Antigravity and Cursor parsing/persistence bugs, and populate per-step token counts at ingest time for Epic 02's Schema V2 columns.

- [ ] 1. **Extend host adapter capability seam and model domain entities as discriminated unions**:
  - **Target Area / Seam:** Domain types and adapter registry boundary (TBD post-`!REC`)
  - Extend the host adapter interface with optional vendor capabilities (inbox lookup, message delivery verification, artifact path resolution, session URI/link formatting) so no downstream storage, search, or MCP module imports concrete vendor adapters.
  - Refactor `StepData` into a discriminated union keyed on `category` (`user | agent | execution | system`) and `SessionLifecycle` into a valid discriminated union eliminating contradictory status/boolean combinations.
  - Include persisted per-step token telemetry fields (`inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `contextTokens`, `thinkingTokens`, `outputTokens`, `tokenSource`) populated once during ingestion (exact server-side usage for Antigravity; byte-length fallback estimation for Cursor or missing telemetry) so query-time benchmarking avoids re-tokenizing megabytes of text.

- [ ] 2. **Isolate Antigravity adapter/parser and fix rewind, subagent, freshness, and streaming bugs**:
  - **Target Area / Seam:** Antigravity adapter subsystem (TBD post-`!REC`)
  - Move Antigravity's JSONL parser alongside the Antigravity adapter and eliminate all external direct imports of Antigravity internals.
  - Fix rewind/rollback ordering: process JSONL events in arrival/branch order (do NOT globally pre-sort by `step_index` before rollback detection); on rollback, mark popped steps and pending calls undone, revert `activeTurn` to the surviving stack top, and compute active turn `assistantResponse`, `thinking`, `outputTokens`, `thinkingTokens`, `toolCount`, and `errorCount` strictly from `!isUndone` steps.
  - Restrict subagent hierarchy link extraction strictly to actual subagent-spawning tool calls (ignoring incidental `"conversationId"` text in arbitrary tool outputs).
  - Include brain directory artifact freshness (`mtimeMs`) alongside transcript `(mtime, size)` in stat-cache invalidation, fix the dead `createdAt === 0` fallback using `stat.mtimeMs`, and stream/bound oversized JSONL files to prevent V8 string-length OOM.
  - **Exact server-side Antigravity token telemetry:** Add a clean-room, zero-dependency TypeScript Protobuf wire decoder and read-only (`mode=ro`, non-locking) reader for `~/.gemini/antigravity/conversations/<id>.db` (and companion `~/.gemini/antigravity-cli/conversations/<id>.db` when present) decoding `steps.metadata` and `gen_metadata.data` usage fields (`input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `thinking_tokens`, `response_output_tokens` / `raw_combined_output`, `message_id` for fork dedup). Apply anti-double-counting (`output = response_output ?? max(0, combined_output - thinking)`, `context = input + cache_read + cache_write`) and mark `tokenSource: "exact"`. If the `.db` is missing, locked, or wire fields fail to parse, fall back cleanly to Ticket 01's byte estimator with `tokenSource: "estimated"` without failing sync.
  - Guard `getInbox` path joins against traversal and log non-`ENOENT` directory read failures instead of silently swallowing them (preventing false `DELIVERED` results).

- [ ] 3. **Isolate Cursor adapter/parser and fix multi-bubble, SQLite crash, N+1, and caching bugs**:
  - **Target Area / Seam:** Cursor adapter subsystem (TBD post-`!REC`)
  - Move Cursor Composer parsing alongside the Cursor adapter.
  - Fix multi-bubble turns: loop across all consecutive AI bubbles following a user bubble so intermediate tool calls, thinking, and final answers are never dropped.
  - Normalize `toolResult` / `toolArgs` payloads to strings (preventing SQLite parameter binding crashes on object payloads), map non-error statuses accurately (not treating `"pending"`/`"running"`/`"success"` as `"ERROR"`), populate `filesTouched`, and validate all timestamps with `Number.isFinite` before persisting.
  - Batch `cursorDiskKV` bubble queries instead of executing 1 SQL `SELECT` per bubble, set `PRAGMA busy_timeout` on read-only Cursor DB connections, stat-cache `state.vscdb` by `(mtimeMs, size)` so unchanged Cursor DBs are skipped during incremental sync, and guard `wsId` path joins against traversal.

- [ ] 4. **Add comprehensive regression tests for Antigravity and Cursor adapters**:
  - **Target Area / Seam:** Adapter & parser unit test suite (TBD post-`!REC`)
  - Cover rewound Antigravity branches (verifying superseded steps never leak into active turn responses or metrics), exact server-side Antigravity usage protobuf decoding (including anti-double-counting `raw_combined_output` vs `thinking_tokens` + `response_output_tokens`, `context = input + cache_read + cache_write`, and malformed/missing DB fallback to `tokenSource: "estimated"`), non-spawning tool output containing `"conversationId"`, invalid/NaN timestamps, Cursor multi-bubble agent turns with object `toolResult`, Cursor batched bubble reads & stat-cache skips, and per-step token telemetry persistence into `SqliteHistoryStore(":memory:")`.

## Acceptance Criteria
- [ ] Deleting either the Antigravity or Cursor adapter folder requires editing only the adapter registry (zero leaks into storage, search, or MCP handlers).
- [ ] Rewound Antigravity branches mark superseded steps and pending calls `isUndone: true` and exclude them from active turn responses and metrics.
- [ ] Cursor multi-bubble turns capture all tool calls and final AI responses, handle object `toolResult` and invalid timestamps without SQLite persistence errors, and skip unchanged `state.vscdb` via stat-cache.
- [ ] Precomputed per-step token counts are persisted cleanly to Epic 02's Schema V2 columns during ingestion.
- [ ] Execute automated verification command: `pnpm run check` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check
```
