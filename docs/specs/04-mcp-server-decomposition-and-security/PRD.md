# PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ba0a637`
- **Upstream Prerequisite:** `02-storage-engine-and-schema-v2`, `03-ingestion-adapters-and-embeddings`

## Problem Statement

Auditing the MCP entrypoint (`src/index.ts`: 1,933 lines), query/benchmark modules (`src/search.ts` 28-line barrel over `src/search/{hybrid,transcript,benchmarks,chart}.ts`), presentation layer (`src/presentation.ts`: 385 lines), and guide (`src/guide.ts`: 429 lines) after Epics 02/03 and PRs #52/#53 shows the following remaining security vulnerabilities, correctness bugs, deprecated SDK usage, and structural tangling:
1. **Critical security vulnerabilities (live at `ba0a637`):**
   - `queryTranscript(output=...)` in `src/search/transcript.ts` executes its own `fs.mkdirSync` + `fs.writeFileSync` (lines 523-525), bypassing `handleOutputWrite` containment checks completely.
   - `handleOutputWrite` in `src/index.ts` (line 753) uses `path.resolve` without `fs.realpathSync`, authorizes unrestricted `APPDATA` and `HOME`/`USERPROFILE` (lines 788-789), creates extensionless files on non-existent directories, and `queryTranscript` export failures return without `isError: true`.
   - `get_session_artifacts` accepts `sessionId: "../..."` without validating containment inside `brainDir`, follows symlinks, and reads the full file before checking the `512 KB` limit.
   - Exported HTML context charts in `src/search/chart.ts` interpolate untrusted data directly into HTML and `innerHTML` sinks (lines 678, 756-760, 816).
   - Untrusted historical tool results and artifacts are wrapped in fixed triple-backtick fences allowing indirect prompt injection breakout, and `src/guide.ts` (line 274) leaks a hardcoded personal path (`C:/Users/sayus/.gemini/antigravity/brain/105081dd/full_transcript.md`).
