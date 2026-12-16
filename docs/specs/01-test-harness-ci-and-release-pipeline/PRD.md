# PRD: Test Harness, CI Matrix, and Release Pipeline

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `7556ad5f9e08075c080042d521b6931fa467fa2e`

## Problem Statement

The current test, build, and CI setup blocks safe refactoring across `chronicle-mcp`:
1. **Cross-OS CI failure and flaky/tautological unit tests:** `src/__tests__/McpTools.test.ts` constructs Windows-only `path.join("Z:", "unauthorized", "evil.md")`, which resolves inside `process.cwd()` on Linux (`ubuntu-latest`) and fails path-containment assertions. `src/__tests__/SessionParser.test.ts` contains a tautological kill-switch test that only asserts `process.env` against itself without invoking production code. Three unit test suites (`EmbeddingClient.test.ts`, `SessionParser.test.ts`, `McpTools.test.ts`) silently run real ONNX model inference against HuggingFace Hub cache, while `Benchmarking.test.ts` and `SearchStepsToolResults.test.ts` waste ~3.5s (80%+ of suite duration) creating and tearing down unused disk-backed WAL SQLite databases.
2. **Broken coverage reporting and hardcoded test manifest:** `package.json` hardcodes 12 compiled `dist/__tests__/*.test.js` paths (silently ignoring newly added test files), mixes `npm run build` inside a `pnpm` repository (causing double compilation in CI), and runs `scripts/fix-lcov.js` which renames `dist/*.js` paths to `src/*.ts` without source-map remapping (shifting line numbers). Meanwhile, `sonar-project.properties` sets `sonar.coverage.exclusions=**/*`, disabling coverage completely.
3. **Zero MCP protocol contract coverage and missing release automation:** No test connects an MCP `Client` via `InMemoryTransport` to verify JSON-RPC `tools/list`, `tools/call`, `_meta.progressToken`, or error framing. The repo lacks a linter/formatter, cross-OS CI matrix, npm packaging fields (`bin`, `files`, `engines`, `packageManager`), and an automated release pipeline, while `.npmrc` carries deprecated `shamefully-hoist=true` and tracked root files (`run_sync.js`, `.cursorrules`) are stale.

## Solution

