---
name: merge-pr
description: Use when watching an open PR, resolving CI or review comments, and merging.
---

# Merge PR

Watch an open Pull Request until checks and reviews settle, remediate failures or actionable comments, merge, and sync the local repository.

## Workflow

1. **Inspect & Wait**: Check PR CI checks, quality gates, and review threads. While CI checks are pending, run a time-capped background watch command (e.g. `gh pr checks <id> --watch --interval 15` with a hard timeout cap), then re-inspect checks and reviews once it exits. If the watch cap expires or a late-registering automated reviewer is still pending without an active check, wait with an asynchronous timer (NEVER poll with shell `sleep`).
2. **Triage & Remediate**:

| Condition | Action |
| :--- | :--- |
| Failing CI check or actionable review comment | Fix root cause on the PR branch, run local tests and lint, commit atomically (Conventional Commits), push, reply to addressed comments, and return to Step 1. |
| SonarQube / SonarCloud issue or failed quality gate | Load and follow `sonar-remediation` before editing or resolving, then verify and return to Step 1. |
| Non-actionable or false-positive review comment | Reply concisely with technical rationale without unnecessary code edits. |
| Merge conflict, external infra failure, or ambiguous review request | STOP and report the blocker instead of guessing or force-merging. |

3. **Merge & Sync**: Once all required checks and quality gates pass and no actionable comments remain:
   - Merge the PR using a merge commit by default (unless the user specifies another method or repository policy enforces one) and delete the remote PR branch if permitted.
   - Sync the local repository to the default branch (`git fetch`, switch to default branch, fast-forward to upstream, and delete the merged local branch with safe `-d`), leaving untracked files untouched.
4. **Report**: Output final CI and quality-gate status, fixes/comments handled (with commit hashes), merge commit SHA, and final `git status`.

## Domain Terms and Tag Commands

- **`!DLG` (Delegate to Subagent)**: Offload the watch, remediation, and merge loop to a background subagent (Default: `disabled`; Timing: `Start-time`). Case-insensitive; also triggered by explicit delegation phrasing.
  - **Agent Action**: When not already running inside a subagent, delegate the workflow to a subagent with the target repository, PR reference, merge strategy, and repository rules, then wait for its report without polling.
