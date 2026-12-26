# chronicle-mcp

Developer agents operating across multiple sessions and workspaces often struggle to reuse past execution history due to three limitations in raw log analysis:

1. **Context Bloat**: Reading raw JSONL transcripts dumps system metadata, duplicate tool outputs, and execution schemas into the prompt, causing context truncation.
2. **High Noise Ratio**: Actual developer-agent dialogue is buried within raw JSON logs, requiring parsing to extract clean context.
3. **No Cross-Session Search**: Finding past solutions or specific execution errors (such as failed tool calls) across multiple workspaces is impossible without reading log files sequentially.

This local Model Context Protocol (MCP) server indexes, synchronizes, and exposes agent conversation logs, tool execution steps, subagent hierarchies, artifacts, and execution benchmarks from **Antigravity** and **Cursor** workspaces over transactional SQLite storage.

## Features

- **Pure-Retriever v3 Surface**: 8 cohesive tools (one per data grain), concise `ServerOptions.instructions`, and 4 MCP resources.
- **Four Orthogonal Retrieval Axes**: `Select` (flat predicates, `scope: "all" | "workspace"` defaulting to `"all"`, strict ISO-8601 `timeRange: { start?, end? }`), `Slice` (`offset`, unbounded `limit >= 1`, turn/step/line ranges, literal `matchText`), `Include / Project` (`camelCase` `fields` enum array, `detailLevel`, `headingsOnly`, `includePayloads`, `includeHealth`, `includeSubtree`), and `Budget` (`maxFieldChars`, `maxTotalChars` where `0`/`null` disables truncation, and confined `output` export).
- **Incremental History Synchronization**: Scans and parses local logs (`transcript.jsonl` and Composer states). Skips unchanged sessions via stat caching and updates changed records using SQLite `ON CONFLICT DO UPDATE`. `sync_history` is always registered, defaults to `force: false`, and declares `outputSchema` / `structuredContent`.
- **Background Auto-Sync**: Optional background synchronization (`CHRONICLE_AUTO_SYNC=true` or `--auto-sync` flag) runs automatically before query tools, with coalesced locking and a configurable cooldown (`CHRONICLE_AUTO_SYNC_COOLDOWN_MS`, default `5000` ms).
- **Hybrid Turn-Level Search & Two-Phase Full Fetch**: Combines SQLite FTS5 keyword search with vector cosine similarity, plus `keyword` and `semantic` modes. Winning rows are hydrated in full so callers control truncation solely via `maxFieldChars`.
- **Cross-Session Step Search (`query_steps`)**: Filters execution and transcript step rows (`toolName`, `serverName`, `status`, `kind`, `filePath`, `exitCode`, `nonZeroExitOnly`, `minDurationMs`, `subagentSessionId`) with optional `groupBy` aggregation and `includePayloads: false` default.
- **Unified Session Inspection (`inspect_session`)**: Replaces legacy relationship and artifact tools with 4 views: `overview` (default metadata + artifact list without bodies), `relationship`, `artifacts` (live disk merge, `headingsOnly`, `startLine`/`endLine`, literal `matchText`, streaming reads for `>512 KB` files), and `delivery` (explicit `DELIVERY_UNVERIFIED` when unsupported).
- **Tool Execution Analytics**: Aggregates per-tool call counts, error rates, duration stats, and a `## Thrashing Loops` markdown table via `get_tool_usage_stats` (latest untruncated sample error per thrashing tool).
- **Performance Benchmarking & Context Charts**: Uses exact server-side token usage when available and falls back to BPE token estimation with prefix caching simulation. Exports XSS-safe interactive HTML context-window timelines via `chartOutput` (`includeChartPayloads: false` by default).
- **Confined Export & Artifact Security**: Routes all `output` writes through a symlink-safe (`fs.realpathSync`) writer restricted to workspace `cwd`, `os.tmpdir()`, configured export directories (`CHRONICLE_EXPORT_DIR`), and adapter brain directories while blocking Chronicle's own database directory. Artifact reads enforce `SAFE_SESSION_ID_RE`, symlink rejection, `.md` allowlisting, and explicit refusal of unbounded `>512 KB` inline reads.
- **Runtime Dependencies**: Uses Node.js built-in `node:sqlite` (WAL mode) for storage alongside local native `onnxruntime-node` CPU inference via `@huggingface/transformers` for embeddings.

## Support Matrix

| Feature | Antigravity Adapter | Cursor Adapter |
| :--- | :--- | :--- |
| **Log Source** | File-based JSON Lines (`transcript.jsonl`, `transcript_full.jsonl`) | SQLite database (`state.vscdb`) |
| **Workspace Paths** | Resolved from step-level execution directories | Extracted from `workspacePath` in Composer state |
| **Granular Steps** | Complete step history (`user`, `agent`, `execution`, `system`) | Conversation history turns (`user` prompts and `agent` replies) |
| **Performance Benchmarking** | Exact usage metrics when recorded; step-level fallback simulation | Estimates derived from text tokens and session timestamps |
| **Subagent Linking** | Bidirectional traversal of parent/child relationships | Not supported (no subagent hierarchy concept in Cursor Composer) |

