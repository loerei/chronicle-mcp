# 04 — Configure cross-OS CI matrix and OIDC release pipeline

## Epic
PRD: Test Harness, CI Matrix, and Release Pipeline

## Status
planned

## Blocked by
- `02` — Migrate to Vitest coverage, Biome, and fail-fast package scripts

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Implement cross-OS CI verification and the `SINGLE-PACKAGE-REGISTRY.md` release pipeline using `.changes/*.md` fragments, a deterministic SemVer bump script, isolated tarball smoke testing, and npm OIDC Trusted Publishing.

- [ ] 1. **Add deterministic changelog fragment bump script and release policy**:
  - **Files:** **[NEW]** [scripts/release-bump.mjs](file:///d:/Projects/chronicle-mcp/scripts/release-bump.mjs), **[NEW]** [scripts/verify-changelog-fragment.mjs](file:///d:/Projects/chronicle-mcp/scripts/verify-changelog-fragment.mjs), **[NEW]** [docs/release-policy.md](file:///d:/Projects/chronicle-mcp/docs/release-policy.md), **[NEW]** [CHANGELOG.md](file:///d:/Projects/chronicle-mcp/CHANGELOG.md), **[NEW]** [.changes/.gitkeep](file:///d:/Projects/chronicle-mcp/.changes/.gitkeep), **[MODIFY]** [AGENTS.md](file:///d:/Projects/chronicle-mcp/AGENTS.md), **[MODIFY]** [package.json](file:///d:/Projects/chronicle-mcp/package.json)
  - `scripts/release-bump.mjs`: Reads all `.changes/*.md` files (ignoring `.gitkeep`), parses YAML frontmatter `bump: patch | minor | major`, deterministically computes the next SemVer version (`max` bump) from `package.json`, prepends a formatted release section to `CHANGELOG.md`, updates `package.json`, and deletes consumed fragments. Supports `--dry-run` and exits `1` if zero fragments exist or frontmatter is invalid.
  - `scripts/verify-changelog-fragment.mjs`: Validates that every `.changes/*.md` file has valid frontmatter (`bump: patch | minor | major`) and a non-empty summary body.
  - `docs/release-policy.md`: Documents net-diff changelog rules (collapse superseded unreleased changes; drop fixes for unreleased regressions), release bump steps, and npm OIDC Trusted Publisher settings.
  - Append a 3-line `## Releases & Changelog` section to `AGENTS.md` (linking `docs/release-policy.md` once; never inlining full changelog formatting specs).
  - Add `"release:bump": "node scripts/release-bump.mjs"` and `"verify:changes": "node scripts/verify-changelog-fragment.mjs"` scripts to `package.json`.

- [ ] 2. **Add cross-OS CI workflow and update SonarCloud workflow**:
  - **Files:** **[NEW]** [.github/workflows/ci.yml](file:///d:/Projects/chronicle-mcp/.github/workflows/ci.yml), **[MODIFY]** [.github/workflows/sonarcloud.yml](file:///d:/Projects/chronicle-mcp/.github/workflows/sonarcloud.yml)
  - `.github/workflows/ci.yml`:
    - Runs on `push` (`main`) and `pull_request`.
    - `test` job: matrix over `os: [ubuntu-latest, windows-latest, macos-latest]` and `node-version: [22, 24]` using `pnpm/action-setup` reading `packageManager` from `package.json`, running `pnpm install --frozen-lockfile`, `pnpm run check`, `pnpm run build`, and an isolated `npm pack` smoke test installing the packed tarball into a temp directory and verifying `chronicle-mcp` executes a minimal stdio MCP `initialize` handshake cleanly.
    - `changelog-gate` job (PRs only): fails if tracked source files (`src/**`, `package.json`) changed without adding/modifying a `.changes/*.md` file (unless the PR carries the `skip-changelog` label) and runs `pnpm run verify:changes`.
  - `.github/workflows/sonarcloud.yml`: Remove redundant double compilation (`pnpm build` followed by `npm run build` inside `test:coverage`); align `pnpm` setup with `packageManager`, run `pnpm run typecheck`, `pnpm run lint`, `pnpm run test:coverage`, then `SonarSource/sonarqube-scan-action@v5`.

- [ ] 3. **Add split build-and-publish npm OIDC release workflow**:
  - **Files:** **[NEW]** [.github/workflows/release.yml](file:///d:/Projects/chronicle-mcp/.github/workflows/release.yml)
  - Triggers on `push: tags: ['v*']` and `workflow_dispatch` (with `dry_run` boolean input).
  - `test-and-build` job (`permissions: { contents: read }`):
    - Tag-to-manifest parity gate (skipped only on `workflow_dispatch` dry-run without a `refs/tags/v*` ref): asserts `GITHUB_REF_NAME == v<package.json version>`, exiting `1` on mismatch.
    - Runs `pnpm install --frozen-lockfile`, `pnpm run build`, `pnpm pack`, isolated tarball smoke test, and uploads tarball artifact.
  - `publish` job (`needs: [test-and-build]`, `if: startsWith(github.ref, 'refs/tags/v')`, `environment: npm`, `permissions: { id-token: write, contents: write }`):
    - Downloads tarball, publishes via `npm publish --provenance --access public` using OIDC Trusted Publishing (zero `NPM_TOKEN` secret), and creates/updates the GitHub Release using the matching section extracted from `CHANGELOG.md`.

- [ ] 4. **Add unit tests for release scripts**:
  - **Files:** **[NEW]** [src/__tests__/ReleaseScripts.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/ReleaseScripts.test.ts)
  - Tests `release-bump.mjs` deterministic SemVer math (`patch`, `minor`, `major` precedence, `--dry-run` no-mutation, invalid frontmatter exit code `1`) and `verify-changelog-fragment.mjs` inside isolated temp directories.

## Acceptance Criteria
- [ ] `scripts/release-bump.mjs` deterministically computes SemVer `max` bump, updates `package.json` + `CHANGELOG.md`, deletes consumed fragments, and exits `1` on invalid/missing fragments.
- [ ] `.github/workflows/ci.yml`, `.github/workflows/sonarcloud.yml`, and `.github/workflows/release.yml` have valid YAML syntax and enforce tag-to-manifest parity, isolated tarball smoke testing, PR changelog gating, and OIDC Trusted Publishing.
- [ ] `AGENTS.md` addition is strictly 3–4 lines linking `docs/release-policy.md`.
- [ ] Execute automated verification command: `pnpm run check && pnpm run verify:changes && pnpm run build`.

## Verification Command
```bash
pnpm run check && pnpm run verify:changes && pnpm run build
```
