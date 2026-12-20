# 04 — Finish presentation consolidation, transcript/benchmark/chart fixes, and README update

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
- `02` — Migrate to McpServer with Zod schemas and decommission legacy tools
- `03` — Harden confined output writer, artifact reads, and prompt-injection fences

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Complete the remaining cleanup after [PR #52](https://github.com/loerei/chronicle-mcp/pull/52) (exact usage metrics in `computeExactUsageMetrics`) and [PR #53](https://github.com/loerei/chronicle-mcp/pull/53) (split of `src/search.ts` into `src/search/{hybrid,transcript,benchmarks,chart}.ts`): consolidate presentation formatters, fix verified transcript/benchmark/chart bugs (including chart Stored XSS), and update `README.md`.

- [ ] 1. **Consolidate markdown formatters into `src/presentation.ts` and break import cycles**:
  - **Files:** **[MODIFY]** [`src/presentation.ts`](file:///d:/Projects/chronicle-mcp/src/presentation.ts), **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts), **[MODIFY]** [`src/search/hybrid.ts`](file:///d:/Projects/chronicle-mcp/src/search/hybrid.ts), **[MODIFY]** [`src/search/benchmarks.ts`](file:///d:/Projects/chronicle-mcp/src/search/benchmarks.ts)
  - Move relationship-tree and benchmark-table markdown renderers out of `src/index.ts` into `src/presentation.ts`.
  - Deduplicate `shortId`/`cleanTitle`/cost-savings helpers, remove `snake_case`/`camelCase` property sniffing, and break the `search/hybrid.ts <-> presentation.ts` type cycle.

- [ ] 2. **Fix `queryTranscript` slicing and compact/full rendering bugs**:
  - **Files:** **[MODIFY]** [`src/search/transcript.ts`](file:///d:/Projects/chronicle-mcp/src/search/transcript.ts)
  - Match single-session `turnIndex`, `startTurn`, and `endTurn` against canonical `turn.turnIndex` (keeping sequential unified indexing only for `includeSubtree: true`), fixing empty results when earlier turns are undone.
  - Restrict the `**Executions**:` block in compact mode strictly to `category === "execution"` steps (never emitting `[user]`/`[agent]` rows when `include: ["dialogue"]`).
  - Render `category === "system"` steps (`CHECKPOINT`, `SYSTEM_MESSAGE`) when `include: ["system_events"]` in `full` mode.

- [ ] 3. **Fix fallback benchmark math, prefix group aggregation, and chart Stored XSS**:
  - **Files:** **[MODIFY]** [`src/search/benchmarks.ts`](file:///d:/Projects/chronicle-mcp/src/search/benchmarks.ts), **[MODIFY]** [`src/search/chart.ts`](file:///d:/Projects/chronicle-mcp/src/search/chart.ts), **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts)
  - Keep `computeExactUsageMetrics` (landed in PR #52) for `tokenSource === "exact"` steps; fix the `simulateCaching` fallback for un-backfilled sessions: stop double-counting `thinking` tokens, count only `toolArgs` (not `toolResult` input) toward `estimatedOutputTokens`, avoid counting parallel tool results at the same `stepIndex` as separate model calls, tighten `isCheckpointStep`, and fix `i = 0` self-input edge case.
  - Map caller session ID prefixes in `get_session_benchmarks` (`sessionIds` and `groups`) to canonical resolved `session.id` before aggregation.
  - Fix chart Stored XSS in `src/search/chart.ts`: escape all template interpolations (`&`, `<`, `>`, `"`, `'`), emit a restrictive CSP `<meta>` header, build client-side tooltips/layers strictly with `document.createElement` + `textContent` (removing `innerHTML` sinks at lines 678, 756-760, 816), remove redundant server-side SVG markup overwritten on load, and auto-disambiguate multi-session `linechart_output` file paths (`_<shortId>.html`).

- [ ] 4. **Update `README.md` to accurately document live tools, packaging, and dependencies**:
  - **Files:** **[MODIFY]** [`README.md`](file:///d:/Projects/chronicle-mcp/README.md)
  - Replace obsolete legacy tool documentation (`get_session_details`, `get_step_details`, `search_steps`) and Mermaid router with the live 2-layer tools.
  - Document `npx chronicle-mcp` client configuration, accurate `--auto-sync` cooldown behavior, and truthful dependency footprint (replacing `"Zero Native Dependencies"` at line 22 with built-in `node:sqlite` + local native `onnxruntime-node` CPU embeddings).

- [ ] 5. **Add regression tests for transcript, fallback benchmark accuracy, chart XSS, and presentation parity**:
  - **Files:** **[MODIFY]** [`src/__tests__/QueryTranscript.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/QueryTranscript.test.ts), **[MODIFY]** [`src/__tests__/Benchmarking.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/Benchmarking.test.ts), **[MODIFY]** [`src/__tests__/Presentation.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/Presentation.test.ts)
  - Verify `queryTranscript(turnIndex=2)` succeeds when Turn 1 is undone, compact `dialogue`-only mode emits zero `**Executions**:` lines, and full mode renders `system_events`.
  - Verify fallback benchmark math (no thinking double-count, no `toolResult` inflation) and prefix-grouped aggregation.
  - Verify malicious `<script>`/`<img onerror=...>` payloads in `sessionId`, `sessionTitle`, `toolName`, and `source` are escaped in generated HTML with zero `innerHTML` usage, and multi-session `linechart_output` writes distinct files.

## Acceptance Criteria
- [ ] Zero type or runtime import cycles exist across `src/`; `src/presentation.ts` owns relationship/benchmark markdown rendering.
- [ ] Fallback `simulateCaching` metrics match exact expected output (no thinking double-count, no `toolResult` inflation) and prefix-grouped summaries resolve canonical IDs.
- [ ] Generated context charts in `src/search/chart.ts` contain zero unescaped untrusted interpolations, zero `innerHTML` sinks, and zero duplicate server-side SVG markup.
- [ ] `README.md` accurately matches all live MCP tools, CLI flags, `npx` install flow, and native ONNX Runtime dependency footprint.
- [ ] Execute automated verification command: `pnpm run check && pnpm run build`.

## Verification Command
```bash
pnpm run check && pnpm run build
```
