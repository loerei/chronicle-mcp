# Release Policy

`chronicle-mcp` is published as a single npm package using SemVer (`X.Y.Z`), fragment-based changelogs under `.changes/`, and automated GitHub Actions publishing via npm OIDC Trusted Publishing.

## Fragment Contract

Every PR modifying tracked source files (`src/**` or `package.json`) must include a fragment file at `.changes/<short-slug>.md` (unless the PR carries the `skip-changelog` label):

```markdown
---
bump: patch
---
Brief summary of the user-facing change.
```

- Allowed `bump` values: `patch`, `minor`, `major`.
- Summary body must be non-empty.
- Validate pending fragments locally with `pnpm run verify:changes`.

## Net-Diff Changelog Rules

`CHANGELOG.md` records only the net delta between consecutive releases (`prev_release -> next_release`):

- **Collapse superseded work:** If an unreleased PR adds feature A and a later unreleased PR replaces A with B before release, edit or delete the earlier `.changes/*.md` fragment so the release notes report only B.
- **Drop unreleased regression fixes:** If a PR fixes a bug introduced by another unreleased PR in the same cycle, update the original fragment (or use `skip-changelog`) instead of adding a standalone bugfix entry.
- **Never edit `CHANGELOG.md` or `package.json` versions manually in feature PRs.**

## Performing a Release

1. Ensure `main` is clean and all pending fragments pass validation:
   ```bash
   pnpm run verify:changes
   ```
2. Preview the computed SemVer bump without modifying files:
   ```bash
   pnpm run release:bump -- --dry-run
   ```
3. Apply the version bump, update `CHANGELOG.md`, and remove consumed fragments:
   ```bash
   pnpm run release:bump
   ```
4. Verify the full build and commit the release preparation:
   ```bash
   pnpm run build
   git add package.json CHANGELOG.md .changes/
   git commit -m "chore(release): v<version>"
   git tag v<version>
   git push origin main --follow-tags
   ```

Pushing tag `v<version>` triggers `.github/workflows/release.yml`, which verifies tag-to-manifest parity, runs the build and isolated tarball smoke test, publishes to npm via OIDC Trusted Publishing, and creates the corresponding GitHub Release from `CHANGELOG.md`.

## npm OIDC Trusted Publishing Settings

Configure the Trusted Publisher in npm package settings (`chronicle-mcp`) to match `.github/workflows/release.yml` exactly:

- **Provider:** GitHub Actions
- **Repository:** `<owner>/chronicle-mcp`
- **Workflow filename:** `release.yml`
- **Environment name:** `npm`

No long-lived `NPM_TOKEN` secret is required or permitted.

## Failure Recovery

| Condition | Action |
| :--- | :--- |
| Tag does not match `package.json` version | Abort before build; fix manifest version or re-tag the correct commit. |
| Tarball smoke test fails | Abort before publish; inspect `package.json` `files`/`bin` and runtime dependencies. |
| OIDC publish rejected by npm | Verify Trusted Publisher repository, workflow filename (`release.yml`), and GitHub Environment (`npm`). |
