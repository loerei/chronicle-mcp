# PRD: Pure-Retriever MCP Tool Architecture v3

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `92c0838b92c747146073c031c89ede0a8f51058a`
- **Upstream Prerequisite:** `04-mcp-server-decomposition-and-security`

## Problem Statement

Auditing the live `chronicle-mcp` v2 MCP surface (`src/index.ts`, `src/guide.ts`, `src/presentation.ts`, `src/output.ts`, `src/search/*.ts`, `src/storage/SqliteHistoryStore.ts`, `src/adapters/types.ts`) reveals four structural deficiencies:

1. **Opinionated hidden truncation and magic limits across every layer:**
   - SQL hard-cuts `user_prompt` at 500 chars and `assistant_response` at 200 chars in `searchTurnsFTS` / `searchTurnsVector`, and cuts `MAX(sp.error_message)` (lexicographic max, not latest) at 500 chars in `buildThrashStatsSql`, losing data before callers can ask for full text.
   - Formatters hardcode `200`-char dialogue previews, `100`-char compact error messages, `cleanTitle` lengths (`40`, `60`, `70`), a silent `100`-turn transcript cap, and `150`/`8000`-char chart label/text cuts with no caller override.
   - Schema ceilings (`limit` max `100`, `maxSnippetChars` max `500`, `lastTurns` max `500`, `maxResultChars` max `100000`, `MAX_ARTIFACT_BYTES = 512 KB`) block callers from requesting unlimited output, slicing lines inside large artifacts, or paging through steps inside a large turn.
2. **Coarse output control and token blowup on heavy reads:**
   - `query_transcript` applies `maxResultChars` per `toolArgs` and per `toolResult` independently with no `maxTotalChars` response budget, no in-turn step pagination (`startStep`/`endStep`), no `user`-only/`assistant`-only dialogue split, no `args`/`result`/`error` execution split, and no scoped `grep`/`matchText`.
   - `get_session_artifacts` dumps full `.md` bodies (up to 512 KB per file across a subtree) with no metadata-only overview, `headingsOnly`, or `startLine`/`endLine` slicing, and ignores live disk files once DB descriptors are non-empty.
   - `get_tool_usage_stats` bounds scanned sessions (`limit`), not returned tool/thrash rows, and drops `sessionId`/`turnIndex`/`consecutiveFailures`/`sampleError` in markdown mode.
   - `list_sessions` and `search_history` apply `maxSnippetChars` only in markdown mode while leaving JSON fields unbounded.
3. **Silent assumptions, contract drift, and schema bloat:**
   - Baseline `tools/list` measures `16,090 B` (`autoSync=false`) due to redundant descriptions, duplicate aliases (`dialogueDetailLevel`, `executionsDetailLevel`, `thinkingDetailLevel`, `systemDetailLevel`, `fields` string union, undocumented `order`, `linechartOutput`, flat `toolName`/`serverName`/`status`/`type`), and a `chronicle_guide` tool repeating schema docs already drifted from code (hardcoded `"2.0.0"` vs `package.json` `"1.0.0"`, omits 4 `output`-capable tools, references unexposed `order`).
   - Defaults conflict across peers: `format` (`"markdown"` vs `"compact"` vs `"json"`), `scope` (`"workspace"` via `getActiveProjectPath()` recency guess vs `"all"`), JSON casing (`snake_case` in `list_sessions` vs `camelCase` in `search_history`), and `sync_history` (`force: true` default, hidden when `autoSync=true`, discards `SyncResult` counts).
   - Silent failure/fallback paths mask real issues: `resolveSessionId` picks `LIMIT 1` on prefix collision, `hybrid` embedding fallback logs only to `stderr`, `query_transcript` returns non-error `"0 indexed turns"` for unknown sessions, `get_session_benchmarks` skips missing IDs and hides chart write errors inside markdown blockquotes, `send_message` fakes `isDelivered: true` when adapters lack inbox support, and `handleListSessions` JSON `full` drops `errorCount`/`totalTokens`/`lifecycle`.
   - Duplicate/phantom types persist across `src/adapters/types.ts`, `src/storage/types.ts`, `src/search/transcript.ts`, and `src/search/hybrid.ts` (`SearchHistoryFilter`, `ToolFilterOptions` missing `"PENDING"`, `TranscriptQueryOptions`, `SearchHistoryOptions`, dead `startStep`/`endStep`/`categories`/`sources`/`sort`), `SEARCH_FIELD_WHITELIST` contains un-selected fields (`filesTouched`, `artifacts`, `firstPrompt`), and `SESSION_FIELD_WHITELIST` contains dead `rawLogPath`.
