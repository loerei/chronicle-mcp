# chronicle-mcp

Developer agents operating across multiple sessions and workspaces often struggle to reuse past execution history due to three limitations in raw log analysis:

1. **Context Bloat**: Reading raw JSONL transcripts dumps system metadata, duplicate tool outputs, and execution schemas into the prompt, causing context truncation.
2. **High Noise Ratio**: Actual developer-agent dialogue is buried within raw JSON logs, requiring parsing to extract clean context.
3. **No Cross-Session Search**: Finding past solutions or specific execution errors (such as failed tool calls) across multiple workspaces is impossible without reading log files sequentially.

This local Model Context Protocol (MCP) server indexes, synchronizes, and exposes agent conversation logs, tool execution steps, subagent hierarchies, and execution benchmarks from **Antigravity** and **Cursor** workspaces. It provides hybrid search (FTS5 + vector RRF), BPE token analysis, exact usage aggregation when recorded, and prompt caching simulations over transactional SQLite storage.

## Features

- **Incremental History Synchronization**: Scans and parses local logs (`transcript.jsonl` and Composer states) from your active agent workspace. Skips unchanged sessions via stat caching and updates changed records using SQLite `ON CONFLICT DO UPDATE`.
- **Background Auto-Sync**: Optional background synchronization (`CHRONICLE_AUTO_SYNC=true` or `--auto-sync` flag) runs automatically before query tools, with coalesced locking and a configurable cooldown (`CHRONICLE_AUTO_SYNC_COOLDOWN_MS`, default `5000` ms).
- **Workspace Isolation & Resolution**: Infers project workspace paths from logs/tool working directories and supports `scope: "workspace"` (default for `search_history`) or `scope: "all"`.
- **Hybrid Turn-Level Search**: Combines SQLite FTS5 keyword search with vector cosine similarity using Reciprocal Rank Fusion (RRF), plus `keyword` and `semantic` modes.
- **2-Layer Progressive Disclosure**: Compact 1-line markdown outputs by default across `list_sessions`, `search_history`, and `get_session_relationship`, with granular `detailLevel` (`compact`, `summary`, `full`, or `{ dialogue, executions, thinking, system }`) in `query_transcript`.
- **Subagent Linking & Timelines**: Extracts child session links, renders hierarchy trees via `get_session_relationship`, and merges multi-agent timelines chronologically with `includeSubtree: true`.
- **Tool Execution Analytics**: Aggregates per-tool call counts, error rates, average duration, and thrashing loop detection via `get_tool_usage_stats`.
- **Performance Benchmarking & Context Charts**: Uses exact server-side token usage when available and falls back to BPE token estimation (`js-tiktoken`) with prefix caching simulation. Exports interactive HTML context-window timelines via `linechart_output` (auto-disambiguated per session for multi-session runs).
- **Confined Export & Artifact Security**: Routes all `output` writes through a symlink-safe (`fs.realpathSync`) writer restricted to workspace `cwd`, `os.tmpdir()`, configured export directories (`CHRONICLE_EXPORT_DIR`), and adapter brain directories while blocking Chronicle's own database directory. `get_session_artifacts` validates `sessionId`, rejects symlinks, enforces `.md` allowlisting, and rejects files over `512 KB` before reading.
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
│   ├── config.ts            # Boot-time CLI + Zod env config loader
│   ├── db.ts                # Store singleton & re-exports
│   ├── embeddings.ts        # Local embedding client
│   ├── guide.ts             # Self-documentation tool (chronicle_guide)
│   ├── index.ts             # McpServer entrypoint & tool handlers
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
| `CHRONICLE_AUTO_SYNC_COOLDOWN_MS` | `5000` | Minimum interval in ms between automatic background sync runs. |
| `CHRONICLE_DB_PATH` | `~/.config/chronicle-mcp/history.db` | Override SQLite database location. |
| `CHRONICLE_EXPORT_DIR` | unset | Additional authorized root directory for `output` file exports. |
| `CHRONICLE_FORCE_FULL_SYNC` | `false` | Force full re-scan on sync. |
| `CHRONICLE_DISABLE_STAT_CACHE` | `false` | Bypass mtime/size stat fast-path during sync. |

## Tools

### Tool Selection Router

```mermaid
flowchart TD
    Task["Need Session History or Tool Logs"] --> Choice{"What is the query objective?"}

    Choice -->|"Search past solutions / code / error codes"| SearchHist["1. search_history(query, mode='hybrid', scope='workspace'|'all')"]
    SearchHist --> ViewTurn["2. query_transcript(sessionId, turnIndex=..., detailLevel='compact')"]

    Choice -->|"List recent sessions or filter by role/errors"| ListSess["list_sessions(scope='workspace', limit=10)"]

    Choice -->|"Read recent dialogue"| ReadDialogue["query_transcript(sessionId, lastTurns=5, detailLevel='compact')"]

    Choice -->|"Inspect tool calls / errors / system events"| DeepInspect["query_transcript(sessionId, turnIndex=-1, detailLevel='full')"]

    Choice -->|"Trace subagent hierarchy"| RelTree["get_session_relationship(sessionId, maxDepth=3)"]

    Choice -->|"Retrieve markdown artifacts"| Artifacts["get_session_artifacts(sessionId, includeSubtree=true)"]

    Choice -->|"Audit tool health & thrashing"| ToolStats["get_tool_usage_stats(limit=30, format='markdown')"]

    Choice -->|"Compare token benchmarks & export chart"| Benchmarks["get_session_benchmarks(sessionIds=['...'], linechart_output='...')"]
```

- **`chronicle_guide`**: Self-guide tool providing usage recipes, decision router, and parameter documentation (`topic: "general" | "search" | "artifacts" | "subagents" | "benchmarks" | "debug_errors" | "all"`).
- **`sync_history`**: Triggers incremental or full (`force?: boolean`) synchronization of local history logs.
- **`list_sessions`**: Lists indexed sessions with filters (`adapter`, `projectPath`, `scope`, `parentId`, `role`, `hasErrors`, `sortBy`, `limit`, `format`, `fields`, `output`).
- **`search_history`**: Zero-copy turn-level search (`mode: "hybrid" | "keyword" | "semantic"`, defaults: `limit: 5`, `scope: "workspace"`). Supports `format: "markdown" | "json"`, `fields`, and confined `output` export.
- **`query_transcript`**: Slices and renders conversation transcripts by `turnIndex` (canonical in single-session mode; supports negative indices like `-1`), `startTurn`/`endTurn`, `lastTurns`, `detailLevel` (`compact`, `summary`, `full`, or granular object), `include` (`dialogue`, `thinking`, `executions`, `system_events`), `toolFilter`, `filePath`, `includeSubtree`, and confined `output` export.
- **`get_session_relationship`**: Returns parent, root, ancestor, sibling, and child subagent hierarchy as a compact Markdown tree or JSON (`maxDepth`, `includeAncestors`, `includeMandate`, `includeInbox`, `output`).
- **`get_session_artifacts`**: Retrieves markdown artifacts produced by a session (or subtree) with strict `sessionId` validation, symlink rejection, `.md` allowlist, `512 KB` pre-read size guard, and breakout-safe markdown fencing.
- **`get_tool_usage_stats`**: Aggregates per-tool call counts, failure counts/rates, average duration, and thrashing loop alerts (`limit`, `scope`, `projectPath`, `timeRange`, `format`, `output`).
- **`get_session_benchmarks`**: Compares exact or simulated token/cache metrics across sessions and optional groups (resolving short ID prefixes to canonical IDs) and exports XSS-safe interactive HTML context-window charts via `linechart_output`.

## License

MIT
