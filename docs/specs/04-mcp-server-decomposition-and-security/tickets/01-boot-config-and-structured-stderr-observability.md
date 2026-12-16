# 01 — Add centralized boot config and structured stderr observability

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Establish a validated startup configuration boundary and a structured JSON `process.stderr` observability utility, eliminating ad-hoc runtime env/argv reads and silent I/O error swallowing.

- [ ] 1. **Create centralized startup configuration boundary**:
  - **Target Area / Seam:** Startup configuration module (TBD post-`!REC`)
  - Parse all CLI arguments via `node:util` `parseArgs` (`--auto-sync`, etc.) and all supported environment variables (`CHRONICLE_AUTO_SYNC`, `CHRONICLE_DB_PATH`, `CHRONICLE_AUTO_SYNC_COOLDOWN_MS`, `CHRONICLE_FORCE_FULL_SYNC`, `CHRONICLE_DISABLE_STAT_CACHE`, `CHRONICLE_EXPORT_DIR`, etc.) once at boot through a strict Zod schema into a frozen `AppConfig` object.
  - Eliminate dynamic runtime `process.env`/`process.argv` polling inside handlers and domain modules, passing `AppConfig` explicitly via dependency injection.

- [ ] 2. **Create structured JSON `process.stderr` logger and eliminate silent catch blocks**:
  - **Target Area / Seam:** Shared logging utility & adapter/handler catch boundaries (TBD post-`!REC`)
  - Implement a lightweight logger writing single-line JSON records (`timestamp`, `level`, `event`, `tool`, `entityId`, `code`, `message`, `cause`, optional `stack`) exclusively to `process.stderr` (never `stdout`, preserving MCP stdio JSON-RPC framing).
  - Safely normalize unknown thrown values (primitives, `null`, `Error` with `.cause` chains) so catch blocks never throw secondary `TypeError`s on `e.message`.
  - Redact raw user prompt titles and full user home paths from error logs (log `sessionId` and basenames only).
  - Replace silent `catch {}` blocks around primary filesystem/JSON/DB reads across adapters and tool handlers (retaining legitimate `ENOENT` and idempotent `db.close()` exemptions) with structured stderr warnings.

- [ ] 3. **Add unit tests for config validation and structured stderr logging**:
  - **Target Area / Seam:** Config & observability unit test suite (TBD post-`!REC`)
  - Verify CLI flag precedence, env defaults, invalid config fail-fast errors, structured JSON stderr formatting, `Error.cause` serialization, and non-Error throw safety (`throw "boom"`, `throw null`).

## Acceptance Criteria
- [ ] All CLI flags and environment variables are parsed once at bootstrap via `parseArgs` + Zod into an immutable config object.
- [ ] Every unhandled tool error and non-`ENOENT` I/O failure emits valid single-line JSON to `process.stderr` with `cause` chaining and zero `stdout` writes.
- [ ] Throwing primitive or `null` values inside handlers never causes secondary `TypeError` crashes.
- [ ] Execute automated verification command: `pnpm run check` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check
```
