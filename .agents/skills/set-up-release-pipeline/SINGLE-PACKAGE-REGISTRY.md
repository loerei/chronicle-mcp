# Single-Package Registry Release Topology

For single libraries, CLIs, or servers published to a package registry (e.g., PyPI, npm, crates.io).

## Strategy

Choose between two lightweight versioning triggers:

| Condition | Choice |
| :--- | :--- |
| Custom versioning (`CalVer`, custom rules), editorial changelog, or unified cross-repo workflow | **Fragment folder (`.changes/`) + local/CI bump script + `v*` tag push** |
| Strictly SemVer + Conventional Commits + auto-generated flat `CHANGELOG.md` | **`release-please`** (automated Release PR -> tag -> publish) |

## CI & Supply-Chain Invariants

1. **Split Build and Publish Jobs**:
   - `test-and-build` job: `permissions: { contents: read }`. Runs test suite, builds distribution artifacts (`wheel`/sdist, tarball, crate), smoke-tests the built artifact in isolation (e.g., CLI `--version` from the built wheel/tarball), and uploads `dist/` artifact.
   - `publish` job: `needs: [test-and-build]`. Protected by a dedicated GitHub Environment (e.g., `pypi`, `npm`), downloads `dist/`, and publishes via **OIDC Trusted Publishing** (`permissions: { id-token: write }`) with zero long-lived API tokens.
2. **Tag-to-Manifest Parity Gate**: Before building on `push: tags: ['v*']`, assert that `GITHUB_REF_NAME == v<manifest_version>`. Exit `1` immediately on mismatch.
3. **`workflow_dispatch` Safety**: If `workflow_dispatch` is enabled, either accept an explicit `tag` input or skip the `refs/tags/v` assertion when running a dry-run on a branch so manual runs do not fail unexpectedly.
4. **GitHub Release Parity**: Optionally create a GitHub Release for the tag using the extracted `CHANGELOG.md` section so users browsing GitHub see release notes alongside the registry package.
5. **PR Gate (Fragment Mode)**: Fail PRs modifying tracked source directories when no `.changes/*.md` file is added and no `skip-changelog` label is present.

## `AGENTS.md` Snippet (Fragment Mode, 3-4 lines)

```markdown
## Releases & Changelog
- Every PR modifying package code or public behavior MUST add `.changes/<slug>.md` with frontmatter `bump: patch | minor | major` (skip only with `skip-changelog`).
- Never bump manifest version manually during feature work; run the release bump script and push tag `v<version>` to trigger CI publish.
```

## Failure Modes & Recovery

| Condition | Action |
| :--- | :--- |
| Tag does not match manifest version | Abort before build; fix manifest version or re-tag the correct commit. |
| Built artifact fails isolated smoke test | Abort before publish; inspect packaging include/exclude rules and missing runtime dependencies. |
| OIDC publish rejected by registry | Verify Trusted Publisher repository, workflow filename, and GitHub Environment name match registry settings exactly. |