4. **Under-exposed zero-migration data and entrypoint accretion:**
   - Stored columns and indexes (`sessions.lifecycle_status`, `sessions.files_touched`, `idx_sessions_root`, `idx_steps_subagent`, `transcript_steps.exit_code`, `tool_duration_ms`, `token_source`, `cache_write_tokens`, `thinking_tokens`, `is_undone`, plain-text `step_payloads.error_message`, `getTurns` `order`, `checkMessageDeliveryForSession(messageId, senderId)`) lack clean tool exposure.
   - `src/index.ts` remains a monolith holding all Zod schemas, tool registration, handlers, duplicate try/catch blocks, and legacy `handleCallToolRequest`.

## Solution

Refactor `chronicle-mcp` into a **pure-retriever 8-tool MCP surface** (one cohesive tool per data grain) paired with `ServerOptions.instructions` and 4 MCP resources, governed by three rules:
1. **Simple defaults:** Omitting optional parameters returns compact, immediately usable output.
2. **Minimal orthogonal depth:** Four shared retrieval axes (`Select`, `Slice`, `Include / Project`, `Budget`) replace ad-hoc caps and overlapping verbosity knobs across all read tools.
3. **Pure retriever contract:** Return exactly what the caller requested; never silently guess scope, truncate winning rows, fall back modes, fabricate values, or drop missing IDs. Keep security boundaries (`SAFE_SESSION_ID_RE`, symlink rejection, `realpathSync` containment, `.md`-only allowlist, HTML escaping) strictly non-overridable and separate from caller budget flags.

### Target Protocol Surface

- **8 Tools** (constant regardless of `autoSync`):
  1. `list_sessions` (`sessions` grain + `view: "projects"`, `sessionIds`, `rootId`, `lifecycleStatus`, `filePath`, `includeHealth`)
  2. `search_history` (ranked turn search + two-phase full fetch, `expandTop`/`expandDetail`, `adapter`/`sessionId`/`rootId`/`onlyRoot`, `onlyUserPrompts` keyword-only, explicit fallback warning)
  3. `query_steps` (new focused row-only grain over `transcript_steps` + plain-text `step_payloads.error_message`, `groupBy`, `exitCode`/`nonZeroExitOnly`, `minDurationMs`, `subagentSessionId`, `includePayloads=false` default)
  4. `inspect_session` (replaces `get_session_relationship` + `get_session_artifacts` + delivery check; `view: "overview" | "relationship" | "artifacts" | "delivery"`, default `"overview"` lists artifact names/sizes/line counts without bodies; `"artifacts"` supports `headingsOnly`, `startLine`/`endLine`, `matchText`, live disk merge)
  5. `query_transcript` (single-session/subtree narrative; unified `dialogue`/`executions`/`thinking`/`system` controls replacing 4 `*DetailLevel` aliases and `include`; `startStep`/`endStep`, `matchText`, `omitEmptyTurns`, `order`, inline `format: "json"`, telemetry, `[UNDONE]`, `exitCode`, `tokenSource`, `DELIVERY_UNVERIFIED`)
  6. `get_tool_usage_stats` (per-tool aggregates + `## Thrashing Loops` markdown table; `sessionIds`, `includeSubtree`, `adapter`, `serverName`, `toolName`, `minCalls`, `thrashThreshold`, `onlyThrashing`, `topN`, `sortBy`, `maxDurationMs`, `pendingCount`, `distinctSessions`)
  7. `get_session_benchmarks` (multi-session/group comparison; `includeSubtree`, `includeToolBreakdown` + `topTools`, `fields`, `format: "json"`, `tokenSource`, `cacheWriteTokens`, `thinkingTokens`, `undoneStepCount`, `checkpointStepIndices`, `missingSessionIds`, `MIXED_TOKEN_SOURCES`, strict `chartOutput`, `includeChartPayloads` default `false`)
  8. `sync_history` (always registered, `force: false` default, sole tool declaring `outputSchema`/`structuredContent`, returns `SyncResult` + `embeddingCoverage` + `activeProjectPath` + `authorizedExportRoots`)