2. **Remaining benchmark/transcript/schema accuracy bugs:**
   - `src/search/benchmarks.ts` now uses exact server-side `tokenSource === "exact"` usage when present (PR #52), but the heuristic fallback (`simulateCaching`) still runs for un-backfilled sessions, double-counts `thinking` tokens, misclassifies `toolResult` as output, and breaks grouped aggregation on 6-8 char session ID prefixes. Multi-session `linechart_output` overwrites a single file.
   - `src/search/transcript.ts` indexes single-session `turnIndex` by array position instead of `turn.turnIndex`, prints spurious `[user]`/`[agent]` entries under `**Executions**:` in compact mode, and drops `system` steps in full mode.
   - `search_history` defaults (`limit: 10`, `scope: "all"`) contradict its declared schema (`limit: 5`, `scope: "workspace"`), and `sync_history` ignores `force` arguments contrary to `AGENTS.md`.
3. **Deprecated MCP SDK usage, entrypoint accretion, and broken observability:**
   - `src/index.ts` uses deprecated low-level `Server` (`// NOSONAR` at lines 6 and 108), hand-written JSON Schema, manual `switch` routing, `any` casts, zero runtime Zod input validation, and runtime `process.env`/`process.argv` polling (`src/index.ts` lines 35, 39, 49, 788-789; `src/sync.ts` lines 247-248).
   - Legacy tools (`get_session_details`, `get_step_details`, `search_steps`), `--enable-legacy-tools` / `CHRONICLE_ENABLE_LEGACY_TOOLS`, and `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED` remain live in `src/index.ts`.
   - Markdown formatters remain scattered between `src/index.ts` and `src/presentation.ts`, and `src/search/chart.ts` (945 lines) still renders duplicate server-side SVG markup overwritten immediately on load by client JS.
   - Catch blocks emit unstructured plain text to `stderr` or swallow I/O errors silently. `README.md` still documents removed/legacy tools (`get_session_details`, `get_step_details`, `search_steps`) and falsely claims "Zero Native Dependencies" (line 22).

## Solution

Modernize the MCP transport, finish decomposing `src/index.ts` and `src/presentation.ts`, close every remaining security vulnerability, fix transcript/benchmark/chart defects, and synchronize docs:
1. **Boot Config & Structured Stderr Observability (`01`):** Parse all CLI flags (`node:util` `parseArgs`) and environment variables once at startup via Zod into an immutable `AppConfig` (`src/config.ts`), eliminating runtime `process.env`/`process.argv` reads in `src/index.ts` and `src/sync.ts`. Add a structured JSON `process.stderr` logger (`src/logger.ts`) with `cause` chaining and safe unknown-error normalization.
2. **Official `McpServer` + Zod Migration & Legacy Decommission (`02`):** Replace deprecated `Server` in `src/index.ts` with `createChronicleServer(config, deps)` using `McpServer.registerTool` + Zod schemas, `ToolAnnotations`, `extra.signal`, and `extra._meta?.progressToken`. Build on existing `SIGINT`/`SIGTERM` hooks (`src/index.ts:1918-1919`) by adding `transport.onclose` cleanup. Remove legacy tools, feature-flag toggles, transitional fields, and dead symbols. Align `search_history` defaults and `sync_history({ force })`.
3. **Security Hardening (`03`):** Extract a single symlink-safe (`fs.realpathSync`) confined output writer (`src/output.ts`) with narrowed authorized roots (workspace `cwd`, `os.tmpdir()`, configured export dir; excluding unrestricted `HOME`/`APPDATA` and Chronicle's DB dir) and route `src/search/transcript.ts` through it. Harden `get_session_artifacts` with strict `sessionId` validation, `realpathSync` containment, symlink rejection, and a `statSync` size check (`<= 512 KB`) before reading. Add breakout-safe markdown fencing and scrub hardcoded personal paths from `src/guide.ts`.
4. **Remaining Search/Chart/Presentation Cleanup & Docs Sync (`04`):** Move relationship-tree and benchmark-table markdown renderers from `src/index.ts` into `src/presentation.ts` and break any import cycle; fix `src/search/transcript.ts` (`turnIndex`, compact/full rendering); fix `src/search/benchmarks.ts` fallback math and prefix group mapping; fix `src/search/chart.ts` Stored XSS, drop dead server-side SVG pass, and disambiguate multi-session chart filenames; rewrite `README.md`.

*(Note: Splitting `src/search.ts` into `src/search/{hybrid,transcript,benchmarks,chart}.ts` landed in [PR #53](https://github.com/loerei/chronicle-mcp/pull/53); exact server-side usage aggregation in `computeExactUsageMetrics` landed in [PR #52](https://github.com/loerei/chronicle-mcp/pull/52); `SIGINT`/`SIGTERM` shutdown hooks calling `closeStore()` landed in Epic 02.)*

## User Stories

1. As a security-conscious developer connecting Chronicle MCP to autonomous agents, I want strict path containment (symlink-safe), bounded artifact reads, XSS-free exported charts, and breakout-safe markdown fences so indirect prompt injection cannot read/overwrite arbitrary files or execute scripts.
2. As an agent querying transcripts, search results, or benchmarks, I want accurate token/cache metrics, schema-matched defaults, and clean error reporting.
3. As a maintainer, I want a thin `McpServer` + Zod entrypoint delegating to single-responsibility modules with full `InMemoryTransport` contract test coverage and accurate `README.md` documentation.

## Implementation Decisions

- **Boot Config Membrane:** Single startup `loadConfig(argv, env)` module (`src/config.ts`) using `node:util` `parseArgs` + Zod schema; zero runtime `process.env`/`process.argv` reads inside `src/index.ts` or `src/sync.ts`.
- **MCP SDK Modernization:** Use `McpServer.registerTool(name, { description, inputSchema, annotations }, handler)` with Zod (`zod@4` already installed) as the single source of truth for JSON Schema generation, runtime validation, bounds (`limit`, `offset`, `lastTurns`, `maxResultChars`, `maxSnippetChars`, `maxDepth`), and typed handler args. Remove both `// NOSONAR` suppressions.
- **Breaking Decommissioning (Authorized):** Permanently remove legacy tools (`get_session_details`, `get_step_details`, `search_steps`), `--enable-legacy-tools` / `CHRONICLE_ENABLE_LEGACY_TOOLS`, `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED`, transitional `types.ts` legacy fields, and dead symbols.
- **Confined Output Seam:** Single utility (`src/output.ts`) resolving nearest existing ancestor via `fs.realpathSync` against narrowed authorized roots, fixing non-existent directory detection, and logging structured errors to `stderr` while returning `isError: true`.
- **Single-Pass XSS-Safe Chart Rendering:** Remove redundant server-side SVG markup in `src/search/chart.ts`, escape all template interpolations (`&`, `<`, `>`, `"`, `'`), add a restrictive `<meta http-equiv="Content-Security-Policy">` header, and build tooltips via `document.createElement` + `textContent` (zero `innerHTML`).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Breaking removal of deprecated legacy tools (`get_session_details`, `get_step_details`, `search_steps`) and feature-flag toggles (`--enable-legacy-tools`, `CHRONICLE_ENABLE_LEGACY_TOOLS`, `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED`).
- **`INTENTIONALLY_CHANGED`**: Narrow authorized roots for `output` file exports to workspace `cwd`, `os.tmpdir()`, and configured export/brain directories (removing unrestricted `HOME`/`USERPROFILE` and `APPDATA` write access and rejecting symlink/junction escapes).
- **`INTENTIONALLY_CHANGED`**: `search_history` defaults aligned to declared schema (`limit: 5`, `scope: "workspace"`); `sync_history` accepts optional `force?: boolean` matching `AGENTS.md`.
- **`INTENTIONALLY_CHANGED`**: `get_session_benchmarks` fallback output token and cache hit numbers will decrease accurately on un-backfilled sessions previously inflated by thinking double-counting and `toolResult`-as-output misattribution.
- **`INTENTIONALLY_CHANGED`**: Multi-session `linechart_output` file paths auto-disambiguate with `_<shortId>.html` instead of overwriting one file.
- **`INTENTIONALLY_CHANGED`**: `README.md` rewritten to document actual 2-layer tools, `npx chronicle-mcp`, and real native ONNX Runtime dependency footprint (removing the false "Zero Native Dependencies" claim).

## Testing Decisions

- Extend `src/__tests__/McpProtocolContract.test.ts` (`InMemoryTransport`) to cover Zod schema validation rejection on malformed inputs, `ToolAnnotations`, `AbortSignal` cancellation, and structured error envelopes.
- Add `src/__tests__/ConfigLogger.test.ts` for `parseArgs` + Zod validation, env defaults, JSON `stderr` framing, `Error.cause` chains, and non-Error throws.
- Add `src/__tests__/SecurityHardening.test.ts` covering `queryTranscript(output)` confinement, `get_session_artifacts` `../` traversal & symlink escape & `>512 KB` size rejection, chart HTML/script XSS escaping, and markdown code-fence breakout escaping.
- Verify benchmark fallback math accuracy, prefix-based group aggregation, and `queryTranscript` `turnIndex`/compact/full edge cases.

## Out of Scope

- Re-splitting `src/search.ts` (already done in PR #53) or changing exact `usage-db.ts` Protobuf decoding (already done in Epic 03 & PR #52).
- Changing SQLite schema or vector indexing algorithms (Epic 02).
- Rust/native binary rewrite (explicitly deferred until >500k turns or zero-Node distribution trigger).

## Tickets

- `01` — Add centralized boot config and structured stderr observability (`tickets/01-boot-config-and-structured-stderr-observability.md`)
- `02` — Migrate to McpServer with Zod schemas and decommission legacy tools (`tickets/02-migrate-to-mcpserver-zod-and-decommission-legacy.md`)
- `03` — Harden confined output writer, artifact reads, and prompt-injection fences (`tickets/03-security-hardening-output-writer-artifacts-and-fences.md`)
- `04` — Finish presentation consolidation, transcript/benchmark/chart fixes, and README update (`tickets/04-decompose-search-transcript-benchmarks-chart-and-docs.md`)
