# 02 — Migrate to McpServer with Zod schemas and decommission legacy tools

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
- `01` — Add centralized boot config and structured stderr observability

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Replace the deprecated low-level `Server` and hand-written JSON schemas in `src/index.ts` with a dependency-injected `McpServer` + Zod factory, wire `transport.onclose` cleanup alongside existing `SIGINT`/`SIGTERM` hooks (`src/index.ts:1918-1919`), align tool defaults with schemas, and permanently remove broken legacy tools and dead code.

- [ ] 1. **Migrate MCP server entrypoint to `createChronicleServer(config, deps)` using `McpServer` + Zod**:
  - **Files:** **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts)
  - Replace deprecated `Server` (and remove both `// NOSONAR` suppressions at lines 6 and 108) with `@modelcontextprotocol/sdk`'s high-level `McpServer` and `server.registerTool(...)` inside an exported `createChronicleServer(config, deps)` factory (zero import-time server construction or global singleton pulls).
  - Express every tool input schema in Zod with explicit runtime bounds (`minimum`/`maximum` on `limit`, `offset`, `lastTurns`, `maxResultChars`, `maxSnippetChars`, `maxDepth`; non-empty string array for `sessionIds`), eliminating manual argument clamping, duplicated `try/catch` boilerplate, and `args: any` casts.
  - Attach official MCP `ToolAnnotations` (`readOnlyHint`, `idempotentHint`, `openWorldHint`) to every tool.
  - Propagate `extra.signal` (`AbortSignal`) and `extra._meta?.progressToken` into sync and query workflows, and align `search_history` defaults (`limit: 5`, `scope: "workspace"`) and `sync_history({ force?: boolean })` with their schemas and `AGENTS.md`.
  - Resolve server version dynamically from `package.json`.

- [ ] 2. **Wire `transport.onclose` teardown and startup sync coordination**:
  - **Files:** **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts)
  - Attach `transport.onclose` cleanup calling `closeStore()` alongside the existing `SIGINT`/`SIGTERM` handlers (`src/index.ts:1918-1919`).
  - Ensure early read requests arriving during startup sync coordinate cleanly without racing partial writes or swallowing errors.

- [ ] 3. **Decommission legacy tools, feature-flag toggles, and dead code**:
  - **Files:** **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts), **[MODIFY]** [`src/adapters/types.ts`](file:///d:/Projects/chronicle-mcp/src/adapters/types.ts), **[MODIFY]** [`src/search/hybrid.ts`](file:///d:/Projects/chronicle-mcp/src/search/hybrid.ts), **[MODIFY]** [`src/search.ts`](file:///d:/Projects/chronicle-mcp/src/search.ts)
  - Remove deprecated legacy tools (`get_session_details`, `get_step_details`, `search_steps`), `--enable-legacy-tools` / `CHRONICLE_ENABLE_LEGACY_TOOLS`, `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED`, transitional legacy fields on domain types, and verified zero-caller dead symbols.

- [ ] 4. **Update `InMemoryTransport` MCP contract tests for Zod validation and `ToolAnnotations`**:
  - **Files:** **[MODIFY]** [`src/__tests__/McpProtocolContract.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/McpProtocolContract.test.ts), **[MODIFY]** [`src/__tests__/McpTools.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/McpTools.test.ts)
  - Verify `createChronicleServer(config, deps)` works cleanly in parallel tests with zero global state; verify invalid parameter types/out-of-bounds values fail fast with structured validation errors; verify `ToolAnnotations`, `search_history` defaults, and `sync_history({ force })`.

## Acceptance Criteria
- [ ] Zero references to deprecated `Server`, `// NOSONAR` suppressions, manual JSON Schema tool definitions, legacy tool handlers, or `CHRONICLE_ENABLE_LEGACY_TOOLS` remain.
- [ ] Every MCP tool validates ingress via Zod with explicit bounds and declares accurate `ToolAnnotations`.
- [ ] `createChronicleServer(config, deps)` requires zero global mutable singletons and cleanly closes storage on `transport.onclose`, `SIGINT`, and `SIGTERM`.
- [ ] Execute automated verification command: `pnpm run check && pnpm run build`.

## Verification Command
```bash
pnpm run check && pnpm run build
```
