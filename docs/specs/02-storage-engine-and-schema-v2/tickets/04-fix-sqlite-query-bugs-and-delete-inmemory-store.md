# 04 — Fix all SQLite query/filter/CTE bugs and delete InMemoryHistoryStore

## Epic
PRD: Storage Engine Overhaul and Schema V2

## Status
planned

## Blocked by
- `03` — Add lazy packed vector index, metadata hydration seam, and BEGIN IMMEDIATE writes

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Resolve every empirically verified SQLite query, prefix-resolution, filter, CTE, and time-range bug, migrate all remaining tests from `InMemoryHistoryStore` to `new SqliteHistoryStore(":memory:")`, and delete `InMemoryHistoryStore`, dual-connection `getDb`/`setDb`, legacy shims, and dead helpers.

- [ ] 1. **Extract `src/storage/filters.ts` and fix filter/time-range/prefix/CTE/stats bugs**:
  - **Files:** **[NEW]** [src/storage/filters.ts](file:///d:/Projects/chronicle-mcp/src/storage/filters.ts), **[MODIFY]** [src/storage/SqliteHistoryStore.ts](file:///d:/Projects/chronicle-mcp/src/storage/SqliteHistoryStore.ts)
  - **Negative turn indexing (`getTurns`, `getSteps`)**: Add `AND is_undone = 0` to `SELECT MAX(turn_index)` when `!options.includeUndone`.
  - **`lastTurns` ordering**: Preserve `options.order` (`reverse_chronological` vs `chronological`), `startTurn`, `endTurn`, and `limit` when `lastTurns > 0` instead of overwriting the outer SQL query.
  - **Unified case-insensitive prefix resolution**: Implement one `resolveSessionId(sessionId)` helper (handling whitespace trim, case-insensitive lookup, and `>= 6` char prefix matching ordered by `last_active_at DESC`) and use it consistently in `getSession`, `getTurns`, `getSteps`, `getStepsForTurns`, `getSubtreeSessionIds`, `getSessionRelationship`, and `getArtifactDescriptors` (fixing the bug where `getArtifactDescriptors` passed the raw unresolved prefix into `WHERE id IN (?)`).
  - **`getToolUsageStats` accuracy**: Replace `AVG(COALESCE(st.tool_duration_ms, 0))` with `COALESCE(AVG(st.tool_duration_ms), 0)` so `NULL` durations are not averaged as `0ms`; add `AND st.tool_name IS NOT NULL` to `thrashSql`; compute true max **consecutive** `ERROR` runs per `(session_id, turn_index, server_name, tool_name)` using SQLite window functions (gaps-and-islands over `step_order`) rather than total errors in the turn.
  - **`saveSession` active counters & empty update**: Compute `total_turns` and `total_steps` strictly over `!isUndone` rows; delete prior turns/steps whenever `turns !== undefined` / `steps !== undefined` (including empty `[]`); guard `updateChildLinkStmt` with `AND parent_id IS NULL` so unrelated sessions cannot hijack existing parent links.
  - **Recursive CTE cycle guard & materialized PK-join**: Add visited path guard (`INSTR(path, ',' || s.id || ',') = 0`) to `ancestors_cte`, `children_cte`, and `cascadeDescendantsStmt`; materialize `children_cte` (`AS MATERIALIZED`) so SQLite probes `sessions` PK instead of full-scanning `sessions`; deduplicate `childRows` by `id`.
  - **Windows `projectPath` & SQL `LIKE` escaping**: Normalize `\` to `/` on both column (`REPLACE(LOWER(project_path), char(92), '/')`) and input parameter, and escape `\`, `%`, `_` with `ESCAPE '\'` across `projectPath`, `role`, and `filePath` filters.
  - **`searchTurnsFTS` direct table snippets**: Select `SUBSTR(t.user_prompt, 1, 500)` and `SUBSTR(t.assistant_response, 1, 200)` from `transcript_turns t` instead of `transcript_turns_fts f`, and use column-weighted `bm25(transcript_turns_fts, 2.0, 1.0)`.
  - **`parseTimeRange` ISO-8601 fix**: Support unambiguous `..` range delimiter and colon-separated ISO-8601 timestamps (`2026-06-20T00:00:00Z:2026-06-22T23:59:59Z`), expand date-only end bounds (`YYYY-MM-DD`) to end-of-day `23:59:59.999Z`, and throw a validation error on malformed non-empty range strings instead of returning `null`.

- [ ] 2. **Delete `InMemoryHistoryStore`, `getDb`/`setDb`, legacy shims, and dead storage helpers**:
  - **Files:** **[MODIFY]** [src/db.ts](file:///d:/Projects/chronicle-mcp/src/db.ts), **[MODIFY]** [src/storage/SqliteHistoryStore.ts](file:///d:/Projects/chronicle-mcp/src/storage/SqliteHistoryStore.ts), **[MODIFY]** [src/index.ts](file:///d:/Projects/chronicle-mcp/src/index.ts), **[MODIFY]** [src/search.ts](file:///d:/Projects/chronicle-mcp/src/search.ts)
  - Delete `InMemoryHistoryStore` (915 lines), `getDb`, `setDb`, `legacySaveShim`, `legacyQueryShim`, `legacySearchShim`, `HistoryStore.save`/`query`/`search`/`getArtifacts` (zero production callers), `matchToolCall`, `matchStepCategory`, and `isConversationStep`.
  - Update the two remaining `getDb()` references in `src/index.ts` (legacy `handleGetSessionDetails`, until Epic 04 removes legacy tools) to use `getStore()` methods instead of opening a second `DatabaseSync` connection.

- [ ] 3. **Migrate all test suites to `SqliteHistoryStore(":memory:")` and add regression tests for every fixed bug**:
  - **Files:** **[MODIFY]** [src/__tests__/HistoryStore.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/HistoryStore.test.ts), **[MODIFY]** [src/__tests__/Benchmarking.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/Benchmarking.test.ts), **[MODIFY]** [src/__tests__/SearchEngine.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SearchEngine.test.ts), **[MODIFY]** [src/__tests__/SearchStepsToolResults.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SearchStepsToolResults.test.ts), **[MODIFY]** [src/__tests__/SessionParser.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SessionParser.test.ts)
  - Replace all `new InMemoryHistoryStore()` usages with `new SqliteHistoryStore(":memory:")` (calling `store.close()` in `afterEach`).
  - Add dedicated regression tests in `HistoryStore.test.ts` covering all 9 bug fixes listed in Deliverable 1 (undone `turnIndex: -1`, `lastTurns` + `reverse_chronological`, prefix lookup in `getStepsForTurns` & `getArtifactDescriptors`, `NULL` duration averaging, interleaved vs consecutive `thrashingTools`, empty `turns: []` clear, 2-node parent cycle deduplication, Windows `\` `projectPath` + `_` literal matching, ISO-8601 `parseTimeRange` + invalid range rejection).

## Acceptance Criteria
- [ ] Zero references to `InMemoryHistoryStore`, `getDb`, `setDb`, `legacySaveShim`, `legacyQueryShim`, `legacySearchShim`, `matchToolCall`, `matchStepCategory`, or `isConversationStep` remain anywhere in `src/`.
- [ ] Every single bug fix in Deliverable 1 has a named passing regression test in `HistoryStore.test.ts`.
- [ ] `EXPLAIN QUERY PLAN` for `getSessionRelationship` children CTE probes `sessions` PK via materialized CTE (zero full `SCAN s`).
- [ ] Execute automated verification command: `pnpm run check && pnpm run build`.

## Verification Command
```bash
pnpm run check && pnpm run build
```