- **`ServerOptions.instructions` (~400 B):** Core policy and 1-line tool routing card sent in `InitializeResult`.
- **4 MCP Resources (0 B in `tools/list`):** `chronicle://guide/{topic}` (with opt-in `--guide-tool` / `CHRONICLE_ENABLE_GUIDE_TOOL` fallback for tool-only hosts), `chronicle://status`, `chronicle://sessions/{sessionId}/artifacts/{filename}`, and `chronicle://sessions/{sessionId}/inbox`.

## User Stories

1. As a coding agent recalling past work, I want simple default calls that stay compact without losing the ability to request exact verbatim text (`maxFieldChars: 0`), arbitrary ranges (turns, steps, artifact lines), or scoped `matchText` lines.
2. As a coding agent debugging failures or swarms, I want cross-session step search (`query_steps`), single-call session orientation (`inspect_session`), accurate thrashing loops in markdown, and honest `DELIVERY_UNVERIFIED` / `AMBIGUOUS_SESSION_ID` / `missingSessionIds` signals.
3. As an operator managing index health and budgets, I want `sync_history` always reachable with incremental `force: false` defaults, explicit `output` containment errors naming authorized root categories, and a bounded `tools/list` footprint free of duplicated prose and dead aliases.

## Implementation Decisions

### 1. Shared Orthogonal Retrieval Axes (`src/tools/contracts.ts`)

| Axis | Shared Primitive(s) | Contract |
| :--- | :--- | :--- |
| **Select** | Flat filter predicates, `scope: "all" \| "workspace"` (default `"all"`), `timeRange: { start?, end? }`, optional `groupBy` on `query_steps` | Strict enums; cross-field mutual exclusions enforced via Zod `.superRefine` instead of nested `discriminatedUnion` / `anyOf` objects. |
| **Slice** | `offset` (`int >= 0`), `limit` (`int >= 1`, no artificial `100` wall blocking traversal), turn/step/line ranges (`start`/`end`), `matchText` | Scoped in-memory case-insensitive literal substring matching only (no untrusted `RegExp` compilation) within already-selected session turns or artifact files; explicit `hasMore`/`totalCount`/continuation cursor. |
| **Include / Project** | `fields` (`enum[]`, `camelCase`), per-tool `detailLevel` (`"compact" \| "full"` preset on `list_sessions`, `search_history`, `inspect_session`; `"compact" \| "full"` or `TranscriptGranularDetailSchema` `{ dialogue?, executions?, thinking?, system? }` on `query_transcript`), `headingsOnly: boolean` | Independent orthogonal toggles; `"compact"` is strictly a preset mapping to documented `maxFieldChars` / field-selection defaults (never an unoverridable magic cut); top-level `"summary"` preset is removed (`"summary"` exists only inside granular `executions`); no implicit `executions -> thinking` coupling. |
| **Budget** | `maxFieldChars` (`int >= 0 \| null`, `0`/`null` = unlimited; safe default per tool), `maxTotalChars` (`int >= 0 \| null`, `0`/`null` = unlimited), `output` | Identical semantics in markdown and JSON; any default/caller truncation appends exact omitted counts and continuation/override hint. `output` writes raw full payload to disk bypassing inline limits. |

### 2. Core Contract Snippets

