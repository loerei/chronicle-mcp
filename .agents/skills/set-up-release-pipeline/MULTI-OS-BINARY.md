# Multi-OS Binary Release Topology

For desktop apps, native CLIs, or packaged binaries distributed across multiple operating systems via GitHub Releases (including auto-updater feeds and checksums).

## Strategy

Use **fragment folder (`.changes/`) + local/scripted release prep -> `v*` tag push -> CI multi-OS matrix fan-out/fan-in -> atomic GitHub Release**.

- **Why tag-triggered instead of `push: main`**: Multi-OS native builds (Windows, Linux, macOS runners, native toolchains) are slow and expensive; build only on explicit release tags or manual `dry_run`.
- **Editorial / multi-tier changelogs**: Keep prose synthesis (e.g., user-facing summary + technical notes) out of CI. At release time:
  1. Deterministic script reads `.changes/*.md`, computes the next version (`SemVer`/`CalVer`), and prints/stages the collected fragments.
  2. Agent (or maintainer) synthesizes the `CHANGELOG.md` entry following the repo's separate changelog spec (e.g., `docs/release-policy.md`), never inlined in `AGENTS.md`.
  3. Script deletes consumed fragments, bumps manifest version, compiles release notes if needed, commits, and pushes tag `v<version>`.

## CI Pipeline Invariants (Fan-Out / Fan-In)

1. **Triggers**: `push: tags: ['v*']` plus `workflow_dispatch` with `dry_run: boolean` (and optional `tag` input) to validate packaging and warm caches without publishing.
2. **Fan-Out Build Jobs**: Run OS-specific build jobs in parallel (`windows-latest`, `ubuntu-latest`, `macos-*`) with `--publish never`, fail-fast dependency checks, SHA-256 checksum generation, and artifact upload with `if-no-files-found: error`.
3. **Fan-In Publish Job**: Single `publish-release` job with `needs: [<all OS build jobs>]` and `if: github.event_name != 'workflow_dispatch' || !inputs.dry_run`.
   - Downloads all OS artifacts and compiles/extracts release notes for the tag version.
   - Publishes atomically in one step so auto-updater feeds (`latest*.yml`, `.blockmap`, `.sha256`) never reference missing platform binaries.
   - Make publish idempotent: if `gh release view "$TAG"` succeeds, run `gh release edit` + `gh release upload --clobber`; otherwise `gh release create`.
4. **PR Gate**: Fail PRs modifying tracked source files when no `.changes/*.md` file is added and no `skip-changelog` label is present.

## `AGENTS.md` Snippet (3-4 lines)

```markdown
## Releases & Changelog
- Every PR modifying app behavior MUST add `.changes/<slug>.md` with frontmatter `bump: patch | minor | major` and concise technical notes (skip only with `skip-changelog`).
- Never edit `CHANGELOG.md` or manifest versions during feature PRs; consume fragments via the release script when cutting a release.
- At release time, format `CHANGELOG.md` per `docs/release-policy.md`.
```

## Failure Modes & Recovery

| Condition | Action |
| :--- | :--- |
| One OS build job fails in the matrix | Fan-in `publish-release` is skipped automatically; fix the failing OS build and re-run or re-dispatch before publishing. |
| Release notes section missing for target tag version | Fail `publish-release` before uploading assets; add the missing version block to `CHANGELOG.md` and re-run. |
| Re-running publish on an existing tag fails with "already exists" | Use the `gh release view` branch with `gh release edit` + `gh release upload --clobber` for idempotent updates. |
