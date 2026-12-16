# Chronicle MCP Agent Guidelines

> [!IMPORTANT]
> Global Policies apply to this repository by default. This file contains repository-specific rules for chronicle-mcp.

## Code Intelligence & History Exploration Rules

### 1. Do NOT Read Raw Log Files Directly
- NEVER call `view_file` or filesystem read tools on raw log files (such as `transcript.jsonl`, `transcript_full.jsonl`, or Cursor state SQLite databases).
- Doing so is token-inefficient, introduces noise, and causes prompt truncation.

### 2. Mandatory Chronicle MCP Tool Usage
When asked to read, query, summarize, or search past conversations, sessions, tool executions, or errors, you MUST use the registered `chronicle-mcp` tools:
- **`chronicle_guide`**: Call first when starting history exploration to review targeted recipes and parameter guidelines. Specify `topic` (or `topics`) for specialized workflows:
  - `topic: "general"` (default): Decision router flowchart, tool selection matrix, and token conservation rules.
  - `topic: "search"`: Precision turn search, hybrid vs keyword modes, turn slicing (`lastTurns`, `turnIndex: -1`, `startTurn`/`endTurn`), field projection, and transcript disk export via `output: "<path>"`.
  - `topic: "artifacts"`: Artifact discovery, shallow/subtree extraction, and zero-token direct disk export via `output: "<path>"`.
  - `topic: "subagents"`: Swarm topology, delegation trees, and aggregated multi-agent chronological timelines.
  - `topic: "benchmarks"`: Multi-variant A/B/C performance comparison, token metrics dictionary, and interactive context chart export.
  - `topic: "debug_errors"`: Tool failure analytics, error rate tracking, and loop thrashing diagnosis (`serverName::toolName`).
  - `topic: "all"`: Full comprehensive reference manual.
- **`sync_history`**: Call `sync_history(force=true)` before querying recent history to ensure all un-indexed log entries from disk are indexed into the database.
- **`query_transcript`**: Primary tool to read, query, filter, slice, or export transcript entries (`detailLevel: 'compact' | 'full' | 'summary'` or granular object `{ dialogue: "full", executions: "compact" }`, with optional category overrides like `dialogueDetailLevel: "full"`). Supports session ID prefix lookup (>= 6 chars).
- **`list_sessions`**: Retrieve history metadata and session IDs. Defaults to compact 1-line markdown list (saving 80–90% tokens). Supports `format: "json"`, `detailLevel: "compact" | "full"`, `fields` projection, and `limit: 1–100`.
- **`search_history`**: Perform zero-copy turn-level hybrid (FTS5 + Vector RRF), semantic, or keyword search across sessions. Defaults to compact 1-line markdown. Supports `fields` projection and `output` direct file export.
- **`get_session_relationship`**: Map parent sessions, ancestors, and child subagent trees (`maxDepth: 1–10`). Defaults to compact Markdown tree (saving 90%+ tokens); supports `format: "json"` (`detailLevel: "compact" | "full"`), prefix resolution, and direct file export via `output`.
- **`get_tool_usage_stats`**: View per-tool call counts, failure rates, duration analytics, and thrashing loop detection (`format: "markdown"` or `"json"`).
- **`get_session_benchmarks`**: View execution steps, tool calls, BPE token counts, context window growth, and caching stats.
- **`get_session_artifacts`**: Retrieve generated plan, task, or walkthrough markdown files with optional subtree discovery.

### 3. Progressive Disclosure & Token Efficiency Rules
- **Prefix Lookup**: Pass short hex session prefixes (minimum 6 chars, e.g. `105081dd`) to any tool accepting `sessionId`.
- **Default to Compact Formats**: Use the default 1-line Markdown format or `detailLevel: "compact"` for initial exploration. Escalate to `detailLevel: "full"` only when inspecting exact tool inputs/outputs.
- **Direct File Export**: Use `output: "<path>"` when writing or inspecting large transcripts or benchmark reports to avoid polluting conversation context tokens.

## Releases & Changelog
- Every PR modifying source code or `package.json` MUST add `.changes/<slug>.md` with frontmatter `bump: patch | minor | major` and a brief summary (skip only with `skip-changelog`; edit or delete an existing pending fragment if superseding or fixing an unreleased change).
- Never manually bump `package.json` versions or edit `CHANGELOG.md` during feature PRs; run `pnpm run release:bump` and push tag `v<version>` to trigger CI publish.
- See [docs/release-policy.md](docs/release-policy.md) for net-diff changelog rules and npm OIDC Trusted Publishing settings.