```ts
// All top-level and nested input schemas use z.strictObject(...) (no unknown keys, no silent clamping).
// Canonical SAFE_SESSION_ID_RE, ToolErrorCode, and ToolWarningCode live in src/adapters/types.ts and are re-exported/checked by src/tools/contracts.ts.
export const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export const TimeRangeSchema = z
  .strictObject({
    start: IsoDateOrDateTimeSchema.optional(), // YYYY-MM-DD (00:00:00.000Z) or ISO datetime with Z/offset
    end: IsoDateOrDateTimeSchema.optional(),   // YYYY-MM-DD (23:59:59.999Z) or ISO datetime with Z/offset
  })
  .refine((r) => r.start !== undefined || r.end !== undefined, "Provide start, end, or both.");

export const NonNegativeBudgetSchema = z.number().int().min(0).nullable();
// 0 or null = unlimited. Omitted = tool's documented safe default (e.g., maxFieldChars: 200).

export const SimpleDetailLevelSchema = z.enum(["compact", "full"]).default("compact");

export const TranscriptGranularDetailSchema = z
  .strictObject({
    dialogue: z.enum(["off", "user", "assistant", "both"]).optional(),
    executions: z.enum(["off", "summary", "args", "result", "error", "both"]).optional(),
    thinking: z.boolean().optional(),
    system: z.boolean().optional(),
  })
  .refine(
    (v) =>
      !(
        v.dialogue === "off" &&
        v.executions === "off" &&
        v.thinking === false &&
        v.system === false
      ),
    "At least one transcript component must be enabled.",
  );

export const TranscriptDetailLevelSchema = z.union([
  z.enum(["compact", "full"]),
  TranscriptGranularDetailSchema,
]);

export const ErrorCodeSchema = z.enum([
  "INVALID_ARGUMENT",
  "INVALID_TIME_RANGE",
  "SESSION_NOT_FOUND",
  "INVALID_SESSION_PREFIX",
  "AMBIGUOUS_SESSION_ID",
  "NO_ACTIVE_PROJECT",
  "INVALID_OUTPUT_PATH",
  "PATH_BLOCKED",
  "IO_ERROR",
  "EMBEDDING_UNAVAILABLE",
  "SYNC_FAILED",
  "STORE_ERROR",
]) satisfies z.ZodType<ToolErrorCode, ToolErrorCode>;

export const WarningCodeSchema = z.enum([
  "EMBEDDING_FALLBACK_TO_KEYWORD",
  "TRANSCRIPT_BUDGET_TRUNCATED",
  "FIELD_TRUNCATED",
  "MISSING_SESSIONS_SKIPPED",
  "MIXED_TOKEN_SOURCES",
  "ARTIFACT_SKIPPED",
  "SYNC_SKIPPED_COOLDOWN",
  "SYNC_CANCELLED",
  "SYNC_PARTIAL_FAILURE",
  "DELIVERY_UNVERIFIED",
]) satisfies z.ZodType<ToolWarningCode, ToolWarningCode>;

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const SYNC_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
```

### 3. Protocol & Module Boundaries

