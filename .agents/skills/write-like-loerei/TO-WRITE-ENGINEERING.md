# Mode 2: Engineering, Career & Hybrid (Resumes, PRs, Specs, READMEs)

Follow all Core Invariants in `SKILL.md` (`no !`, `no emojis`, `no em dashes`, `no fluff`, `5-Second Scan`).

## Profile

- **Audience:** Senior engineers, tech leads, hiring managers, ATS.
- **Tone:** Structured, direct, analytical, objective.
- **Tech Stack:** Highlight architectures, protocols, systems, runtimes.
- **Scope:** Macro architecture first, hard micro problems second.
- **Formula:** `Problem -> Mechanism -> Quantified Metric`.
- **Asides:** Strictly banned; zero personal narrative or Q&A headers.
- **Hybrid (OSS READMEs, developer release notes, technical blogs, outreach emails):** Use Mode 2 structure and Reader-Context Gate; Mode 1 plain-language opener; no parenthetical banter.

## Rules

- **Macro-First Ordering:** Establish system scope (e.g., distributed task runner, multi-tenant API gateway) before detailing individual mechanisms.
- **3-Part Bullet (`Problem -> Mechanism -> Metric`):** State the failure mode or bottleneck, the concrete architecture or algorithm that resolved it, and the measured outcome with scale context (e.g., `cut p99 query latency by 58% from 420ms to 175ms across 2M+ rows`).
- **Reader-Context Gate (Anti-Trivia & Table Stakes):** Apply the Core Invariant strictly to technical writing. Omit unshared internals, routine cleanup, fixing regressions from your own refactor, hardcoded constants (`200-char limit`, `30s timeout`; keep real scale like `100k+ records`, `5,000 req/s`), internal method/API names unless central, incidental wrapper library names (say `using BPE tokenization`, not package names), and raw flag/schema trivia.
