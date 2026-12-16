# 02 — Migrate to McpServer with Zod schemas and decommission legacy tools

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
- `01` — Add centralized boot config and structured stderr observability

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Replace the deprecated low-level `Server` and 675 lines of hand-written JSON schemas with a dependency-injected `McpServer` + Zod factory, wire clean process teardown, align tool defaults with schemas, and permanently remove broken legacy tools and dead code.

- [ ] 1. **Migrate MCP server entrypoint to `createChronicleServer(config, deps)` using `McpServer` + Zod**:
  - **Target Area / Seam:** MCP server entrypoint and tool registration seam (TBD post-`!REC`)
  - Replace deprecated `Server` (and remove both `// NOSONAR` suppressions) with `@modelcontextprotocol/sdk`'s high-level `McpServer` and `server.registerTool(...)` inside an exported `createChronicleServer(config, deps)` factory (zero import-time server construction or global singleton pulls).
  - Express every tool input schema in Zod with explicit runtime bounds (`minimum`/`maximum` on `limit`, `offset`, `lastTurns`, `maxResultChars`, `maxSnippetChars`, `maxDepth`; non-empty string array for `sessionIds`), eliminating manual argument clamping, duplicated `try/catch` boilerplate, and `args: any` casts.
  - Attach official MCP `ToolAnnotations` (`readOnlyHint`, `idempotentHint`, `openWorldHint`) to every tool so MCP hosts can safely auto-approve read-only history queries.
  - Propagate `extra.signal` (`AbortSignal`) and `extra._meta?.progressToken` into sync and query workflows, and align `search_history` defaults (`limit: 5`, `scope: "workspace"`) and `sync_history({ force?: boolean })` with their schemas and `AGENTS.md`.
  - Resolve server version dynamically from `package.json` (fixing `"1.0.0"` vs `"2.0.0"` version drift with `guide.ts`).

- [ ] 2. **Wire graceful process teardown and startup sync coordination**:
  - **Target Area / Seam:** Process bootstrap & transport lifecycle seam (TBD post-`!REC`)
  - Register `SIGINT`, `SIGTERM`, and `transport.onclose` cleanup handlers calling `store.close()` (triggering Epic 02's `PRAGMA optimize` + WAL checkpoint).
  - Ensure early read requests arriving during startup sync coordinate cleanly without racing partial writes or swallowing errors.

- [ ] 3. **Decommission legacy tools, feature-flag toggles, and dead code**:
  - **Target Area / Seam:** Entrypoint, domain types, and query layers (TBD post-`!REC`)
  - Remove deprecated legacy tools (`get_session_details`, `get_step_details`, `search_steps`), `--enable-legacy-tools` / `CHRONICLE_ENABLE_LEGACY_TOOLS`, `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED`, transitional legacy fields on domain types, and verified zero-caller dead symbols (`incrementToolStats`, `dotProduct`, unused parameters).

- [ ] 4. **Update `InMemoryTransport` MCP contract tests for Zod validation and `ToolAnnotations`**:
  - **Target Area / Seam:** MCP protocol contract test suite (TBD post-`!REC`)
  - Verify `createChronicleServer(config, deps)` works cleanly in parallel tests with zero global state; verify invalid parameter types/out-of-bounds values (e.g., `sessionIds: "abc"`, `maxResultChars: 999999999`) fail fast with structured validation errors; verify `ToolAnnotations`, `search_history` defaults, and `sync_history({ force })`.

## Acceptance Criteria
- [ ] Zero references to deprecated `Server`, `// NOSONAR` suppressions, manual JSON Schema tool definitions, legacy tool handlers, or `CHRONICLE_ENABLE_LEGACY_TOOLS` remain.
- [ ] Every MCP tool validates ingress via Zod with explicit bounds and declares accurate `ToolAnnotations`.
- [ ] `createChronicleServer(config, deps)` requires zero global mutable singletons and cleanly closes storage on `SIGINT`/`SIGTERM`/transport close.
- [ ] Execute automated verification command: `pnpm run check` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check
```
