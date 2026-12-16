---
name: todo
description: Use when tracking cross-session tasks, deferred ideas, or resuming or overtaking work across repositories.
---

# Todo

Maintain one centralized markdown board per repository (`<TODO_DIR>/<repo-slug>.md`) across sessions, grouping entries by status with session links and chronological progress logs.

## 1. Config & File Resolution

Resolve `TODO_DIR` in order:
1. `AGENT_TODO_DIR` environment variable, if set and non-empty.
2. `TODO_DIR=<path>` inside `~/.agents/todo.env` (Windows: `%USERPROFILE%\.agents\todo.env`).
3. If neither exists or the file lacks `TODO_DIR`: stop and ask the user where to store centralized todo files, write `TODO_DIR=<chosen-path>` to `~/.agents/todo.env`, and create `<TODO_DIR>` if absent.

- NEVER place `TODO_DIR` inside a public or git-tracked repository directory unless gitignored.
- Target `<TODO_DIR>/<repo-slug>.md` (`basename(<repo-root>)` lowercased with non-alphanumerics collapsed to `-`, or `general.md` outside a repository). Create it from the template below if missing; otherwise read and update in-place.

## 2. Resume, Auto-Maintenance & Continuity

- On session start in a repository or `/todo` invocation, read `<TODO_DIR>/<repo-slug>.md` and briefly summarize open `WIP`, `To-do`, and `For Consideration` entries before taking action.
- **Sticky activation:** Once this session creates, claims (`WIP`), or overtakes an entry `#N`, automatically update that `#N` entry in-place at meaningful milestones for the rest of the session and across checkpoints without asking per write. Reading or discussing the board without creating, claiming, or overtaking stays read-only unless explicitly asked to log.
- Register `<TODO_DIR>/<repo-slug>.md`, active `#N` IDs, and active `todo` skill status in `What To Re-read After A Checkpoint.md` under `## Referenced Artifacts` and `## Active Skills` so sticky maintenance survives compaction.

## 3. Update, Ownership & Overtake Rules

- Assign monotonically increasing #N IDs per repository file (#1, #2, ...; never reuse IDs). Read `Highest Entry: #<N>` at the top of `<repo-slug>.md` to determine the next ID (`N+1`), and update `Highest Entry: #<N+1>` atomically in the same patch when adding a new entry. If `Highest Entry:` is missing in an existing file, scan for the current max `#N` once and backfill the header.
- Re-read `<TODO_DIR>/<repo-slug>.md` immediately before writing and patch ONLY the target `#N` entry block (never bulk-rewrite untouched entries). When updating or overtaking a legacy entry with a flat `**Session:**` line, convert ONLY that entry's `**Session:**` field to the nested bullet list.
- Move `#N` under the matching status section (`## WIP`, `## To-do`, `## For Consideration`, `## Done`), update its GFM checkbox (`- [/]` for `WIP`, `- [ ]` for `To-do` and `For Consideration`, `- [x]` for `Done`), and refresh `Updated: YYYY-MM-DD HH:mm` on status change.
- Maintain `**Session:**` as a nested list (`+2` spaces under `- **Session:**`) of unique ``[<Session Title>](conversation://<conversation-id>) (`<short-id>`)`` bullets with an **exact single-owner invariant** (one `**(Owner)**` tag per entry across all statuses):

| Event | `**Session:**` & Board Behavior |
| :--- | :--- |
| Create entry (any status) | Add current session sub-bullet with `**(Owner)**`. |
| Contribute note, link, or review (no `Overtake`) | Append current session sub-bullet without `**(Owner)**` (if absent); leave existing `**(Owner)**` unchanged. |
| `Overtake #<N>` | Keep all prior session bullets as history, strip `**(Owner)**` from the prior owner, and add `**(Owner)**` to your session bullet (in-place if listed, else appended). |

- Keep `Progress` sub-bullets unmarked (`- YYYY-MM-DD HH:mm: <note>`, no checkboxes) and append **only at meaningful milestones** (creation/claim, status transition, `Overtake`, confirmed root cause or decision, PR/commit/artifact created, blocker hit, or pause/handoff). NEVER log routine reads or intermediate tool chatter. Link PRs, artifacts, files, or concise code notes in `Details`.

### Overtake Protocol (`Overtake #<N>`)

1. **Resolve & inspect before writing:** Identify `#N` (ask if missing or ambiguous). Inspect the current `**(Owner)**` session (or last listed session on legacy entries) via available session-history tools or logs, linked PRs/artifacts, and workspace VCS state (`git status`, branches, worktrees). State gaps if history is unavailable instead of guessing.
2. **Conflict gate:** If uncommitted workspace edits, an unmerged branch/worktree for `#N`, or signs of an active prior session are detected, STOP and report the discovered state to the user before modifying `**Session:**` on the board or editing repository files.
3. **Preserve status unless instructed:** Transfer `**(Owner)**` inside `#N`'s current section (ask before reopening `## Done`; move to `## WIP` only when implementation starts or requested).
4. **Record & resume:** Refresh `Updated`, append `- YYYY-MM-DD HH:mm: Overtaken from <prev-short-id> by <new-short-id>; <verified baseline / remaining scope>.` under `**Progress:**`, register `<TODO_DIR>/<repo-slug>.md` and `#N` in `What To Re-read After A Checkpoint.md`, and summarize inherited state.

## 4. File Template (`<TODO_DIR>/<repo-slug>.md`)

```markdown
# Todo: <Repo Name>
Highest Entry: #0

## WIP

- [/] **#1 <Entry Title>**
  - **Session:**
    - [<Prior Session Title>](conversation://<conversation-id>) (`<short-id>`)
    - [<Current Session Title>](conversation://<conversation-id>) (`<short-id>`) **(Owner)**
  - **Created:** YYYY-MM-DD HH:mm | **Updated:** YYYY-MM-DD HH:mm
  - **Details:** <Scope, decision context, PR/artifact/file links, or code notes>
  - **Progress:**
    - YYYY-MM-DD HH:mm: <Milestone or state transition>

## To-do

- [ ] **#2 <Entry Title>**

## For Consideration

- [ ] **#3 <Entry Title>**

## Done

- [x] **#4 <Entry Title>**
```
