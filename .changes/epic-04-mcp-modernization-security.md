---
bump: major
---

Modernize the MCP server onto `McpServer` + Zod schemas, enforce boot-time config and structured JSON `stderr` logging, harden file export and artifact containment, fix transcript/benchmark/chart defects, and remove legacy tools:

- Added `src/config.ts` (`loadConfig` using `node:util` `parseArgs` and strict Zod validation) and `src/logger.ts` (structured single-line JSON `stderr` logger with `normalizeError`, `getErrorMessage`, `isEnoentError`, and `redactPaths`). Declared direct `zod@^4.4.3` dependency matching the lockfile.
- Migrated `src/index.ts` from deprecated low-level `Server` to exported `createChronicleServer(config, deps)` using `McpServer.registerTool`, Zod input schemas with runtime bounds, MCP `ToolAnnotations`, `AbortSignal` / progress token plumbing, and `startupSyncPromise` coordination.
- **Breaking:** Removed legacy tools (`get_session_details`, `get_step_details`, `search_steps`), legacy kill-switch env vars (`CHRONICLE_ENABLE_LEGACY_TOOLS`, `CHRONICLE_PROGRESSIVE_DISCLOSURE_ENABLED`), and dead transitional fields in `src/adapters/types.ts`. Aligned `search_history` defaults to `limit: 5`, `scope: "workspace"`.
- Added `src/output.ts` (`writeConfinedOutput`, `handleOutputWrite`) with symlink-safe `fs.realpathSync` containment, narrowed export roots (removing unrestricted `HOME`/`USERPROFILE` and `APPDATA`), and Chronicle DB directory blocking. Added `wrapMarkdownFence` in `src/presentation.ts`, hardened `get_session_artifacts` (`SAFE_SESSION_ID_RE`, `realpathSync`, `lstatSync`, `.md` allowlist, pre-read `<= 512 KB` limit), and removed the hardcoded personal path in `src/guide.ts`.
- Moved relationship and benchmark markdown formatters into `src/presentation.ts` (breaking the `search/hybrid.ts <-> presentation.ts` type cycle), fixed canonical single-session `turnIndex` slicing and `system_events` rendering in `src/search/transcript.ts`, fixed fallback `simulateCaching` math in `src/search/benchmarks.ts`, eliminated Stored XSS / `innerHTML` sinks in `src/search/chart.ts` with CSP + DOM APIs, and updated `README.md`.
