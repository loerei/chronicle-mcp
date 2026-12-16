# 01 — Fix broken, flaky, and slow unit tests

## Epic
PRD: Test Harness, CI Matrix, and Release Pipeline

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Repair the verified cross-platform failures, tautological ghost assertions, accidental live ONNX inference, wall-clock flakes, and redundant disk WAL churn across the existing test suite without changing production runtime behavior.

- [x] 1. **Relocate `MockEmbeddingClient` to test doubles and stop live ONNX calls in unit tests**:
  - **Files:** **[NEW]** [src/__tests__/doubles/MockEmbeddingClient.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/doubles/MockEmbeddingClient.ts), **[MODIFY]** [src/__tests__/EmbeddingClient.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/EmbeddingClient.test.ts), **[NEW]** [src/__tests__/integration/TransformersEmbedding.integration.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/integration/TransformersEmbedding.integration.test.ts), **[MODIFY]** [src/__tests__/SessionParser.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SessionParser.test.ts), **[MODIFY]** [src/__tests__/McpTools.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/McpTools.test.ts), **[MODIFY]** [src/__tests__/SearchEngine.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SearchEngine.test.ts)
  - Create a test-only `MockEmbeddingClient` double under `src/__tests__/doubles/MockEmbeddingClient.ts` (keep the existing export in `src/embeddings.ts` untouched until Epic 03 cleans up production modules, or re-export cleanly without breaking existing imports).
  - Move the live `TransformersEmbeddingClient` tests (`Xenova/all-MiniLM-L6-v2` inference) out of `EmbeddingClient.test.ts` into `src/__tests__/integration/TransformersEmbedding.integration.test.ts` so unit tests never require HuggingFace cache or network access.
  - Inject `MockEmbeddingClient` in `beforeEach` and restore the original client in `afterEach` across `SessionParser.test.ts`, `McpTools.test.ts`, and `SearchEngine.test.ts` so zero unit tests trigger ONNX or leak global singleton state across suites.

- [x] 2. **Fix cross-OS path containment test, ghost kill-switch test, and temp-file cleanup**:
  - **Files:** **[MODIFY]** [src/__tests__/McpTools.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/McpTools.test.ts), **[MODIFY]** [src/__tests__/SessionParser.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SessionParser.test.ts)
  - In `McpTools.test.ts`, replace Windows-only `path.join("Z:", "unauthorized", "evil.md")` with an OS-aware absolute path strictly outside `authorizedRoots` (`process.platform === "win32" ? "Z:\\unauthorized\\evil.md" : "/etc/chronicle-unauthorized/evil.md"`), and add explicit `..` traversal assertions.
  - Wrap temp-file creation in `McpTools.test.ts` inside `try/finally` cleanup guards, fix the stale suite description (`"all 7 MCP tool schemas"` -> match actual count), and deduplicate the repeated `"16."` test prefix.
  - In `SessionParser.test.ts`, replace the tautological `CHRONICLE_FORCE_FULL_SYNC` / `CHRONICLE_DISABLE_STAT_CACHE` test (which only asserts `process.env`) with a real behavioral test invoking `syncHistory()` with a stubbed adapter/store verifying that both env vars bypass the stat-cache fast path (`cachedStats` omitted or empty).

- [x] 3. **Eliminate unused disk WAL DB setup and wall-clock flakiness**:
  - **Files:** **[MODIFY]** [src/__tests__/Benchmarking.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/Benchmarking.test.ts), **[MODIFY]** [src/__tests__/SearchStepsToolResults.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SearchStepsToolResults.test.ts), **[MODIFY]** [src/__tests__/Progress.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/Progress.test.ts)
  - Replace per-test disk-backed WAL SQLite DB creation in `Benchmarking.test.ts` and `SearchStepsToolResults.test.ts` with `new SqliteHistoryStore(":memory:")` (only creating temp disk DBs for tests explicitly verifying disk persistence).
  - Replace the brittle `< 5.0 ms` wall-clock performance assertion in `Benchmarking.test.ts` with deterministic behavioral/complexity assertions (e.g., exact step/token counts and bounded operation assertions) so shared CI runners do not flake.
  - Replace the real `setTimeout(..., 200)` wait in `Progress.test.ts` with deterministic fake timers (`mock.timers` / timer mocking) verifying stall watchdog invocation cleanly.

## Acceptance Criteria
- [x] Unit tests execute 100% offline with zero `@huggingface/transformers` model loads and pass identically on Windows and Linux (WSL2 `Ubuntu` verification).
- [x] `McpTools.test.ts` path-containment test fails cleanly (`isError: true`) on both Windows and POSIX without creating directories inside `process.cwd()`.
- [x] `SessionParser.test.ts` kill-switch test invokes production `syncHistory()` and fails if the kill-switch branches are bypassed.
- [x] Total unit test runtime drops below `1,500 ms` (down from `~3,200–4,100 ms`).
- [x] Execute automated verification command: `pnpm test`.

## Verification Command
```bash
pnpm test
```
