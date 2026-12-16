# 03 — Add InMemoryTransport MCP protocol contract test harness

## Epic
PRD: Test Harness, CI Matrix, and Release Pipeline

## Status
planned

## Blocked by
- `02` — Migrate to Vitest coverage, Biome, and fail-fast package scripts

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Add an end-to-end JSON-RPC contract test suite using `@modelcontextprotocol/sdk`'s official `Client` and `InMemoryTransport` so every MCP tool, schema, progress notification, and error envelope is verified over the wire before Epics 02–04 refactor storage, adapters, and server internals.

- [ ] 1. **Create `InMemoryTransport` MCP client/server test harness**:
  - **Files:** **[NEW]** [src/__tests__/McpProtocolContract.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/McpProtocolContract.test.ts)
  - Connect an MCP `Client` (`@modelcontextprotocol/sdk/client/index.js`) to the live chronicle `Server` over `InMemoryTransport.createLinkedPair()` (`@modelcontextprotocol/sdk/inMemory.js`), backed by an isolated `SqliteHistoryStore(":memory:")` and `MockEmbeddingClient`.
  - Exercise and assert wire-level contracts for:
    - `client.listTools()`: verifies all active default tool names (`chronicle_guide`, `sync_history`, `list_sessions`, `query_transcript`, `get_session_relationship`, `get_session_artifacts`, `search_history`, `get_tool_usage_stats`, `get_session_benchmarks`), required properties, and absence of legacy tools by default.
    - `client.callTool(...)` for every primary tool with golden fixture data (multi-turn session with steps, errors, subagent child, and artifacts), asserting response structure, `isError` flags, and compact/full formatting parity.
    - `_meta.progressToken` wiring: sends a `tools/call` with `_meta: { progressToken: "tok-1" }` and verifies progress notification delivery without throwing or hanging timers.
    - Unknown tool name and invalid/missing session ID error envelopes (`isError: true` or structured JSON-RPC error without crashing the transport).
  - Properly close both client and transport in `afterEach`.

## Acceptance Criteria
- [ ] `McpProtocolContract.test.ts` verifies `listTools`, all 9 default tools via `callTool`, `_meta.progressToken`, and error envelopes strictly through the MCP `Client` + `InMemoryTransport` seam.
- [ ] Zero real filesystem mutations to `~/.config/chronicle-mcp` or live ONNX model loads occur during execution.
- [ ] Execute automated verification command: `pnpm run test:unit`.

## Verification Command
```bash
pnpm run test:unit
```
