# PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `7556ad5f9e08075c080042d521b6931fa467fa2e`
- **Upstream Prerequisite:** `02-storage-engine-and-schema-v2`, `03-ingestion-adapters-and-embeddings`

## Problem Statement

Auditing the MCP entrypoint (`src/index.ts`: 2,077 lines), query/benchmark monolith (`src/search.ts`: 2,209 lines), presentation layer (`src/presentation.ts`), and guide (`src/guide.ts`) uncovered critical security vulnerabilities, severe query-time latency and accuracy bugs, deprecated SDK usage, and pervasive architectural tangling:
1. **Critical security vulnerabilities (empirically reproduced):**
   - `query_transcript(output=...)` executes its own `fs.mkdirSync` + `fs.writeFileSync` bypassing `handleOutputWrite` containment checks completely (arbitrary file write anywhere on disk).
   - `handleOutputWrite` uses `path.resolve` without `fs.realpathSync` (empirically bypassed via Windows directory junction/symlink), authorizes all of `HOME`/`USERPROFILE` and `APPDATA` (exposing `~/.ssh`, `~/.bashrc`, and Chronicle's own `history.db`), has a broken `isDir` catch block that creates extensionless files for non-existent directories, writes non-atomically without Windows `EBUSY` retries, and `queryTranscript` export failures return without `isError: true`.
   - `get_session_artifacts` accepts `sessionId: "../..."` without validating containment inside `brainDir` and follows symlinks to leak arbitrary non-`.md` files (e.g., `.env`), plus reads the entire file into memory *before* checking the `512 KB` limit.
   - Exported HTML context charts interpolate untrusted `sessionId`, `sessionTitle`, `toolName`, and `source` directly into HTML and `tooltip.innerHTML` (Stored XSS).
   - Untrusted historical tool results and artifacts are wrapped in fixed triple-backtick fences allowing indirect prompt injection breakout, and `src/guide.ts` leaks a hardcoded personal Windows path (`C:/Users/sayus/...`).
2. **Severe benchmark latency & calculation bugs and transcript rendering defects:**
   - `computeSessionBenchmarks` takes **29.7–31.6 seconds** on the largest real session (98% spent re-running `js-tiktoken` on 21.5k steps) and **~59 seconds** when `linechart_output` runs `analyzeSteps` a second time, plus overwrites a single `linechart_output` file across multiple sessions.
   - Benchmark math double-counts `thinking` tokens, misclassifies `toolResult` (model input) as model output (~7x inflation), matches any `system` step containing `"CHECKPOINT"`, and breaks grouped aggregation when callers pass documented 6–8 char session ID prefixes.
   - `queryTranscript` indexes single-session `turnIndex` by array position instead of `turn.turnIndex` (returning empty when earlier turns are undone), prints spurious `[user]`/`[agent]` entries under `**Executions**:` in compact mode, and drops `system` steps in full mode.
   - `search_history` defaults (`limit: 10`, `scope: "all"`) contradict its declared schema (`limit: 5`, `scope: "workspace"`), and `sync_history` ignores `force` arguments contrary to `AGENTS.md`.
3. **Deprecated MCP SDK usage, monolith accretion, and broken observability:**
   - `src/index.ts` uses deprecated low-level `Server` (`// NOSONAR`), 675 lines of untyped hand-written JSON Schema, manual `switch` routing, 56 `any` casts, zero runtime input validation, runtime `process.env`/`process.argv` polling, and zero `SIGINT`/`SIGTERM` DB teardown.
   - Broken legacy tools (`get_session_details`, `get_step_details`, `search_steps`, which silently drop parameters) and transitional flags/fields bloat 4 core files.
   - `src/search.ts` bundles RRF search, transcript formatting, disk writing, BPE benchmarking, and a 913-line HTML chart (whose server-side SVG is overwritten immediately on page load by duplicate client JS); markdown formatters are scattered across 3 files with a `search.ts <-> presentation.ts` type cycle and 4 duplicated interfaces.
   - Catch blocks write unstructured plain text to `stderr` (contradicting `guide.ts`'s structured JSON contract), crash on non-object throws, leak raw prompt titles, and silently swallow I/O errors. `README.md` still documents removed legacy tools and falsely claims "Zero Native Dependencies".

## Solution

Modernize the MCP transport, decompose `index.ts` and `search.ts` into deep single-secret modules, close every security vulnerability, fix benchmark/transcript accuracy and latency, and synchronize docs:
1. **Boot Config & Structured Stderr Observability:** Parse all CLI flags (`node:util` `parseArgs`) and environment variables once at startup via Zod into an immutable `AppConfig`. Introduce a lightweight structured JSON `process.stderr` logger with `cause` chaining, safe unknown-error normalization, and no raw prompt leaks, replacing silent I/O `catch` blocks.
2. **Official `McpServer` + Zod Migration & Legacy Decommission:** Build a `createChronicleServer(config, deps)` factory using `@modelcontextprotocol/sdk`'s `McpServer.registerTool` with Zod schemas (strict `minimum`/`maximum` bounds), `ToolAnnotations` (`readOnlyHint`, `idempotentHint`, `openWorldHint`), `extra.signal` (`AbortSignal`), and `extra._meta?.progressToken`. Wire `SIGINT`/`SIGTERM`/`transport.onclose` clean DB shutdown. Decommission broken legacy tools (`get_session_details`, `get_step_details`, `search_steps`), legacy toggle flags, transitional `types.ts` fields, and verified dead code (`incrementToolStats`, `dotProduct`, etc.). Align `search_history` defaults and `sync_history({ force })` with their schemas.
3. **Security Hardening (Output Writer, Artifacts, Prompt Fences, Guide):** Consolidate all file exports through one atomic, symlink-safe (`fs.realpathSync`), Windows `EBUSY`-retrying confined output writer with narrowed authorized roots (workspace `cwd`, `os.tmpdir()`, configured export dir — excluding unrestricted `HOME`/`APPDATA` and Chronicle's DB dir) and fixed non-existent directory detection. Harden `get_session_artifacts` with strict `sessionId` validation, `realpathSync` containment inside `brainDir`, symlink rejection, and bounded `fd.readSync` (`<= 512 KB`). Dynamically lengthen markdown code fences around untrusted tool/artifact outputs and strip hardcoded personal paths from `guide.ts`.
4. **Domain Decomposition, Accurate Fast Benchmarks, XSS-Free Charts & Docs Sync:** Split `search.ts` into cohesive `search`, `transcript`, `benchmarks`, and `chart` modules; consolidate all markdown formatters into `presentation` and unify the 4 duplicated type interfaces (breaking the type cycle). Use Epic 02/03's persisted per-step token counts in benchmarks (~100x faster: 29.7s -> ~0.3s), fix thinking double-counting / `toolResult`-as-output / prefix group matching, fix `queryTranscript` `turnIndex` and compact/full rendering, fix chart Stored XSS (HTML escaping + DOM `textContent`) + drop dead server-side SVG pass + disambiguate multi-session chart filenames, and rewrite `README.md` accurately.

## User Stories

1. As a security-conscious developer connecting Chronicle MCP to autonomous agents, I want strict path containment (symlink-safe), bounded artifact reads, XSS-free exported charts, and breakout-safe markdown fences so indirect prompt injection cannot read/overwrite arbitrary files or execute scripts.
2. As an agent querying transcripts, search results, or benchmarks, I want accurate token/cache metrics in sub-second latency, schema-matched defaults, and clean error reporting.
3. As a maintainer, I want a thin `McpServer` + Zod entrypoint delegating to single-responsibility modules with full `InMemoryTransport` contract test coverage and accurate `README.md` documentation.

## Implementation Decisions

- **Boot Config Membrane:** Single startup `loadConfig(argv, env)` module using `node:util` `parseArgs` + Zod schema; zero runtime `process.env`/`process.argv` reads inside domain handlers.
- **MCP SDK Modernization:** Use `McpServer.registerTool(name, { description, inputSchema, annotations }, handler)` with Zod (`zod@4` already installed) as the single source of truth for JSON Schema generation, runtime validation, bounds (`limit`, `offset`, `lastTurns`, `maxResultChars`, `maxSnippetChars`, `maxDepth`), and typed handler args. Remove both `// NOSONAR` deprecation suppressions.
- **Breaking Decommissioning (Authorized):** Permanently remove legacy tools (`get_session_details`, `get_step_details`, `search_steps`), `--enable-legacy-tools` / `CHRONICLE_ENABLE_LEGACY_TOOLS`, `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED`, transitional `types.ts` legacy fields, and dead symbols.
- **Confined Atomic Output Seam:** Single utility staging `.tmp` in `path.dirname(targetPath)` (preventing `EXDEV`), unlinking `.tmp` on failure, retrying transient Windows `EBUSY`/`EPERM`, resolving nearest existing ancestor via `fs.realpathSync` against narrowed authorized roots, and logging structured errors to `stderr` while returning `isError: true`.
- **Single-Pass XSS-Safe Chart Rendering:** Remove the redundant 125-line server-side SVG markup (overwritten on load by client JS), escape all template interpolations (`&`, `<`, `>`, `"`, `'`), add a restrictive `<meta http-equiv="Content-Security-Policy">` header, and build tooltips via `document.createElement` + `textContent` (zero `innerHTML`).

## Upstream Assumptions

- Epic 01 (`01-test-harness-ci-and-release-pipeline`) provides Vitest, Biome, fail-fast `pnpm run check`, and the `InMemoryTransport` MCP contract test harness.
- Epic 02 (`02-storage-engine-and-schema-v2`) provides metadata-only `getSession`, `SqliteHistoryStore`, persisted per-step token columns (`context_tokens`, `thinking_tokens`, `output_tokens`), and pure DB `getSessionRelationship` accepting optional inbox enrichment.
- Epic 03 (`03-ingestion-adapters-and-embeddings`) provides the extracted `sync` orchestrator, shared lazy special-token-safe tokenizer utility, and extended `HistoryAdapter` capability methods (inbox, delivery status, artifact paths, session links).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Breaking removal of deprecated legacy tools (`get_session_details`, `get_step_details`, `search_steps`) and feature-flag toggles (`--enable-legacy-tools`, `CHRONICLE_ENABLE_LEGACY_TOOLS`, `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED`).
- **`INTENTIONALLY_CHANGED`**: Narrow authorized roots for `output` file exports to workspace `cwd`, `os.tmpdir()`, and configured export/brain directories (removing unrestricted `HOME`/`USERPROFILE` and `APPDATA` write access and rejecting symlink/junction escapes).
- **`INTENTIONALLY_CHANGED`**: `search_history` defaults aligned to declared schema (`limit: 5`, `scope: "workspace"`); `sync_history` accepts optional `force?: boolean` matching `AGENTS.md`.
- **`INTENTIONALLY_CHANGED`**: `get_session_benchmarks` output token and cache hit numbers will decrease accurately on sessions previously inflated by thinking double-counting and `toolResult`-as-output misattribution.
- **`INTENTIONALLY_CHANGED`**: Multi-session `linechart_output` file paths auto-disambiguate with `_<shortId>.html` instead of overwriting one file.
- **`INTENTIONALLY_CHANGED`**: `README.md` rewritten to document actual 2-layer tools, `npx chronicle-mcp`, and real native ONNX Runtime dependency footprint (removing the false "Zero Native Dependencies" claim).

## Testing Decisions

- Extend the `InMemoryTransport` MCP contract suite (Epic 01) to cover Zod schema validation rejection on malformed inputs, `ToolAnnotations`, `AbortSignal` cancellation, and structured error envelopes.
- Add dedicated security regression tests covering `query_transcript(output)` confinement, symlink/junction escape rejection, `get_session_artifacts` `../` traversal & symlink escape & `>512 KB` bounded read, chart HTML/script XSS escaping, and markdown code-fence breakout escaping.
- Verify benchmark math accuracy, persisted-token fast path (zero re-tokenization when step tokens exist), prefix-based group aggregation, and `query_transcript` `turnIndex`/compact/full edge cases.

## Out of Scope

- Changing SQLite schema or vector indexing algorithms (Epic 02).
- Changing Antigravity/Cursor log parsing or ONNX embedding batching (Epic 03).
- Rust/native binary rewrite (explicitly deferred until >500k turns or zero-Node distribution trigger).

## Tickets

- `01` — Add centralized boot config and structured stderr observability (`tickets/01-boot-config-and-structured-stderr-observability.md`)
- `02` — Migrate to McpServer with Zod schemas and decommission legacy tools (`tickets/02-migrate-to-mcpserver-zod-and-decommission-legacy.md`)
- `03` — Harden confined output writer, artifact reads, and prompt-injection fences (`tickets/03-security-hardening-output-writer-artifacts-and-fences.md`)
- `04` — Decompose search, transcript, benchmarks, chart, presentation, and update README (`tickets/04-decompose-search-transcript-benchmarks-chart-and-docs.md`)
