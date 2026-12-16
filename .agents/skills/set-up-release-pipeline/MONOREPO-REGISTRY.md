# Monorepo Registry Release Topology

For multi-package workspaces publishing interdependent packages to a package registry (e.g., npm, pnpm workspaces).

## Strategy

Use an ecosystem-native dependency-graph release manager (e.g., Changesets via `changesets/action`) with **PR-gated releases** rather than custom fragment scripts.

- **Trigger**: `push` to default branch (`main`).
- **Two-phase flow**:
  1. Pending changeset files -> action opens/updates a Release PR (`chore(release): version packages`) computing cross-package version bumps and internal dependency ranges.
  2. Merging the Release PR -> action builds, tests, and publishes all bumped packages to the registry.

## Decisions to Confirm with User

1. **Versioning groups**: Independent package versions vs `fixed` (all packages share one version) vs `linked`.
2. **Internal dependency updates**: Minimum bump level for internal workspace dependents (`patch` vs `minor`).
3. **Registry authentication**: OIDC Trusted Publishing (`id-token: write`, preferred) vs scoped automation token secret.

## CI & Security Invariants

- Set `concurrency: { group: release-${{ github.ref }}, cancel-in-progress: false }` so in-flight publishes are never canceled mid-run.
- Checkout with `fetch-depth: 0` and `persist-credentials: false`.
- Run full `build` and `test` gates before invoking the publish command.
- Add a PR check verifying user-facing package changes include a `.changeset/*.md` file (or opt-out label).

## `AGENTS.md` Snippet (3-4 lines)

```markdown
## Releases & Changelog
- Every PR changing published packages MUST include a `.changeset/<slug>.md` file (write the markdown file directly; do not hang on interactive TUI prompts).
- Never manually edit package versions or `CHANGELOG.md`; merge the automated Release PR to publish.
```

## Failure Modes & Recovery

| Condition | Action |
| :--- | :--- |
| Interactive CLI (`changeset`) hangs in non-TTY agent shells | Create `.changeset/<slug>.md` directly with valid YAML frontmatter listing exact package names and bump levels. |
| Release PR fails to open due to missing permissions | Grant `contents: write` and `pull-requests: write` in workflow `permissions` and enable GitHub Actions PR creation in repo settings. |
| Partial publish leaves registry and git tags out of sync | Re-run publish only after verifying which versions landed on the registry; never force-push or delete published registry versions. |