## Tech Stack

- **Core**: Node.js & TypeScript
- **Database**: `node:sqlite` (SQLite WAL mode)
- **Embeddings**: `@huggingface/transformers` with native `onnxruntime-node` (local CPU inference)
- **Validation & SDK**: `@modelcontextprotocol/sdk` (`McpServer`) + `zod`

## Project Structure

```text
chronicle-mcp/
├── src/
│   ├── __tests__/           # Unit, contract, and security regression tests
│   ├── adapters/            # Antigravity & Cursor log adapters
│   ├── search/              # Hybrid search, transcript slicer, benchmarks, HTML chart
│   ├── storage/             # SQLite schema, migrations, filters, HistoryStore
│   ├── tools/               # v3 tool contracts, handlers, DI context, MCP resources
│   ├── artifacts.ts         # Streaming line-sliced markdown artifact reader
│   ├── config.ts            # Boot-time CLI + Zod env config loader & package version
│   ├── db.ts                # Store singleton & re-exports
│   ├── embeddings.ts        # Local embedding client
│   ├── guide.ts             # Topic-based workflow guide content
│   ├── index.ts             # McpServer bootstrap & CLI entrypoint
│   ├── logger.ts            # Structured JSON stderr logger with path redaction
│   ├── output.ts            # Symlink-safe confined output writer
│   ├── presentation.ts      # Markdown formatters, field projection, backtick fencing
│   └── sync.ts              # Incremental sync coordinator
├── package.json
└── tsconfig.json
```

## Install

Run directly via `npx` (recommended), or clone and build locally:

```bash
git clone https://github.com/loerei/chronicle-mcp.git
cd chronicle-mcp
pnpm install
pnpm run build
```

## Client Configuration

Add the server to your MCP client configuration (e.g. Claude Desktop at `%APPDATA%\Claude\claude_desktop_config.json`).

### Option 1: Using `npx` (recommended)

```json
{
  "mcpServers": {
    "chronicle-mcp": {
      "command": "npx",
      "args": ["-y", "chronicle-mcp", "--auto-sync"]
    }
  }
}
```

### Option 2: Local Build with Environment Variables

```json
{
  "mcpServers": {
    "chronicle-mcp": {
      "command": "node",
      "args": ["D:/Projects/chronicle-mcp/dist/index.js"],
      "env": {
        "CHRONICLE_AUTO_SYNC": "true",
        "CHRONICLE_AUTO_SYNC_COOLDOWN_MS": "5000",
        "CHRONICLE_EXPORT_DIR": "D:/Projects/chronicle-mcp/.scratch"
      }
    }
  }
}
```

### Configuration Reference

| Flag / Env Var | Default | Description |
| :--- | :--- | :--- |
| `--auto-sync` / `CHRONICLE_AUTO_SYNC` | `false` | Run incremental sync automatically before query tools (respects cooldown). |
| `--guide-tool` / `CHRONICLE_ENABLE_GUIDE_TOOL` | `false` | Expose optional `chronicle_guide({ topic? })` tool for hosts without MCP resource support. |
| `CHRONICLE_AUTO_SYNC_COOLDOWN_MS` | `5000` | Minimum interval in ms between automatic background sync runs. |
| `CHRONICLE_DB_PATH` | `~/.config/chronicle-mcp/history.db` | Override SQLite database location. |
| `CHRONICLE_EXPORT_DIR` | unset | Additional authorized root directory for `output` file exports. |
| `CHRONICLE_FORCE_FULL_SYNC` | `false` | Force full re-scan on sync. |
| `CHRONICLE_DISABLE_STAT_CACHE` | `false` | Bypass mtime/size stat fast-path during sync. |

## Tools & Resources

### Tool Selection Router

```mermaid
flowchart TD
    Task["Need Session History or Tool Logs"] --> Choice{"What is the query objective?"}

    Choice -->|"Search past solutions / code / text"| SearchHist["1. search_history(query, mode='hybrid', scope='all'|'workspace')"]
    SearchHist --> ViewTurn["2. query_transcript(sessionId, turnIndex=..., detailLevel='compact')"]

    Choice -->|"List recent sessions or projects"| ListSess["list_sessions(view='sessions'|'projects', limit=10)"]

    Choice -->|"Filter execution step rows"| QuerySteps["query_steps(status='ERROR', groupBy='tool')"]

    Choice -->|"Inspect metadata / tree / artifacts / delivery"| Inspect["inspect_session(sessionId, view='overview'|'relationship'|'artifacts'|'delivery')"]

    Choice -->|"Read turns, step ranges, or export transcript"| ReadTrans["query_transcript(sessionId, lastTurns=5, detailLevel='compact')"]

    Choice -->|"Audit tool health & thrashing"| ToolStats["get_tool_usage_stats(limit=30, format='markdown')"]

    Choice -->|"Compare token benchmarks & export chart"| Benchmarks["get_session_benchmarks(sessionIds=['...'], chartOutput='...')"]

    Choice -->|"Index latest logs"| Sync["sync_history({ force: false })"]
```

### 8 Tools

