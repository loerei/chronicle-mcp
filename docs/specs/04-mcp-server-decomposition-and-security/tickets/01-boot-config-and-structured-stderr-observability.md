# 01 — Add centralized boot config and structured stderr observability

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Establish a validated startup configuration boundary and a structured JSON `process.stderr` observability utility, eliminating ad-hoc runtime `process.env`/`process.argv` reads in `src/index.ts` and `src/sync.ts` and silent I/O error swallowing.

- [ ] 1. **Create centralized startup configuration boundary**:
  - **Files:** **[NEW]** [`src/config.ts`](file:///d:/Projects/chronicle-mcp/src/config.ts), **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts), **[MODIFY]** [`src/sync.ts`](file:///d:/Projects/chronicle-mcp/src/sync.ts)
  - Parse CLI arguments via `node:util` `parseArgs` (`--auto-sync`) and supported environment variables (`CHRONICLE_AUTO_SYNC`, `CHRONICLE_DB_PATH`, `CHRONICLE_AUTO_SYNC_COOLDOWN_MS`, `CHRONICLE_FORCE_FULL_SYNC`, `CHRONICLE_DISABLE_STAT_CACHE`, `CHRONICLE_EXPORT_DIR`) once at boot through a strict Zod schema into a frozen `AppConfig` object:
    ```ts
    export interface AppConfig {
      readonly autoSync: boolean;
      readonly autoSyncCooldownMs: number;
      readonly dbPath?: string;
      readonly forceFullSync: boolean;
      readonly disableStatCache: boolean;
      readonly exportDir?: string;
    }
    ```
  - Replace runtime `process.env`/`process.argv` reads in `src/index.ts` (lines 35, 39, 49, 788-789) and `src/sync.ts` (lines 247-248) with explicit `AppConfig` / options parameter injection.

- [ ] 2. **Create structured JSON `process.stderr` logger and eliminate silent catch blocks**:
  - **Files:** **[NEW]** [`src/logger.ts`](file:///d:/Projects/chronicle-mcp/src/logger.ts), **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts), **[MODIFY]** [`src/sync.ts`](file:///d:/Projects/chronicle-mcp/src/sync.ts)
  - Implement a lightweight logger writing single-line JSON records (`timestamp`, `level`, `event`, `tool`, `entityId`, `code`, `message`, `cause`, optional `stack`) exclusively to `process.stderr` (never `stdout`, preserving MCP stdio JSON-RPC framing).
  - Safely normalize unknown thrown values (primitives, `null`, `Error` with `.cause` chains) so catch blocks never throw secondary `TypeError`s on `e.message`.
  - Redact raw user prompt titles and full user home paths from error logs (log `sessionId` and basenames only).
  - Replace silent `catch {}` blocks around primary filesystem/JSON/DB reads (retaining legitimate `ENOENT` and idempotent `db.close()` exemptions) with structured stderr warnings.

- [ ] 3. **Add unit tests for config validation and structured stderr logging**:
  - **Files:** **[NEW]** [`src/__tests__/ConfigLogger.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/ConfigLogger.test.ts)
  - Verify CLI flag precedence, env defaults, invalid config fail-fast errors, structured JSON stderr formatting, `Error.cause` serialization, and non-Error throw safety (`throw "boom"`, `throw null`).

## Acceptance Criteria
- [ ] All CLI flags and environment variables are parsed once at bootstrap via `parseArgs` + Zod into an immutable `AppConfig` object.
- [ ] Zero runtime `process.env`/`process.argv` reads remain inside `src/sync.ts` or `src/index.ts` handlers.
- [ ] Every unhandled tool error and non-`ENOENT` I/O failure emits valid single-line JSON to `process.stderr` with `cause` chaining and zero `stdout` writes.
- [ ] Throwing primitive or `null` values inside handlers never causes secondary `TypeError` crashes.
- [ ] Execute automated verification command: `pnpm run check && pnpm run build`.

## Verification Command
```bash
pnpm run check && pnpm run build
```
