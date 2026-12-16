---
name: set-up-release-pipeline
description: Use when configuring repository versioning strategies, changelog fragments, or automated release CI pipelines.
---

# Set Up Release Pipeline

Configure repository versioning, changelog capture, `AGENTS.md` release rules, and CI release workflows by matching the repository's release topology.

## Directives

1. **Approval Gate**: MUST present the proposed versioning strategy, release topology, CI workflows, `AGENTS.md` snippet, and optional changelog spec path, then STOP and wait for explicit user confirmation before creating or editing any file (unless the user explicitly instructed immediate execution).
2. **Topology-First Routing**: Classify by **publishable release targets**, NOT directory layout (internal/private workspace packages that are never published are not release targets). Load ONLY the subdoc(s) matching actual publishable targets; NEVER force one release tool across incompatible topologies.
3. **Deterministic Version Math**: Next-version computation (`SemVer`, `CalVer`, or custom) MUST run in a deterministic script or release tool, never via manual LLM calculation from git history.
4. **Minimal `AGENTS.md` Footprint**: Add at most 3-5 lines to repo `AGENTS.md` covering only day-to-day PR rules (fragment path, frontmatter schema, trigger condition). NEVER inline full `CHANGELOG.md` formatting guides or release runbooks into `AGENTS.md`; place editorial changelog specs in a dedicated file (e.g. `docs/release-policy.md`) and link it once.
5. **PR Gate Enforcement**: Fragment-based setups MUST include a CI check that fails PRs modifying tracked source files without a fragment file or an explicit opt-out label (e.g. `skip-changelog`).
6. **Net-Diff Changelog**: Changelogs MUST report only the net delta (`prev_release -> next_release`), never unreleased intermediate churn (collapse superseded work: `Add A` + `Replace A with B` -> `Add B`; drop fixes for regressions caused by unreleased PRs in the same cycle).
   - *Editorial mode*: Place this rule in the dedicated changelog spec (e.g. `docs/release-policy.md`), not in `AGENTS.md`.
   - *Auto-append / Changesets mode*: Add 1 clause in repo `AGENTS.md` instructing PRs that supersede or fix an unreleased change to update or delete the existing pending fragment/changeset instead of adding a new one.

## Topology Routing

| Condition | Action |
| :--- | :--- |
| Multi-package workspace publishing interdependent packages to a registry | Read [MONOREPO-REGISTRY.md](MONOREPO-REGISTRY.md) |
| Single package publishing to a package registry (PyPI, npm, crates.io, etc.) | Read [SINGLE-PACKAGE-REGISTRY.md](SINGLE-PACKAGE-REGISTRY.md) |
| App or CLI publishing multi-OS binaries/installers to GitHub Releases | Read [MULTI-OS-BINARY.md](MULTI-OS-BINARY.md) |
| Multiple independent release targets (e.g., registry packages + app binary) | Load each matching subdoc; isolate channels (separate tag namespaces/triggers, cross-ignore paths/packages, independent version numbers) |
| Repository does not match any row above | Ask the user for the 3 required inputs below before proposing a plan |

## Required Inputs (Confirm or Ask)

Resolve these 3 inputs before drafting the plan (ask the user for any that cannot be inferred from the repo):

1. **Versioning rule**: `SemVer`, `CalVer` (with exact format, e.g. `YYYY.MM.patch`), or custom scheme.
2. **Distribution target**: Target registry, GitHub Releases, or internal artifact store.
3. **Changelog mode**: Auto-appended flat entries from fragments/commits, or editorial/multi-tier changelog synthesized at release time (requires a separate spec file outside `AGENTS.md`).

## Fragment Pattern Contract

Use for single-package and multi-OS topologies unless the user selects Conventional Commits (`release-please`) or a monorepo tool:

- **Fragment file**: `.changes/<short-slug>.md` (one file per PR/task; prevents `CHANGELOG.md` merge conflicts across parallel branches).
- **Frontmatter**: `bump: patch | minor | major` (for SemVer) or the repo's configured bump key (for CalVer/custom), followed by a concise body.
- **Consumption**: Release script reads all `.changes/*.md`, computes next version deterministically (`max` bump), updates manifest + `CHANGELOG.md` (or hands collected fragments to an agent for editorial synthesis), and deletes consumed fragments.
- **`AGENTS.md` snippet (3-5 lines max)**:

```markdown
## Releases & Changelog
- Every PR modifying user-facing behavior or public APIs MUST add `.changes/<slug>.md` with frontmatter `bump: patch | minor | major` and a brief summary (skip only with `skip-changelog`; in auto-append mode, edit or delete an existing pending fragment if superseding or fixing an unreleased change).
- Never manually bump manifest versions or edit `CHANGELOG.md` during feature PRs; run the release script to consume fragments.
- For editorial changelog format rules at release time, see `docs/release-policy.md`.
```

## Workflow

1. Inspect repository manifests, workspace layout, packaging config, `AGENTS.md`, and existing `.github/workflows/`.
2. Route via the Topology Routing table and load the matching subdoc(s) (or ask the 3 required inputs if unlisted).
3. Present the concrete setup plan (versioning rule, CI files, release script, `AGENTS.md` diff, optional changelog spec) and STOP for explicit user confirmation unless immediate execution was already instructed.
4. Apply approved files and verify CI workflow syntax and local check/bump scripts pass.