All 7 read tools default to `format: "markdown"`, `scope: "all"` (where applicable), `camelCase` JSON keys, strict schemas (`additionalProperties: false`), `maxFieldChars` / `maxTotalChars` (`0` or `null` = unlimited), and confined `output` disk export.

- **`list_sessions`**: Lists indexed sessions (`view: "sessions"`, default `limit: 10`) or aggregated projects (`view: "projects"`). Supports `sessionIds`, `adapter`, `parentId`, `rootId`, `onlySubagents`, `lifecycleStatus`, `filePath`, `role`, `hasErrors`, `timeRange: { start?, end? }`, `timeField`, `sortBy`, `includeHealth`, `offset`, `limit`, `format`, `detailLevel`, `fields`, `maxFieldChars`, `maxTotalChars`, and `output`.
- **`search_history`**: Turn-level search (`mode: "hybrid" | "semantic" | "keyword"`, defaults: `limit: 5`, `scope: "all"`). Supports `adapter`, `sessionId`, `rootId`, `role`, `hasErrors`, `onlySubagents`, `onlyRoot`, `onlyUserPrompts` (`mode: "keyword"` only), `timeRange: { start?, end? }`, `expandTop`, `expandDetail`, `offset`, `limit`, `format`, `detailLevel`, `fields`, `maxFieldChars`, `maxTotalChars`, and `output`.
- **`query_steps`**: Execution and transcript step row search across sessions (`toolName`, `serverName`, `status`, `kind`, `category`, `type`, `filePath`, `exitCode`, `nonZeroExitOnly`, `minDurationMs`, `subagentSessionId`, `includeUndone`, `timeRange: { start?, end? }`, `sortBy`, `groupBy`). Defaults: `limit: 50`, `includePayloads: false`, `groupBy: "none"`. Supports `fields`, `maxFieldChars`, `maxTotalChars`, `offset`, `limit`, `format`, and `output`.
- **`inspect_session`**: Unified single-session inspector:
  - `view: "overview"` (default): session metadata, root/parent/child summary, and artifact list (names, sizes, line counts without bodies).
  - `view: "relationship"`: subagent tree (`maxDepth: 1–10`, `includeAncestors`, `includeMandate`, `includeInbox`).
  - `view: "artifacts"`: markdown artifacts merged from index and live disk (`artifactName`, `includeSubtree`, `headingsOnly`, `startLine`/`endLine`, literal `matchText`, `maxTotalChars`, `output`). Supports streaming line-sliced reads on `>512 KB` files.
  - `view: "delivery"`: inbox delivery status (`messageId`, `senderId`; emits `DELIVERY_UNVERIFIED` if unsupported).
- **`query_transcript`**: Reads and slices turns and steps for a session or subtree (`includeSubtree: true`, `order: "chronological" | "reverse_chronological"`). Supports `turnIndex` (incl. negative indices like `-1`), `startTurn`/`endTurn`, `lastTurns`, `stepIndex`, `startStep`/`endStep`, `detailLevel` (`"compact"`, `"full"`, or `{ dialogue?, executions?, thinking?, system? }`), `filePath`, `toolName`, `serverName`, `status`, `kind`, `includeUndone`, `omitEmptyTurns`, literal `matchText`, `fields`, `maxFieldChars`, `maxTotalChars`, `format`, and `output`.
- **`get_tool_usage_stats`**: Aggregates per-tool call counts, failure counts/rates, duration stats, and a `## Thrashing Loops` markdown table (`sessionIds`, `includeSubtree`, `limit: 30`, `topN`, `scope`, `projectPath`, `adapter`, `serverName`, `toolName`, `timeRange: { start?, end? }`, `minCalls`, `thrashThreshold`, `onlyThrashing`, `sortBy`, `maxFieldChars`, `maxTotalChars`, `format`, `output`).
- **`get_session_benchmarks`**: Compares exact or simulated token/cache metrics across sessions and optional `groups` (`includeSubtree`, `includeToolBreakdown`, `topTools`, `fields`, `includeChartPayloads: false`, `maxLabelChars`, `maxTooltipChars`, `maxFieldChars`, `format`, `output`, `chartOutput`).
- **`sync_history`**: Always registered (even when `autoSyncEnabled=true`). Triggers incremental (`force: false` default) or full (`force: true`) synchronization and returns structured `SyncResult`, `embeddingCoverage`, `activeProjectPath`, and `authorizedExportRoots` via `outputSchema`.

### 4 MCP Resources

| URI | MIME Type | Description |
| :--- | :--- | :--- |
| `chronicle://guide/{topic}` | `text/markdown` | Workflow guide (`general`, `search`, `artifacts`, `subagents`, `benchmarks`, `debug_errors`, `all`). |
| `chronicle://status` | `application/json` | Index health, non-sensitive config, and `authorizedExportRoots` (omits `dbPath`). |
| `chronicle://sessions/{sessionId}/artifacts/{filename}` | `text/markdown` | Read a single top-level `.md` artifact (`<= 512 KB`). |
| `chronicle://sessions/{sessionId}/inbox` | `application/json` | Undelivered inbox messages (`supported: false` when unavailable). |

## License

MIT
