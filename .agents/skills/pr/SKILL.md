---
name: pr
description: Use when asked to open, draft, format, or update a GitHub Pull Request.
---

# PR

Format and synchronize GitHub Pull Request descriptions using Conventional Commits and plain English.

## Directives

1. **Title Format**: MUST follow Conventional Commits: `<type>(<scope>): <short description>` (e.g., `feat(cli): add short alias flags`).
2. **Session History Retrieval**: When summarizing multi-turn sessions, MUST retrieve context via `chronicle` (`query_transcript` with dialogue detail). NEVER read raw SQLite or `.jsonl` transcripts unless `chronicle` is unavailable.
3. **No Fluff & Zero Fabrication**: State factual code changes; NEVER use marketing adjectives (`robust`, `seamless`, `powerful`), and NEVER fabricate file changes or implementation details not present in code/commits (leave unimplemented draft sections as `TBA` under `!DRF`).

| Bad (Marketing Fluff) | Good (Plain English) |
| :--- | :--- |
| `Leverages robust engine to seamlessly process input` | `Parses CLI arguments using a key-value dictionary` |
| `Significantly elevates velocity and eliminates friction` | `Adds CLI aliases (-h, -d) for common commands` |
| `Engineered fail-safe mechanisms against crash hazards` | `Catches null errors and returns default config` |

---

## PR Template

```markdown
## Summary
<Concise overview of what was changed>

---

## Why
- <Problem or friction point solved>
- <Business or technical rationale>

---

## Implementation Details

### <Component / Area>
- <Concrete technical modification>
- <Module behavior change>

---

## Files Changed
- `<file-path>`: <Brief change summary, mark `[NEW]` for additions>
```

---

## Workflow

1. **Inspect Context, Diffs & History**: Check current branch, commit delta (`git status`, `git log <base>..HEAD --oneline`, `git diff`), active plan/spec if present, and retrieve session steps via `chronicle:query_transcript`.
2. **Draft PR Body**: Fill the PR Template following Directives. Under `!DRF`, populate `## Summary` and `## Why` from spec/session context and mark unimplemented `## Implementation Details` and `## Files Changed` items as `TBA` (optionally adding a `- [ ]` milestone checklist).
3. **Publish / Update**:
   - Create PR: If `!DRF` is active and the branch has 0 commits ahead of `<base>`, create one empty Conventional Commit (`git commit --allow-empty -m "chore(<scope>): open draft PR"`) and push first. Call `github:create_pull_request` (or `gh pr create`, setting `draft: true` / `--draft` under `!DRF`).
   - Sync Drift: When subsequent commits land or the PR becomes ready, update the PR body via `github:update_issue` (or `gh pr edit`) to replace `TBA` entries with verified diffs and history.

## Domain Terms and Tag Commands

- **`!DRF` (Draft PR)**: Open or update a GitHub Draft PR early (`draft: true` / `--draft`), even before the first real commit exists, using `TBA` for unwritten implementation/file details (`Default: disabled`; `Timing: Start-time`).
