# Writing Changelogs

Follow all Core Invariants in `SKILL.md` (`no !`, `no emojis`, `no em dashes`, `no fluff`, `5-Second Scan`).

## User-Facing Entries (`What Changed` / End-User Notes)

- **Plain user outcome, zero internals:** State what changed for the user without internal codecs, protocols, UI layout narration, or routine cleanup (unless fixing a user-visible failure).
- **Simple, not vague:** Keep each bullet to one short clause (~5-12 words) with zero AI filler (`can now automatically`, `an issue where`, `certain`). Keep user-visible boundaries (file extensions, platforms, feature area, or scope qualifiers like `standard` or `encrypted`) so a bullet never overpromises or hides what it applies to.

| Jargon | Too vague | Not jargon, too much yapping | Good |
| :--- | :--- | :--- | :--- |
| `Added WebP/AVIF transcoding pipeline for cover art.` | `Improved image performance.` | `App can now automatically shrink and convert your cover images so they load much faster.` | `Faster cover image loading.` |
| `Fixed OAuth2 PKCE refresh token race condition on idle resume.` | `Fixed login issues.` | `Fixed an issue where some users got unexpectedly signed out after leaving the app open for a while.` | `Fixed random sign-outs after waking from sleep.` |
| `Migrated virtual list measurement to ResizeObserver.` | `Fixed list UI.` | `Lists no longer overlap or jump around when you scroll through items with long titles.` | `Fixed overlapping rows on long titles.` |
| `Added LibHeif HEVC decoder with EXIF orientation parser.` | `Added photo import support.` | `You can now import iPhone photos directly without converting them first.` | `Added iPhone photo (.heic) import support.` |

## Developer Entries (`For the Nerds` / Technical Release Notes)

- **Direct & macro-first:** Group by subsystem tag (e.g., `[settings]`, `[renderer]`, `[i18n]`) and state the architectural change and verified scope plainly; zero banter or self-praise.
- **Reader-context gate:** Omit regressions introduced and fixed within your own WIP branch, hardcoded constants unless user-facing limits, table-stakes guard checklists, and trivial test/lint churn.
