# 04 — Decompose search, transcript, benchmarks, chart, presentation, and update README

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
- `02` — Migrate to McpServer with Zod schemas and decommission legacy tools
- `03` — Harden confined output writer, artifact reads, and prompt-injection fences

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Decompose the `search.ts` monolith into cohesive single-secret modules, consolidate presentation formatters and canonical domain types, fix verified transcript/benchmark/chart bugs (including the 29.7s re-tokenization bottleneck and Stored XSS), and update `README.md` to match live reality.

- [ ] 1. **Decompose `search.ts` into dedicated `search`, `transcript`, `benchmarks`, and `chart` modules and unify types/presentation**:
  - **Target Area / Seam:** Query, transcript, benchmark, chart, presentation, and shared type modules (TBD post-`!REC`)
  - Split the 2,209-line `search.ts` monolith into four focused modules:
    - `search` (hybrid/semantic/keyword RRF search returning typed discriminated results instead of `Promise<any>`).
    - `transcript` (turn slicing, detail-level formatting, adapter-based delivery status lookup).
    - `benchmarks` (token & prompt-prefix cache simulation, removing shallow pass-through `getToolUsageStats`).
    - `chart` (self-contained interactive HTML context timeline generator).
  - Move relationship-tree and benchmark-table markdown renderers out of the server entrypoint into the unified `presentation` module, deduplicate `shortId`/`cleanTitle`/cost-savings helpers, remove `snake_case`/`camelCase` property sniffing, and unify the 4 duplicated option/result interfaces into one canonical types module (breaking the `search <-> presentation` type cycle).

- [ ] 2. **Fix `query_transcript` slicing and compact/full rendering bugs**:
  - **Target Area / Seam:** Transcript module (TBD post-`!REC`)
  - Match single-session `turnIndex`, `startTurn`, and `endTurn` against canonical `turn.turnIndex` (keeping sequential unified indexing only for `includeSubtree: true`), fixing empty results when earlier turns are undone.
  - Restrict the `**Executions**:` block in compact mode strictly to `category === "execution"` steps (never emitting `[user]`/`[agent]` rows when `include: ["dialogue"]`).
  - Render `category === "system"` steps (`CHECKPOINT`, `SYSTEM_MESSAGE`) when `include: ["system_events"]` in `full` mode.

- [ ] 3. **Fix benchmark performance (~100x speedup), token/cache math, prefix grouping, and chart Stored XSS**:
  - **Target Area / Seam:** Benchmarks and chart modules (TBD post-`!REC`)
  - Read precomputed per-step token counts (`context_tokens`, `thinking_tokens`, `output_tokens`) persisted by Epics 02/03 instead of re-running BPE tokenization on 67 MB of step payloads at query time (falling back to the shared lazy special-token-safe tokenizer only for legacy un-backfilled rows), and pass already-computed step analyses into chart generation instead of running `analyzeSteps` twice.
  - Fix benchmark math: stop double-counting `thinking` tokens, count only `toolArgs` (not `toolResult` input) toward `estimatedOutputTokens`, avoid counting parallel tool results at the same `stepIndex` as separate model calls, tighten `isCheckpointStep` matching, and fix `i = 0` self-input edge case.
  - Map caller session ID prefixes in `get_session_benchmarks` (`sessionIds` and `groups`) to canonical resolved `session.id` before aggregation so grouped benchmark tables populate accurately for prefix lookups.
  - Fix chart Stored XSS: escape all template interpolations (`&`, `<`, `>`, `"`, `'`), emit a restrictive CSP `<meta>` header, build client-side tooltips strictly with `document.createElement` + `textContent` (zero `tooltip.innerHTML`), delete the redundant 125-line server-side SVG markup that client JS overwrites on load, and auto-disambiguate multi-session `linechart_output` file paths (`_<shortId>.html`).

- [ ] 4. **Update `README.md` to accurately document live tools, packaging, and dependencies**:
  - **Target Area / Seam:** Repository documentation (`README.md`)
  - Replace obsolete legacy tool documentation and Mermaid router with the current 2-layer tools (`query_transcript`, `get_session_relationship`, `get_session_artifacts`, `search_history`, `list_sessions`, `get_tool_usage_stats`, `get_session_benchmarks`, `chronicle_guide`, `sync_history`).
  - Document `npx chronicle-mcp` client configuration, accurate `--auto-sync` cooldown behavior, and truthful dependency footprint (replacing the false "Zero Native Dependencies" claim with accurate explanation of built-in `node:sqlite` + local native `onnxruntime-node` CPU embeddings).

- [ ] 5. **Add regression tests for transcript, benchmark accuracy, chart XSS, and decomposition parity**:
  - **Target Area / Seam:** Transcript, benchmark, chart, and presentation test suites (TBD post-`!REC`)
  - Verify `queryTranscript(turnIndex=2)` succeeds when Turn 1 is undone, compact `dialogue`-only mode emits zero `**Executions**:` lines, and full mode renders `system_events`.
  - Verify benchmark token counts match exact expected output (no thinking double-count, no `toolResult` inflation), reuse persisted step tokens without invoking tokenizer, and aggregate grouped prefixes accurately.
  - Verify malicious `<script>`/`<img onerror=...>` payloads in `sessionId`, `sessionTitle`, `toolName`, and `source` are escaped in generated HTML with zero `innerHTML` usage, and multi-session `linechart_output` writes distinct files.

## Acceptance Criteria
- [ ] Zero type or runtime import cycles exist across `src/`; `search`, `transcript`, `benchmarks`, `chart`, and `presentation` each own one cohesive responsibility.
- [ ] `computeSessionBenchmarks` uses persisted step token counts when present (zero on-the-fly re-tokenization) and computes accurate output/thinking/cache metrics and prefix-grouped summaries.
- [ ] Generated context charts contain zero unescaped untrusted interpolations, zero `innerHTML` sinks, and zero duplicate server-side SVG markup.
- [ ] `README.md` accurately matches all live MCP tools, CLI flags, `npx` install flow, and native ONNX Runtime dependency footprint.
- [ ] Execute automated verification command: `pnpm run check && pnpm run build` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check && pnpm run build
```
