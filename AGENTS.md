# Chronicle MCP Agent Guidelines

> [!IMPORTANT]
> Global Policies apply to this repository by default. This file contains repository-specific rules for chronicle-mcp.

## Code Intelligence & History Exploration Rules

### 1. Do NOT Read Raw Log Files Directly
- NEVER call `view_file` or filesystem read tools on raw log files (such as `transcript.jsonl`, `transcript_full.jsonl`, or Cursor state SQLite databases).
- Doing so is token-inefficient, introduces noise, and causes prompt truncation.

### 2. Mandatory Chronicle MCP Surface (v3: 8 Tools + 4 Resources)
When asked to read, query, summarize, or search past conversations, sessions, tool executions, or errors, you MUST use the registered `chronicle-mcp` tools and resources:

#### 8 Tools
- **`list_sessions`**: Browse or filter sessions (`view: "sessions"`, default `limit: 10`) or aggregated projects (`view: "projects"`). Supports `sessionIds`, `rootId`, `parentId`, `lifecycleStatus`, `filePath`, `hasErrors`, `timeRange: { start?, end? }`, `scope: "all" | "workspace"` (default `"all"`), `includeHealth`, `format: "markdown" | "json"`, `detailLevel: "compact" | "full"`, `fields`, `maxFieldChars` (`0` = unlimited), `maxTotalChars`, and `output`.
- **`search_history`**: Turn-level hybrid (default), semantic, or keyword search across sessions (`limit: 5`, `scope: "all"` default). Supports `expandTop`, `expandDetail`, `rootId`, `onlyRoot`, `onlyUserPrompts` (`mode: "keyword"` only), `timeRange: { start?, end? }`, `maxFieldChars: 0` for untruncated text, `maxTotalChars`, `format`, `fields`, and `output`.
- **`query_steps`**: Query execution and transcript step rows across sessions (`toolName`, `serverName`, `status`, `kind`, `category`, `filePath`, `exitCode`, `nonZeroExitOnly`, `minDurationMs`, `subagentSessionId`, `includeUndone`) with optional `groupBy` (`"none" | "file" | "tool" | "session" | "status"`). Defaults: `limit: 50`, `includePayloads: false`. Supports `maxFieldChars`, `maxTotalChars`, `format`, `fields`, and `output`.
- **`inspect_session`**: Single-session inspection replacing legacy relationship/artifact tools:
  - `view: "overview"` (default): metadata, parent/root/child summary, and artifact list (names, sizes, line counts without bodies).
  - `view: "relationship"`: subagent hierarchy tree (`maxDepth: 1–10`, `includeAncestors`, `includeMandate`, `includeInbox`).
  - `view: "artifacts"`: markdown artifacts merged from index and live disk (`artifactName`, `includeSubtree`, `headingsOnly`, `startLine`/`endLine`, literal `matchText`, `maxTotalChars`, `output`). Safe for `>512 KB` files via line slicing, `headingsOnly`, `matchText`, or `output`.
  - `view: "delivery"`: inbox delivery verification (`messageId`, `senderId`; emits `DELIVERY_UNVERIFIED` when unsupported).
- **`query_transcript`**: Read, slice, or export a session or subtree transcript (`includeSubtree: true`, `order: "chronological" | "reverse_chronological"`). Supports `turnIndex` (incl. negative like `-1`), `startTurn`/`endTurn`, `lastTurns`, `stepIndex`, `startStep`/`endStep`, literal `matchText`, `omitEmptyTurns`, `includeUndone`, `detailLevel: "compact" | "full"` or `{ dialogue?, executions?, thinking?, system? }`, `maxFieldChars` (`0` = unlimited), `maxTotalChars`, `format`, `fields`, and `output`.
- **`get_tool_usage_stats`**: Per-tool call counts, failure rates, duration analytics, and `## Thrashing Loops` markdown table (`format: "markdown"` default, `limit: 30`, `topN`, `minCalls`, `thrashThreshold`, `onlyThrashing`, `sortBy`, `sessionIds`, `includeSubtree`, `timeRange: { start?, end? }`, `maxFieldChars`, `maxTotalChars`, `output`).
- **`get_session_benchmarks`**: Multi-session or grouped comparison of duration, tool calls, token provenance (`tokenSource`), cache efficiency, and errors (`includeSubtree`, `includeToolBreakdown`, `topTools`, `fields`, `format`, `chartOutput`, `includeChartPayloads: false` default, `output`).
- **`sync_history`**: Always registered (even when `autoSyncEnabled=true`). Incremental sync by default (`sync_history({ force: false })`; set `force: true` to bypass stat caching). Returns structured `SyncResult`, `embeddingCoverage`, `activeProjectPath`, and `authorizedExportRoots` via `outputSchema` / `structuredContent`.

#### 4 MCP Resources
- `chronicle://guide/{topic}`: Workflow guides (`general`, `search`, `artifacts`, `subagents`, `benchmarks`, `debug_errors`, `all`). For tool-only hosts without resource support, start the server with `--guide-tool` (or `CHRONICLE_ENABLE_GUIDE_TOOL=true`) to expose `chronicle_guide({ topic? })`.
- `chronicle://status`: Index health, non-sensitive config, and `authorizedExportRoots` (omits `dbPath`).
- `chronicle://sessions/{sessionId}/artifacts/{filename}`: Exact top-level `.md` artifact read (`<= 512 KB`).
- `chronicle://sessions/{sessionId}/inbox`: Undelivered inbox messages (`supported: false` when unsupported).

### 3. Retrieval & Token Efficiency Rules
- **Prefix Lookup**: Pass unique hex/ID prefixes (minimum 6 chars) to any tool accepting `sessionId`. Collisions return `AMBIGUOUS_SESSION_ID` with candidate summaries.
- **Explicit Scope**: `scope` defaults to `"all"` everywhere; pass `scope: "workspace"` to restrict to the active project.
- **Orthogonal Budgets**: Default calls return compact markdown. Pass `maxFieldChars: 0` (or `null`) to disable per-field truncation and `maxTotalChars: 0` (or `null`) to disable total output truncation.
- **Direct File Export**: Pass `output: "<path>"` on any of the 7 read tools to write large payloads directly to disk (extension must match `format`: `.md`/`.txt` for markdown, `.json` for json, `.html`/`.htm` for charts).

## Releases & Changelog
- Every PR modifying source code or `package.json` MUST add `.changes/<slug>.md` with frontmatter `bump: patch | minor | major` and a brief summary (skip only with `skip-changelog`; edit or delete an existing pending fragment if superseding or fixing an unreleased change).
- Never manually bump `package.json` versions or edit `CHANGELOG.md` during feature PRs; run `pnpm run release:bump` and push tag `v<version>` to trigger CI publish.
- See [docs/release-policy.md](docs/release-policy.md) for net-diff changelog rules and npm OIDC Trusted Publishing settings.
