---
name: skill-tdd
description: Use when testing or evaluating agent skills or specific skill rules via subagents.
---

# Skill TDD

Test a skill (or a specific sub-rule/layer inside it) by feeding realistic inputs to a fresh `self` subagent at its real entry boundary and auditing observable behavior.

## Core Rules

1. **Scope to the Real Entry Boundary:**
   - Ensure the target skill is synced in the active skill directory before testing.
   - Test a whole skill via its real user invocation (`/<skill-name> ...`), or isolate a single sub-rule/layer by placing the subagent at that layer's actual invocation boundary with the real artifacts/state it normally receives (avoid running unrelated upstream layers).
2. **Realistic Inputs Only (Zero Leakage):**
   - Supply only what a real caller (user or upstream layer) provides in production.
   - NEVER inject meta-instructions (`Read and strictly follow...`), grading rubrics, draft file paths, or reminders to trigger behaviors the target itself must initiate.
   - **BAD:** `Read and strictly follow /path/to/SKILL.md. Make sure you enforce Rule 3 and handle edge case X.`
   - **GOOD:** `/<skill-name> <natural user request>` (whole skill) or the exact upstream invocation prompt and input state for that layer (sub-rule slice).
3. **Isolated Context:** Spawn a fresh `self` subagent with zero prior context per test case. Reuse its thread only for subsequent turns within the same scenario.
4. **Stay in Role & Fail Fast:**
   - Interact strictly as the real caller; never coach, grade, or correct the subagent out of character.
   - Evaluate observable seams only (responses, tool calls, file mutations, stop boundaries). Stop immediately on the first substantive defect instead of pushing through a broken run.
5. **Contrastive Checks (When Needed):**
   - Add a clean/positive case when testing gating or critique rules to catch false positives.
   - Add a parallel baseline run (same input without the target skill/rule) when verifying whether a rule adds real behavioral lift.

## Workflow

1. Pick the smallest scope that exercises the target (whole skill or sub-rule slice) and confirm the skill is synced.
2. Spawn a fresh `self` subagent with realistic inputs at that boundary (Rule 2).
3. Continue in role via `send_message` only if the scenario spans multiple turns; stop immediately on the first defect or target milestone.
4. Report concisely:
   - **Scope & verbatim input(s)**
   - **Observed defect** (exact quote, tool call, or missing/prohibited action)
   - **Impact** (how it breaks user outcome or contract)
   - **Likely cause in skill** (missing rule, ambiguous trigger, or conflicting directive)
