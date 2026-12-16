---
name: afterplay
description: Use when salvaging dirty prototype branches or stripping unrelated bloat from messy PRs.
---

# Afterplay

Distill a dirty prototype branch or bloated PR that achieved a target Goal into minimal, verified production commits via baseline isolation, per-file diff audits, and selective hunk classification.

- Diff audit prompts, assessment schemas, and synthesis format: see [AUDIT-TEMPLATES.md](AUDIT-TEMPLATES.md).
- Defect isolation & 6-tier bug taxonomy (ONLY when an active bug/regression symptom persists): see [BUG-ISOLATION.md](BUG-ISOLATION.md).
- Helper script CLI flags and JSON manifest specs: see [SCRIPTGUIDE.md](SCRIPTGUIDE.md).

## Workflow

```mermaid
flowchart TD
    Start["Dirty Branch / Messy PR"] --> CheckPR{"!GPR<PR_ID/URL>?"}
    CheckPR -->|"Yes"| FetchPR["Fetch PR Goal to PR.md"] --> Phase1
    CheckPR -->|"No"| Phase1["1. Freeze Baseline & Worktree"]
    Phase1 --> Phase2["2. Reconstruct Clean Branch<br/>(from origin/<target-base-branch>)"]
    Phase2 --> CheckBug{"Active Bug /<br/>Regression?"}
    CheckBug -->|"Yes"| BugDoc["Load BUG-ISOLATION.md"] --> Phase3
    CheckBug -->|"No"| Phase3["3. Export Diffs & Parallel Subagent Audit<br/>(!HU Bloat Hunt option)"]
    Phase3 --> Phase4["4. Aggregate Votes & Classify Hunks"]
    Phase4 --> Action{"Hunk / File Action"}
    Action -->|"Unrelated"| Strip["Strip Non-Goal Code"] --> Verify
    Action -->|"Goal"| Keep["Keep Clean Goal Code"] --> Verify
    Action -->|"Missing / Adjust"| Fix["Apply Minimal Adjustment"] --> Verify["5. Verify Build & Tests"]
    Verify --> Done["Clean Production-Ready PR"]
```

## Execution Phases

### Phase 1: Freeze Baseline & Goal
1. Tag the dirty commit (`git tag -a "dirty-<goal>" -m "dirty reference baseline"`).
2. Add a detached worktree (`git worktree add --detach ../<goal>-dirty-reference <dirty-branch>`) so it never collides with an active branch checkout.
3. If `!GPR<PR_ID/URL>` is supplied, run `node <skill-dir>/scripts/get-pr-description.js <PR_ID/URL> -o "<scratch_dir>/PR.md"` (or fall back to `gh pr view` / PR CLI or API) to set `PR.md` as the Goal spec.
4. Record quantitative Goal criteria (acceptance criteria, latency, memory, or test pass baseline).

### Phase 2: Reconstruct Clean Target Branch & Split Commits
1. Branch cleanly off `origin/<target-base-branch>` and port only minimal Goal logic from `../<goal>-dirty-reference` (or soft-reset with `git reset --soft origin/<target-base-branch>` to stage production vs. test/verification files into clean atomic commits).
2. If the dirty branch still reproduces an active bug or regression symptom, load [BUG-ISOLATION.md](BUG-ISOLATION.md) before Phase 3 to isolate wrapper noise vs. core defects and activate the 6-tier taxonomy.

### Phase 3: Per-File Diff & Parallel Subagent Audit
1. Export per-file `.diff` files against `<base-commit-or-branch>`:
   ```sh
   node <skill-dir>/scripts/export-diffs.js <base-commit-or-branch> -o "<scratch_dir>" --update --json
   ```
   (Fallback if Node/script is unavailable: `git diff --name-only <base>` and `git diff <base> -- <file>`).
2. **Incremental Re-Audit (`--update --json`):** Only spawn subagents for entries with `"isUpdated": true`; reuse prior classifications and confidence scores for `"isUpdated": false`.
3. Spawn `N` subagents concurrently (1 per updated diff file in one batch). If `!HU` is active, use the Bloat Hunt prompt template from [AUDIT-TEMPLATES.md](AUDIT-TEMPLATES.md).
4. Provide each subagent: the `.diff` path, source file path, `PR.md` path (if present), Goal criteria (plus `BUG-ISOLATION.md` addendum if active). Instruct subagents to classify every Git Hunk (`@@ -L,N +L,M @@`), compute line-weighted percentages (`% <Category> = (lines in <Category> / total changed lines) * 100%`), and recommend a file action.

### Phase 4: Aggregate Votes & Apply Changes
Aggregate subagent reports into `<scratch_dir>/diff_audit_summary.md` using [AUDIT-TEMPLATES.md](AUDIT-TEMPLATES.md):

| Category | Meaning | Action |
| :--- | :--- | :--- |
| **Goal** | Contributes directly to Goal without bloat | **Keep** |
| **Missing / Adjust** | Incomplete Goal logic or defect in Goal-relevant code | **Implement / Surgical Fix** |
| **Unrelated** | Does not contribute to Goal (bloat, debug code, unasked edits) | **Strip / Discard** |

File-level synthesis:
- **Full Discard:** `Unrelated > 80%` AND remaining hunks are not critical to Goal.
- **Partial Strip:** Revert `Unrelated` hunks while keeping `Goal`.
- **Surgical Fix:** Apply minimal edits for `Missing / Adjust` hunks while preserving all existing observable behavior and contracts unrelated to Goal changes.

### Phase 5: Verify Build & Tests
Run the repository build and full test suite to verify the distilled branch before opening or updating the PR.

## Failure Modes & Recovery

| Condition | Action |
| :--- | :--- |
| `scripts/get-pr-description.js` or `scripts/export-diffs.js` fails | Fall back to `gh pr view` / PR CLI or API for PR text, and `git diff --name-only` + `git diff <base> -- <file>` for per-file diffs. |
| `git worktree add` fails because branch is checked out | Use `git worktree add --detach` or pass the tagged commit SHA. |
| `Unrelated > 80%` file still has a critical Goal hunk | Downgrade from **Full Discard** to **Partial Strip** and preserve the Goal hunk. |
| Subagents return conflicting classifications for a file | Re-run a tie-breaker subagent with both prior assessments or inspect the hunk directly before editing. |
| `Partial Strip` or `Surgical Fix` breaks build or tests | Revert the last hunk change (`git checkout -- <file>` or file-edit tool), re-check cross-file pointers, and re-verify. |

## Tag Commands

- **`!HU` (Hunt Unrelated)**: Restricts Phase 3 subagents to a fast pass identifying `Unrelated` bloat diffs to strip first (Timing: Start-time / Mid-flight).
- **`!GPR<PR_ID/URL>` (Get PR Goal)**: Fetches PR description to `<scratch_dir>/PR.md` as the Goal spec for Phase 1 and Phase 3 subagents (Timing: Start-time).
