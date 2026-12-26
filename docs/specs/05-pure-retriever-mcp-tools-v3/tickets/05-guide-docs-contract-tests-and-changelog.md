# 05 — Guide, docs, contract tests, and major changelog fragment

## Epic
PRD: Pure-Retriever MCP Tool Architecture v3

## Status
done

## Blocked by
- `04` — Decompose `src/index.ts` into 8 tools, `instructions`, and 4 MCP resources

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Synchronize `src/guide.ts`, `AGENTS.md`, and `README.md` with the live v3 surface, add exhaustive protocol and pure-retriever contract tests (including `tools/list` byte budget), and add the required major changelog fragment.

- [x] 1. **Rewrite `src/guide.ts` from live v3 contracts**:
  - **Files:** **[MODIFY]** [`src/guide.ts`](file:///d:/Projects/chronicle-mcp/src/guide.ts), **[MODIFY]** [`src/config.ts`](file:///d:/Projects/chronicle-mcp/src/config.ts), **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts)
  - Read version dynamically from `package.json` by exporting a single shared `readPackageVersion()` helper from leaf module `src/config.ts` (using `fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8")` as in `src/index.ts:74-86`; do **not** use a static JSON import because `tsconfig.json` does not set `resolveJsonModule: true`) and reusing it in both `src/index.ts` and `src/guide.ts` instead of hardcoding `"2.0.0"`.
  - Focus content on multi-tool workflow recipes, the 4 orthogonal axes (`Select`, `Slice`, `Include / Project`, `Budget`), and recovery rules for the 8 tools + 4 resources (adding `steps` / `sessions` topics if helpful while preserving canonical topics `general`, `search`, `artifacts`, `subagents`, `benchmarks`, `debug_errors`, `all`).
  - Remove all drifted statements (missing `output` tools, dead `order` alias, `"compact"` format value, hardcoded `limit` bounds, implementation buzzwords like `zero-copy`/`RRF k=60`).
- [x] 2. **Synchronize `AGENTS.md` and `README.md`**:
  - **Files:** **[MODIFY]** [`AGENTS.md`](file:///d:/Projects/chronicle-mcp/AGENTS.md), **[MODIFY]** [`README.md`](file:///d:/Projects/chronicle-mcp/README.md)
  - Update tool matrices, parameter examples (`timeRange: { start, end }`, `maxFieldChars: 0`, `maxTotalChars`, `inspect_session`, `query_steps`, `sync_history({ force: false })`, `scope: "all"` default, `--guide-tool`), and MCP resource URIs.
- [x] 3. **Expand protocol and end-to-end pure-retriever contract tests**:
  - **Files:** **[MODIFY]** [`src/__tests__/McpProtocolContract.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/McpProtocolContract.test.ts), **[MODIFY]** [`src/__tests__/Guide.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/Guide.test.ts), **[MODIFY]** [`src/__tests__/search.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/search.test.ts), **[MODIFY]** [`src/__tests__/McpTools.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/McpTools.test.ts), **[MODIFY]** [`src/__tests__/SecurityHardening.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/SecurityHardening.test.ts)
  - Expand `McpProtocolContract.test.ts` (already migrated to the 8-tool / 4-resource surface in Ticket `04` Step 4) to assert `additionalProperties: false` on every `inputSchema`, `outputSchema` present exclusively on `sync_history`, `ServerOptions.instructions` non-empty and concise, `resources/list` and `resources/read` working for all 4 resources, dynamic `package.json` version matching on both `chronicle://guide/{topic}` and the opt-in `chronicle_guide` tool (`enableGuideTool=true`), and security checks on `chronicle://sessions/{id}/artifacts/{filename}`.
  - Update `Guide.test.ts` with v3 prose, dynamic `package.json` version, and zero-drifted-alias assertions.
  - Migrate `src/__tests__/search.test.ts`:
    - At lines `253-260`, replace hardcoded `parsed.version === "2.0.0"` with `readPackageVersion()` from `../config.js`, and replace stale v2 assertions (`"2-layer turn & step exploration"`, `"flowchart TD"`) with assertions matching the v3 8-tool / 4-resource / 4-axis guide structure.
    - Keep lines `170-183` aligned with `SearchHistoryResponse` (`hitsC.results.length === 1`, `hitsNone.results.length === 0`).
  - Update `src/__tests__/McpTools.test.ts` (surviving `handleChronicleGuide()` version/content check migrated from `lines 609-620` after Ticket `04` removed `handleCallToolRequest` and moved `chronicle_guide` dispatch to `createChronicleServer` + `InMemoryTransport` with `enableGuideTool: true`, PLUS `lines 862-867` legacy v2 heading assertions `"Progressive Disclosure Recipes"` / `"Session ID Prefix Resolution"` / `"Parameter Bounds & Validation"` / `"Empty State Protocols"`): replace `parsedGuide.version === "2.0.0"` with `readPackageVersion()` from `../config.js`, and replace `"2-layer turn & step exploration"` and legacy v2 heading assertions at `:862-867` with assertions matching the rewritten v3 8-tool / 4-resource / 4-axis guide content.
  - Update `src/__tests__/SecurityHardening.test.ts` (`lines 339-344`, `handleChronicleGuide()` privacy check): keep the zero-personal-path assertion (`not.toMatch(/sayus/i)`) intact and verify/align the sanitized-path recipe check (`<workspace>/.scratch/full_transcript.md`) against the rewritten v3 `src/guide.ts`.
  - Strip Zod v4 safe-int sentinel bounds (`maximum: 9007199254740991`, `minimum: -9007199254740991`) and `"$schema"` URIs from serialized `tools/list` JSON Schema output (`inputSchema` and `outputSchema`) via `installCompactToolsListHandler` / `stripJsonSchemaNoise` in `src/tools/register.ts` while preserving runtime Zod validation, `sync_history.outputSchema`, `descriptions`, and `annotations`.
  - Assert `tools/list` serialized byte size via `Buffer.byteLength(JSON.stringify(tools), "utf-8")` is `<= 16_500` (re-baselined from `<= 12_872`: pre-strip `17,933 B`, post-strip `16,138 B`, vs `16,090 B` v2 baseline due to `sync_history.outputSchema`, `annotations`, and `query_steps`) and assert zero `"9007199254740991"`, `"-9007199254740991"`, or `"$schema"` in wire output.
  - Assert end-to-end rejection of legacy aliases (`order`, `dialogueDetailLevel`, `linechart_output`, nested `filter`/`toolFilter`, `onlyUserPrompts: true` in `hybrid`/`semantic`, conflicting flags, unknown keys), `AMBIGUOUS_SESSION_ID`, `SESSION_NOT_FOUND`, `maxFieldChars=0` unlimited retrieval, `maxTotalChars` continuation hint, `query_steps` + `groupBy`, `inspect_session` 4 views including `>512 KB` artifact line slicing, `query_transcript` `dialogue`/`executions`/`startStep`/`endStep`/`matchText`, `get_tool_usage_stats` markdown thrashing table + `topN`, and `get_session_benchmarks` JSON/subtree/tokenSource/`chartOutput` failure.
- [x] 4. **Add major release changelog fragment**:
  - **Files:** **[NEW]** [`.changes/epic-05-pure-retriever-mcp-tools-v3.md`](file:///d:/Projects/chronicle-mcp/.changes/epic-05-pure-retriever-mcp-tools-v3.md)
  - Frontmatter `bump: major` summarizing breaking tool/schema/default changes (`inspect_session`, `query_steps`, `instructions` + resources + `--guide-tool`, orthogonal retrieval axes, `camelCase` JSON, `timeRange` object, `sync_history` always registered with `force: false` and `outputSchema`, removed silent caps and aliases).

## Acceptance Criteria
- [x] `src/guide.ts` reports `package.json` version dynamically via a shared `readPackageVersion()` helper in `src/config.ts` (without static JSON import / `resolveJsonModule`) and matches all 8 tools, 4 resources, `output` support, and defaults with zero drifted aliases.
- [x] `AGENTS.md` and `README.md` match the v3 tool surface, resources, `--guide-tool`, and default semantics.
- [x] `McpProtocolContract.test.ts`, `Guide.test.ts`, `search.test.ts` (`:253-260` using `readPackageVersion()` and v3 guide assertions, `:170-183` aligned with `SearchHistoryResponse`), `McpTools.test.ts` (surviving `handleChronicleGuide()` check from `:609-620` using `readPackageVersion()`, plus `:862-867` updated for v3 guide headings), and `SecurityHardening.test.ts` (`:339-344` preserving zero-personal-path and sanitized-path recipe checks against v3 `src/guide.ts`) verify Draft-7 `additionalProperties: false`, 8-tool / 4-resource surface, `--guide-tool` toggle + dynamic `package.json` version on both resource and opt-in tool, `sync_history` `outputSchema`, and pure-retriever end-to-end contracts (including `Buffer.byteLength(JSON.stringify(tools), "utf-8") <= 16_500`, pre-strip `17,933 B` -> post-strip `16,138 B` vs `16,090 B` v2 baseline, with Zod safe-int sentinels and `"$schema"` stripped on the wire).
- [x] `.changes/epic-05-pure-retriever-mcp-tools-v3.md` passes `pnpm run verify:changes`.
- [x] Execute automated verification command: `pnpm run check && pnpm run build && pnpm run verify:changes`.

## Verification Command
```bash
pnpm run check && pnpm run build && pnpm run verify:changes
```
