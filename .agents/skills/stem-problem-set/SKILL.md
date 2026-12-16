---
name: stem-problem-set
description: Use when creating answer-free calculation practice problem sets for math, physics, or engineering topics.
---

# STEM Problem Set

Generate progressive, answer-free calculation problem sets that take a learner from first-use fluency to mastery of a single atomic mathematical or scientific rule. For the parameterized LaTeX worksheet template and quality checklist, see [TEMPLATE.md](TEMPLATE.md).

## Core Invariants

- **Atomic-unit scope (Decomposition Gate):** One problem set MUST target one atomic unit (a single formula, law, theorem, or core technique). If the requested topic spans multiple independent units or chapters, NEVER cram them into one set; decompose it into an ordered sequence of single-unit sets (prerequisites first), state the series roadmap, and generate Set 1 (or the user's chosen set) first.
- **No hardcoded problem count:** Use the exact count specified by the user. If omitted, choose the natural count needed to cover every applicable mastery tier for that unit without padding or truncating.
- **Answer-free & no-spoiler:** NEVER include answers, final numbers, worked steps, or answer keys unless explicitly requested. Hints are permitted ONLY to name an external numerical method or starting value when manual solving is otherwise blocked; NEVER reveal the rearranged formula or intermediate algebra. Title problems by natural domain context rather than copying tier labels.
- **Toolkit fidelity & solvable inputs:** Stay within the mathematical toolkit natural to the target unit (NEVER force mathematical tools outside the topic's natural scope just to inflate difficulty). Every numerical setup MUST be well-posed, physically or mathematically realistic, and verified for solvability without exposing the solution.
- **Locale & visual clarity:** Match the user's language, standard decimal/terminology conventions, and practical constant precision for hand or calculator work. When prose alone makes spatial, geometric, or topological relationships ambiguous, embed a minimal self-contained diagram (e.g., `tikz`).

## Mastery Progression Ladder

Order problems monotonically across these five cognitive tiers so no two problems test the exact same angle:

| Tier | Cognitive Skill | General Design Pattern |
| :--- | :--- | :--- |
| **1. Direct Application** | Canonical fluency | Apply the rule directly in standard form with unit, sign, or domain hygiene; optionally compare exact vs. standard approximation forms. |
| **2. Inversion & Scaling** | Backward & comparative reasoning | Solve for a non-isolated variable, work backward from a target output, or determine how inputs must change for a given output ratio or shift. |
| **3. Indirect Inputs & Structure** | Representation & setup | Apply the rule when inputs are hidden behind indirect data (tables, multi-state observations) or require algebraic restructuring before the rule applies. |
| **4. Coupling & Boundaries** | Systems & extreme regimes | Couple the rule with one auxiliary constraint (system equation, conservation, geometry, multi-element setup) or probe limiting and degenerate cases. |
| **5. Synthesis & Extension** | Proof, sensitivity & real models | Derive a general symbolic identity or recurrence, analyze sensitivity or error, or extend the canonical rule with a real-world or generalized correction term using the topic's natural toolkit. |

Skip a tier ONLY if it does not exist for the target unit; when the requested count exceeds 5, distribute extra problems across Tiers 3-5 with distinct structural angles rather than repeating plug-in drills or duplicating a skill. Within Tier 3-5 problems, balance two styles: (1) scaffolded problems where a lower-tier sub-part serves as an entry ramp, check, or interpretation (providing a brief cognitive reset that reinforces earlier-tier fluency) ONLY when tied to the target-tier task (NEVER pad with detached easy parts or break a problem down into mechanical step-by-step calculation without reasoning); and (2) intentionally dense problems containing unsplit multi-step sub-parts where learners must devise the solution strategy themselves, included whenever the target unit naturally supports multi-step reasoning (do NOT force them on minimal rules).

## Workflow

1. **Gate Scope:** Check whether the requested topic maps to one atomic unit or multiple.

   - Single unit: proceed to Step 2.
   - Broad topic: split into an ordered sequence of single-unit sets, present the roadmap briefly, and generate Set 1 (unless the user asked for all sets at once).

2. **Plan the Ladder:** Map the problem count across Tiers 1-5 with distinct angles per problem.
3. **Draft & Verify Inputs:** Author clean sub-parts (`(a)`, `(b)`, ...), realistic hand-calculable numbers, explicit target units/rounding where needed, and diagrams where prose is ambiguous. Verify solvability and zero spoilers.
4. **Format & Deliver:** Render using [TEMPLATE.md](TEMPLATE.md) (header, compact reference box, numbered titled problems). Compile and inspect when producing LaTeX or PDF so all symbols, diagrams, and diacritics render cleanly.