Establish a fast, deterministic, cross-OS verification and release foundation before touching core storage, ingestion, or MCP server internals:
1. Repair broken, tautological, flaky, and slow unit tests; isolate live ONNX smoke tests into an opt-in `test:integration` suite; relocate `MockEmbeddingClient` to test doubles.
2. Migrate test execution and coverage to Vitest + `@vitest/coverage-v8` with accurate TypeScript source-mapped LCOV, remove `scripts/fix-lcov.js` and `sonar.coverage.exclusions=**/*`, adopt Biome for linting/formatting, clean up stale root files (`run_sync.js`, `.cursorrules`, `.npmrc`), and enforce a fail-fast `package.json` script hierarchy (`typecheck`, `lint`, `test:unit`, `test:coverage`, `check`, `clean`, `build`) with npm packaging metadata (`bin`, `files`, `engines`, `packageManager`).
3. Add an `InMemoryTransport` MCP JSON-RPC contract test suite exercising the live server transport boundary so Epics 02–04 have a zero-regression behavioral oracle.
4. Configure a cross-OS GitHub Actions CI matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`) and a single-package registry release pipeline (`.changes/*.md` fragments + PR changelog gate + deterministic SemVer bump script + `v*` tag publish via npm OIDC Trusted Publishing and GitHub Releases).

## User Stories

1. As a maintainer, I want unit tests to run deterministically in under 1 second offline on Windows, macOS, and Linux, so that refactors catch regressions immediately without network or OS flakes.
2. As a maintainer, I want accurate TypeScript coverage in SonarCloud, automated linting/typechecking, and an `InMemoryTransport` MCP protocol suite, so that protocol and edge-case regressions fail CI before merge.
3. As a user, I want `chronicle-mcp` packaged with `bin`, `files`, `engines`, and automated SemVer releases, so that I can run `npx chronicle-mcp` cleanly without cloning or manually building the repo.

## Implementation Decisions

- **Test runner & coverage:** Adopt `vitest` + `@vitest/coverage-v8` (`vitest.config.ts`) running directly against `src/__tests__/**/*.test.ts` with `test:unit` excluding `src/__tests__/integration/**/*.test.ts` and `test:integration` running real ONNX model smoke tests explicitly. Emit accurate source-mapped `coverage/lcov.info` directly to SonarCloud and delete `scripts/fix-lcov.js`.
- **Linting & formatting:** Adopt `@biomejs/biome` (`biome.json`) with read-only `pnpm run lint` (`biome check src`) in CI and mutating `pnpm run lint:fix` (`biome check --write src`) locally.
- **Fail-fast script taxonomy (`package.json`):** Standardize on `pnpm` everywhere (`packageManager: "pnpm@12.27.0"` or pinned repo version, `engines: { "node": ">=22.13.0" }`):
  - `typecheck`: `tsc --noEmit`
  - `lint` / `lint:fix`: `biome check src` / `biome check --write src`
  - `test:unit`: `vitest run`
  - `test:integration`: `vitest run --config vitest.integration.config.ts` (or tagged integration glob)
  - `test`: `pnpm run test:unit`
  - `test:coverage`: `vitest run --coverage`
  - `check`: `pnpm run typecheck && pnpm run lint && pnpm run test:unit`
  - `clean`: `node scripts/clean.mjs` (cross-platform removal of `dist/`, `coverage/`, `tsconfig.tsbuildinfo`)
  - `build`: `pnpm run check && tsc`
- **Packaging metadata (`package.json`):** Add `"bin": { "chronicle-mcp": "dist/index.js" }` (with `#!/usr/bin/env node` shebang at line 1 of `src/index.ts`), `"files": ["dist", "README.md", "LICENSE"]`, `"license": "MIT"`, and remove `.npmrc` (`shamefully-hoist=true`).
- **Release topology (`SINGLE-PACKAGE-REGISTRY.md`):**
  - Versioning rule: SemVer via `.changes/<short-slug>.md` fragments (`bump: patch | minor | major`) + deterministic `scripts/release-bump.mjs` computing `max` bump, updating `package.json` + `CHANGELOG.md`, and deleting consumed fragments.
  - Distribution target: npm registry via OIDC Trusted Publishing (`environment: npm`, `permissions: { id-token: write }`) + GitHub Releases.
  - Changelog mode: Net-diff fragment-based `CHANGELOG.md` with dedicated `docs/release-policy.md` and a 3-line `## Releases & Changelog` rule appended to `AGENTS.md`.
  - CI workflows:
    - `.github/workflows/ci.yml`: multi-OS matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`) running `pnpm run check` + `pnpm run build` + `npm pack` isolated smoke test, plus PR changelog fragment gate (requires `.changes/*.md` when tracked source files change unless `skip-changelog` label is set).
    - `.github/workflows/sonarcloud.yml`: single build/coverage pass (`pnpm run test:coverage` + `pnpm run typecheck`), removing redundant double compilation.
    - `.github/workflows/release.yml`: triggered on `push: tags: ['v*']` (plus `workflow_dispatch` with `dry_run`), split `test-and-build` (tag-to-manifest parity gate `GITHUB_REF_NAME == v<version>` + isolated tarball smoke test) -> `publish` (OIDC npm publish + `gh release create` using extracted `CHANGELOG.md` notes).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Replace `node --test` + `scripts/fix-lcov.js` with Vitest + `@vitest/coverage-v8` and remove `sonar.coverage.exclusions=**/*` so SonarCloud measures real TypeScript coverage.
- **`INTENTIONALLY_CHANGED`**: Delete stale root utilities (`run_sync.js`, `.cursorrules`, `.npmrc`, `scripts/fix-lcov.js`) that carry deprecated config or obsolete legacy tool instructions.
- **`INTENTIONALLY_CHANGED`**: Move real ONNX `TransformersEmbeddingClient` inference tests from default unit tests into explicit `pnpm run test:integration` so unit tests run offline and deterministically.
- **`INTENTIONALLY_CHANGED`**: Add `package.json` `bin`, `files`, `engines`, `packageManager`, `CHANGELOG.md`, `.changes/`, `docs/release-policy.md`, and 3-line `AGENTS.md` release snippet.

## Testing Decisions

- Keep every existing behavioral assertion across all 12 test files intact while migrating test runner primitives (`node:test` -> Vitest or `vitest` equivalents) and eliminating flaky wall-clock waits and unused disk DB churn.
- Test the live MCP server through `@modelcontextprotocol/sdk/inMemory.js` (`InMemoryTransport`) paired with an official MCP `Client` instance — exercising the true transport seam rather than reaching into private handlers.
- Verify release packaging via an isolated `npm pack` -> temp-dir `npm install <tarball>` -> stdio initialize handshake smoke test in CI.

## Out of Scope

- Refactoring `src/db.ts`, `src/search.ts`, `src/index.ts`, or `src/adapters/SessionParser.ts` architecture (covered in Epics 02–04).
- Deleting `InMemoryHistoryStore` (covered in Epic 02 Ticket 04).
- Rewriting `README.md` tool documentation (covered in Epic 04 after legacy tools are decommissioned).

## Tickets

- `01` — Fix broken, flaky, and slow unit tests (`tickets/01-fix-broken-and-flaky-unit-tests.md`)
- `02` — Migrate to Vitest coverage, Biome, and fail-fast package scripts (`tickets/02-migrate-to-vitest-coverage-and-biome.md`)
- `03` — Add InMemoryTransport MCP protocol contract test harness (`tickets/03-add-mcp-protocol-contract-test-harness.md`)
- `04` — Configure cross-OS CI matrix and OIDC release pipeline (`tickets/04-configure-cross-os-ci-and-release-pipeline.md`)
