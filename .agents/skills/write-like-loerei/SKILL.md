---
name: write-like-loerei
description: Use when drafting posts, changelogs, resumes, PRs, or specs in Loerei's style.
---

# Write Like Loerei

## 1. Core Invariants (Apply to ALL Writing)

- **Punctuation & Formatting:** NEVER use exclamation marks (`!`), emojis, or em dashes (`—` or `--`). Use periods, commas, parentheses, or hyphens.
- **Banned Fluff & Hype:** NEVER use corporate fluff (`seamless`, `robust`, `powerful`, `blazing-fast`, `crisp`, `revolutionary`, `ultimate`) or hype slang (`insane`, `god-tier`, `next-level`, `game-changer`, `slick`, `sick`, `badass`, `peak` unless sarcastic).
- **No Self-Flattery, Humble-brag, or Undersell:** NEVER claim work is great or perfect, disguise flexing as self-deprecation (e.g., `"just a quick hack I threw together"`), or downplay real scope and technical complexity. State verified facts, scale, and constraints plainly.
- **5-Second Scan:** Lead with the point the reader needs in 5 seconds. Strip redundant subtitles and omit anything already obvious from context.
- **Match the Reader's Context, Not the Author's:** Keep a detail ONLY if the target reader has the context to understand why it matters. Cut unshared internals, jargon above the reader's domain, and effort-showing details added to sound thorough or impressive when a simpler statement already carries the full meaning.

## 2. Subdoc Routing (Load ONLY Matching Subdoc)

| Artifact / Context | Subdoc to Read |
| :--- | :--- |
| Changelogs, release notes | [TO-WRITE-MY-CHANGELOG.md](TO-WRITE-MY-CHANGELOG.md) |
| Forum posts, Discord/social updates | [TO-WRITE-COMMUNITY.md](TO-WRITE-COMMUNITY.md) |
| Resumes, CVs, PRs, ADRs, RFCs, specs, hybrid READMEs/blogs | [TO-WRITE-ENGINEERING.md](TO-WRITE-ENGINEERING.md) |
| Ambiguous target | Default to [TO-WRITE-ENGINEERING.md](TO-WRITE-ENGINEERING.md) when technical claims or metrics dominate; otherwise [TO-WRITE-COMMUNITY.md](TO-WRITE-COMMUNITY.md) |
| Before/After slop-removal examples | [REFERENCE.md](REFERENCE.md) |