- **Acyclic dependency direction (`tools -> search/presentation/artifacts -> storage -> adapters`):** `src/adapters/types.ts` owns `SAFE_SESSION_ID_RE`, `ToolErrorCode`, and `ToolWarningCode` (re-exported and checked in compile-time lockstep via `satisfies z.ZodType<ToolErrorCode, ToolErrorCode>` and `satisfies z.ZodType<ToolWarningCode, ToolWarningCode>` by `src/tools/contracts.ts`, imported downward by `src/artifacts.ts`, `src/search/hybrid.ts`, and `src/search/transcript.ts`) and has zero imports from `src/storage/`, `src/search/`, or `src/tools/`. `src/storage/filters.ts` owns `TimeRangeBounds`, `validateCalendarDate`, `parseIsoDateBound`, and `resolveTimeRange(input?: string | TimeRangeBounds)` (re-exported via `src/db.ts`), and `src/storage/types.ts` exclusively owns `SearchHistoryFilter` and `ToolUsageStatsOptions` (re-exported via `src/db.ts`); `src/storage/` has zero imports from `src/search/` or `src/tools/`. `src/search/`, `src/artifacts.ts`, and `src/presentation.ts` have zero imports from `src/tools/` (for example, `queryTranscript` returns a discriminated `QueryTranscriptResult` with `errorCode: ToolErrorCode` and `src/tools/searchAndStepTools.ts` formats MCP envelopes via `formatErrorEnvelope`). `src/output.ts` owns `OutputErrorCode`, `ALLOWED_EXPORT_EXTENSIONS`, and `validateOutputFormatExtension` (imported/re-exported downward by `src/tools/contracts.ts`).
- **Config (`src/config.ts`):** Add `enableGuideTool: boolean` (`--guide-tool` / `CHRONICLE_ENABLE_GUIDE_TOOL`, default `false`).
- **Two-phase SQL search (`src/storage/SqliteHistoryStore.ts`):** Retain `SUBSTR` strictly during FTS/vector candidate ranking so memory stays bounded, then fetch full `user_prompt` / `assistant_response` for winning `limit` rows so callers control truncation solely via `maxFieldChars`.
- **Artifact reading (`src/artifacts.ts`):** Keep `SAFE_SESSION_ID_RE` (imported downward from `src/adapters/types.ts`, re-exported by `src/tools/contracts.ts`), `validateArtifactFilename` (rejecting empty, control chars, `:`, path separators, `.`/`..`, non-`.md`), `lstatSync` symlink rejection on session dir, every intermediate path segment, and target files, `realpathSync` containment inside brain/session dirs, and `.md`-only extension check as non-overridable security invariants. Export `DEFAULT_MAX_INLINE_ARTIFACT_BYTES = 512 * 1024` (with optional `maxInlineBytes?: number` override) and replace the hard `512 KB` rejection wall with metadata listing (`overview` counting raw `0x0a` bytes via stream for `>maxInlineBytes` files), `headingsOnly`, streaming/line-sliced reads (`fs.createReadStream` + `node:readline` with per-line cap, early exit on `endLine`/`maxTotalChars`, and `finally` stream teardown), case-insensitive literal `matchText`, `maxTotalChars`, and `output` export. For files exceeding `maxInlineBytes`, deterministically refuse unbounded inline `mode: "read"` dumps and `chronicle://sessions/{sessionId}/artifacts/{filename}` reads (explicit refusal, not silent bounded prefix) with actionable guidance to `startLine`/`endLine`, `headingsOnly`, `matchText`, `maxTotalChars`, or `output`.
- **Output writer (`src/output.ts`):** Own `OutputErrorCode`, `ALLOWED_EXPORT_EXTENSIONS`, and `validateOutputFormatExtension` canonically in `src/output.ts`. Enforce explicit directory intent (trailing `/` or `\` or existing dir; do not treat arbitrary nonexistent extensions as directories), reconcile `.htm` vs `ALLOWED_EXPORT_EXTENSIONS`, validate `format`/extension alignment (`.md`/`.txt` for markdown, `.json` for json, `.html`/`.htm` for html) on the resolved `finalTarget` before `mkdirSync`/`writeFileSync`, align `WriteConfinedResult.code` directly to `"INVALID_OUTPUT_PATH" | "PATH_BLOCKED" | "IO_ERROR"`, require/default `tool` audit tag, accept optional `adapters` on `WriteConfinedOptions` for per-server export root isolation, and list authorized root categories (never blocked DB directory contents) on `PATH_BLOCKED`.
- **Entrypoint decomposition & `ToolContext` DI (`src/tools/`):** Split `src/index.ts` into thin server/CLI bootstrap + `src/tools/contracts.ts`, `src/tools/register.ts`, `src/tools/sessionTools.ts`, `src/tools/searchAndStepTools.ts`, `src/tools/analyticsAndSyncTools.ts`, and `src/tools/resources.ts`. Define host-injected `ToolContext` (`config`, `store`, `adapters`, `embeddingClient`, with lazy default resolution) in `src/tools/register.ts`, pass it into all tool and resource handlers, and propagate injected `store` / `embeddingClient` / `adapters` downward into `src/artifacts.ts`, `src/output.ts`, and `src/search/*.ts` for true parallel-server isolation. Remove legacy `handleCallToolRequest` switch.
- **No SQLite migration required:** All zero-migration queries reuse existing schema v1 tables, columns, and indexes (`idx_sessions_root`, `idx_steps_subagent`, `idx_steps_exec_stats`, `idx_steps_exec_err`). To avoid scanning or decompressing the `step_payloads` BLOB table unnecessarily (measured `613.81 ms` / `+130.5 MB` on `toolFilter={status:'ERROR'}` and `971.45 ms` on unindexed `sp.error_message` across `1.95 GB` DB / `733,608` steps), `querySteps` constrains session filters in a `target_sessions` CTE and all `transcript_steps` predicates in a `filtered_steps` CTE (using allowlist-guarded `buildStepFilterClauses(..., alias = "st")`) before joining `step_payloads`, and `getStepsForTurns` applies `transcript_steps` predicates before joining `step_payloads`, decompressing BLOBs only for winning rows when `includePayloads: true` (or when `matchText` runs on a sliced turn).
- **Avoid wasted payload formatting & chart bloat:** Skip full `JSON.parse` + pretty `JSON.stringify` in `tryFormatPayload(data: unknown, maxChars: number, options?: FormatPayloadOptions)` when truncating large payloads (measured `12.7%` CPU / `~115 ms` on a `21,508`-step chat), and default `get_session_benchmarks` HTML charts to `includeChartPayloads: false` (metadata/previews only; measured `84.26 MB` HTML / `+230.1 MB` heap when embedding full step bodies).
- **Single-pass `outputSchema` rule:** Declare `outputSchema` / `structuredContent` strictly on `sync_history` (always small JSON, never markdown/file export) to avoid double-payload token inflation on read tools.

### 4. `write-for-ai` Description Rules

- Cut implementation trivia and marketing adjectives (`"zero-copy"`, `"Vector BLOB RRF"`, `"k=60"`, `"comprehensive"`, `"progressively disclose"`, `"token-saving"`).
- Answer only action, trigger vs peers, non-obvious input semantics, and failure/recovery steps.
- Omit prose repeating JSON Schema types/defaults except terse bounds where clients may strip numeric metadata.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable retrieval capabilities and security invariants default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Tool surface shifts from 9 tools to 8 tools: retire `get_session_relationship` and `get_session_artifacts` (replaced by `inspect_session` with `view: "overview" | "relationship" | "artifacts" | "delivery"`, defaulting to `"overview"`); add `query_steps` (row-only grain + `groupBy`); move `chronicle_guide` to `ServerOptions.instructions` + `chronicle://guide/{topic}` with opt-in `--guide-tool` / `CHRONICLE_ENABLE_GUIDE_TOOL`.
- **`INTENTIONALLY_CHANGED`**: Remove redundant/hidden aliases (`dialogueDetailLevel`, `executionsDetailLevel`, `thinkingDetailLevel`, `systemDetailLevel`, `include`, `fields` comma-string union, undocumented `order`, `linechart_output`/`linechartOutput` -> `chartOutput`, flat/nested `filter` & `toolFilter` duality, `handleCallToolRequest`).
- **`INTENTIONALLY_CHANGED`**: Unify `format: "markdown" | "json"` defaulting to `"markdown"` everywhere (retires `"compact"` format value on relationship and `"json"` default on `get_tool_usage_stats`); unify `camelCase` for all inputs and JSON output keys (including `projectFields` throwing `RangeError` on `snake_case`, unknown, or prototype keys); unify `scope: "all"` default everywhere; replace delimiter `timeRange` strings with strict ISO-8601 `{ start?, end? }` objects.
- **`INTENTIONALLY_CHANGED`**: `z.strictObject` rejects unknown keys, out-of-range numbers, and invalid cross-field combinations instead of silently clamping or stripping.
- **`INTENTIONALLY_CHANGED`**: `resolveSessionIdDetailed` returns `AMBIGUOUS_SESSION_ID` with up to 5 candidate summaries on colliding `>=6`-char prefixes or case-colliding IDs (and `store.getSession` returns `null` on ambiguity); unknown explicit `sessionId` returns `isError: true` (`SESSION_NOT_FOUND`); `get_session_benchmarks` reports `missingSessionIds` and returns `isError: true` on chart write failures; `hybrid` embedding fallback emits an explicit warning; `send_message`/delivery checks emit `DELIVERY_UNVERIFIED` instead of assuming `isDelivered: true`.
- **`INTENTIONALLY_CHANGED`**: `sync_history` is always registered (even when `autoSync=true`), defaults `force` to `false`, and declares `outputSchema` returning structured `SyncResult` + `embeddingCoverage` + `activeProjectPath` + `authorizedExportRoots`.
- **`INTENTIONALLY_CHANGED`**: Hard `512 KB` artifact reject and silent `SUBSTR`/`.slice()`/`100`-turn/ceiling caps are replaced by transparent safe defaults, `maxFieldChars`/`maxTotalChars` (`0`/`null` = unlimited), range slicing (`startTurn`/`endTurn`, `startStep`/`endStep`, `startLine`/`endLine`), `headingsOnly`, case-insensitive literal `matchText`, streaming reads for `>512 KB` artifacts (with explicit refusal on unbounded inline dumps and `chronicle://sessions/{sessionId}/artifacts/{filename}`), and `output` disk export.
- **`INTENTIONALLY_CHANGED`**: `get_tool_usage_stats` fixes `MAX(error_message)` to return the latest error without hard `500`-char SQL truncation and renders `## Thrashing Loops` in markdown; `search_history` picks `matchedAssistantSnippet` when query terms match assistant response; `list_sessions` JSON `full` restores `errorCount`, `totalTokens`, `lifecycle`, and adds `in_flight` markdown badge.
- **`INTENTIONALLY_CHANGED`**: `WriteConfinedResult.code` in `src/output.ts` aligns directly to `ErrorCodeSchema` (`"INVALID_OUTPUT_PATH" | "PATH_BLOCKED" | "IO_ERROR"`) and `writeConfinedOutput` confirmation text standardizes on `Exported to [<filename>](file:///<absPath>) (<bytes> bytes).`.

## Testing Decisions

- **Contract seam (`InMemoryTransport`):** Test all 8 tools, `ServerOptions.instructions`, `--guide-tool` toggle, 4 MCP resources (including adversarial `chronicle://sessions/{sessionId}/artifacts/{filename}` URI validation), `z.strictObject` Draft-7 schema output, `tools/list` byte budget (`Buffer.byteLength(JSON.stringify(tools), "utf-8") <= 16_500`, re-baselined from `<= 12_872` after stripping Zod v4 safe-int bounds and `$schema`: pre-strip `17,933 B`, post-strip `16,138 B`, vs `16,090 B` v2 baseline due to `sync_history.outputSchema`, `annotations`, and `query_steps`), `sync_history` `outputSchema`, `ToolContext` parallel-instance isolation (including read-tool execution and injected `embeddingClient`), and cross-field `.superRefine` rejections via `createChronicleServer(config, deps)`.
- **Storage seam (temp SQLite DB):** Verify prefix collision and case-collision ambiguity (`resolveSessionIdDetailed` `LIMIT 5` + `getSession`/`getTurns`/`getSteps`/`getStepsForTurns`/`getSubtreeSessionIds` returning `null`/empty), `resolveTimeRange` object-path validation, two-phase full-text search fetch (`>500` char prompts and `>200` char responses intact when `maxFieldChars: 0`) and `hasTurnSqlFilters` vector-vs-FTS parity, `query_steps` filters/`groupBy`/`subagentSessionId`/`serverName: "native"` (`NULL` + `'native'`)/`EXPLAIN QUERY PLAN` filter-before-join check, `list_sessions` `view: "projects"`/`rootId`/`lifecycleStatus`/`filePath` (`json_each` on `files_touched`)/`sortBy`, and `getToolUsageStats` latest-error determinism (multi-run, untruncated `>500` chars), `null` `maxDurationMs`, `>30` explicit `sessionIds` subtree rollup, and parameterized `thrashThreshold`.
- **Formatter/reader/engine seams:** Verify `maxFieldChars: 0`, `projectFields` `RangeError` rejection of `snake_case`/unknown/prototype keys even on empty `items`, `maxTotalChars` continuation cursors, `SearchHistoryResponse` structured metadata, `tryFormatPayload` (`FormatPayloadOptions`), `startStep`/`endStep`, `dialogue`/`executions` splits, case-insensitive literal `matchText` (ReDoS-safe), `DELIVERY_UNVERIFIED`, artifact `512 KB` vs `512 KB + 1` streaming (`readFileSync` zero-call spy) + explicit unbounded refusal + `headingsOnly` + intermediate-dir symlink/traversal/`.md` blocks, benchmark `tokenSource`/`includeSubtree`/`includeToolBreakdown`/`missingSessionIds`, and strict `chartOutput`.

## Out of Scope

- SQLite schema migrations (`user_version` remains unchanged), persisting `model_enum` from `usage-db.ts`, `step_payloads_fts` for compressed BLOBs, partial indexes for >100k steps (re-evaluate after filter-before-join cuts on `1.95 GB` DB), moving `error_message` onto `transcript_steps`, or populating `sessions.role`/`sessions.metadata` inside built-in adapters.
- Reusing native `ZSTD_DCtx` or switching `step_payloads` from per-column to per-step/per-turn compression (measured `40.9%` CPU / `705.89 ms` across `34,742` `zstdDecompressSync` calls on a `21,508`-step chat; requires schema v2 migration or native/WASM binding).
- Persisting precomputed estimated token counts for `token_source IS NULL` steps (99% of current corpus; causes `672 ms` decompression during `computeSessionBenchmarks` on a `21,508`-step chat).
- Changing embedding model choices, vector quantization (`sq8`), or `usage-db.ts` Protobuf decoding.

## Tickets

> **Verification & Ordering Note (`NON_CONTINUOUS_OPERATION`):** Tickets `03.1` and `03.2` keep `src/index.ts` untouched (zero temporary shims, zero throwaway edits to legacy inline handlers) and run scoped headless module verification (`vitest run` + `biome check` on touched source and test files); full-repo `pnpm run check` (`tsc --noEmit && biome check src && vitest run`) resumes at the Ticket `04` cutover. Execute `03.1` before `03.2` (encoded unconditionally in `03.2`'s `## Blocked by`) because `src/search/transcript.ts` consumes `tryFormatPayload` from `src/search/hybrid.ts` and `src/search.ts` re-exports from both.

- `01` — Shared tool contracts, type cleanup, and output writer fixes (`tickets/01-shared-tool-contracts-and-output-fixes.md`)
- `02` — Pure-retriever store queries and removal of silent SQL caps (`tickets/02-pure-retriever-store-queries-and-sql-caps.md`)
- `03.1` — Presentation budgets, hybrid search upgrade, and line-sliced artifact reader (`tickets/03.1-presentation-hybrid-search-and-artifacts.md`)
- `03.2` — Fine-grained transcript slicing, benchmarks, and chart cleanup (`tickets/03.2-transcript-benchmarks-and-chart-refinement.md`)
- `04` — Decompose `src/index.ts` into 8 tools, `instructions`, and 4 MCP resources (`tickets/04-mcp-surface-decomposition-and-resources.md`)
- `05` — Guide, docs, contract tests, and major changelog fragment (`tickets/05-guide-docs-contract-tests-and-changelog.md`)
