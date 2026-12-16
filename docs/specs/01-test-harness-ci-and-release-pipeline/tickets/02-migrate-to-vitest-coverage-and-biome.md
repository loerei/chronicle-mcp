# 02 — Migrate to Vitest coverage, Biome, and fail-fast package scripts

## Epic
PRD: Test Harness, CI Matrix, and Release Pipeline

## Status
planned

## Blocked by
- `01` — Fix broken, flaky, and slow unit tests

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Replace the hardcoded `node --test` file list, line-shifting `scripts/fix-lcov.js`, and unlinted build scripts with Vitest + `@vitest/coverage-v8`, Biome, fail-fast `pnpm` scripts, and npm packaging metadata.

- [x] 1. **Configure Vitest + `@vitest/coverage-v8` and fix SonarCloud coverage**:
  - **Files:** **[NEW]** [vitest.config.ts](file:///d:/Projects/chronicle-mcp/vitest.config.ts), **[NEW]** [vitest.integration.config.ts](file:///d:/Projects/chronicle-mcp/vitest.integration.config.ts), **[MODIFY]** [sonar-project.properties](file:///d:/Projects/chronicle-mcp/sonar-project.properties), **[DELETE]** [scripts/fix-lcov.js](file:///d:/Projects/chronicle-mcp/scripts/fix-lcov.js), **[MODIFY]** [src/__tests__/Benchmarking.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/Benchmarking.test.ts), **[MODIFY]** [src/__tests__/EmbeddingClient.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/EmbeddingClient.test.ts), **[MODIFY]** [src/__tests__/Guide.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/Guide.test.ts), **[MODIFY]** [src/__tests__/HistoryStore.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/HistoryStore.test.ts), **[MODIFY]** [src/__tests__/McpTools.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/McpTools.test.ts), **[MODIFY]** [src/__tests__/Presentation.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/Presentation.test.ts), **[MODIFY]** [src/__tests__/Progress.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/Progress.test.ts), **[MODIFY]** [src/__tests__/QueryTranscript.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/QueryTranscript.test.ts), **[MODIFY]** [src/__tests__/search.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/search.test.ts), **[MODIFY]** [src/__tests__/SearchEngine.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SearchEngine.test.ts), **[MODIFY]** [src/__tests__/SearchStepsToolResults.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SearchStepsToolResults.test.ts), **[MODIFY]** [src/__tests__/SessionParser.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SessionParser.test.ts)
  - Add `vitest` and `@vitest/coverage-v8` as `devDependencies`. Configure `vitest.config.ts` to discover `src/__tests__/**/*.test.ts` (excluding `src/__tests__/integration/**`), output `coverage/lcov.info` using V8 provider with accurate TypeScript source-map coordinates, and run in Node environment.
  - Migrate test runner imports (`node:test` -> `vitest` `describe`, `it`, `beforeEach`, `afterEach`, `vi`) preserving all existing test cases and assertions 1-to-1.
  - Remove `sonar.coverage.exclusions=**/*` from `sonar-project.properties` and delete `scripts/fix-lcov.js` (Replaces: [scripts/fix-lcov.js](file:///d:/Projects/chronicle-mcp/scripts/fix-lcov.js)).

- [x] 2. **Add Biome linting/formatting and cross-platform clean script**:
  - **Files:** **[NEW]** [biome.json](file:///d:/Projects/chronicle-mcp/biome.json), **[NEW]** [scripts/clean.mjs](file:///d:/Projects/chronicle-mcp/scripts/clean.mjs), **[DELETE]** [run_sync.js](file:///d:/Projects/chronicle-mcp/run_sync.js), **[DELETE]** [.cursorrules](file:///d:/Projects/chronicle-mcp/.cursorrules), **[DELETE]** [.npmrc](file:///d:/Projects/chronicle-mcp/.npmrc)
  - Add `@biomejs/biome` to `devDependencies` with `biome.json` configured for TypeScript ESM (2-space indent, double quotes, strict unused-import/variable errors, relaxed `noExplicitAny` warning until Epics 02–04 clear remaining `any` casts).
  - Add cross-platform `scripts/clean.mjs` removing `dist`, `coverage`, and `tsconfig.tsbuildinfo`.
  - Delete stale `run_sync.js`, obsolete `.cursorrules`, and deprecated `.npmrc` (`shamefully-hoist=true`), verifying zero phantom dependency failures under strict pnpm hoisting.

- [x] 3. **Update `package.json` fail-fast scripts, `bin` shebang, and packaging metadata**:
  - **Files:** **[MODIFY]** [package.json](file:///d:/Projects/chronicle-mcp/package.json), **[MODIFY]** [src/index.ts](file:///d:/Projects/chronicle-mcp/src/index.ts), **[MODIFY]** [tsconfig.json](file:///d:/Projects/chronicle-mcp/tsconfig.json)
  - Add `#!/usr/bin/env node` at line 1 of `src/index.ts` and enable `"sourceMap": true` in `tsconfig.json`.
  - Update `package.json` with:
    - `"engines": { "node": ">=22.13.0" }`
    - `"packageManager": "pnpm@12.27.0"` (matching lockfile/CI)
    - `"license": "MIT"`
    - `"bin": { "chronicle-mcp": "dist/index.js" }`
    - `"files": ["dist", "README.md", "LICENSE"]`
    - Fail-fast scripts using `pnpm` (never `npm`): `typecheck`, `lint`, `lint:fix`, `test:unit`, `test:integration`, `test`, `test:coverage`, `check`, `clean`, `build` (`pnpm run check && tsc`), `build:fast` (`tsc`), `start`.

## Acceptance Criteria
- [x] `pnpm run check` executes `typecheck`, `lint`, and `test:unit` in fail-fast order with zero errors and auto-discovers all unit tests under `src/__tests__/`.
- [x] `pnpm run test:coverage` writes `coverage/lcov.info` with `SF:src/...` paths and verified TypeScript line numbers (no `scripts/fix-lcov.js` post-processing, and `sonar.coverage.exclusions=**/*` removed).
- [x] `pnpm pack --dry-run` includes only `dist/`, `README.md`, `LICENSE`, and `package.json` (zero `src/`, `.agents/`, `scripts/`, or `benchmark-logs/` leakage).
- [x] `pnpm install --frozen-lockfile` succeeds cleanly without `.npmrc` `shamefully-hoist` warnings.
- [x] Execute automated verification command: `pnpm run check && pnpm run test:coverage && pnpm run build`.

## Verification Command
```bash
pnpm run check && pnpm run test:coverage && pnpm run build
```
