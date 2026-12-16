---
name: prompt-override-architecture
description: Use when diagnosing system prompt adherence failures or updating targeted policy overrides.
disable-model-invocation: true
---

# Prompt Override Architecture

Diagnose why custom policy rules fail under competing system instructions and apply minimal, targeted overrides.

## Step 1: Runtime Prompt Inspection

Inspect the active runtime's live system instructions before modifying policy text (tag sets drift across hosts and versions; never copy unverified legacy tag names):

- **System tags:** Identify which tags actively contradict custom rules in the current runtime (e.g., `<identity>`, `<guidelines>`, `<communication_style>`, `<subagents>`, `<skills>`).
- **Platform wrappers & injections:** Check whether the host already wraps custom rules in a precedence header (e.g., `<user_rules>`) or injects runtime summaries (e.g., `<CONTEXT_SUMMARY>`) so policies target real gaps without duplicating host boilerplate.

## Step 2: Conflict Classification & Fixes

| Failure Mechanism | Fix |
| :--- | :--- |
| **Direct Contradiction** (an active tag mandates opposite behavior) | Place a 1-line italic **Micro-Anchor** directly above the conflicting section naming the exact `<tag>` and override/discard rule. Do not blanket non-conflicting sections. |
| **Runtime Suppression Injection** (e.g., `<CONTEXT_SUMMARY>` "do not acknowledge/act") | Add an explicit **Discard Suppression** branch at the core-authority header and recovery protocol. |
| **Default Model Bias / Pattern Bleed** (sycophancy, premature victory, formatting habits) | Provide concrete banned phrases or `BAD` vs. `GOOD` counter-examples (e.g., a Kill List) rather than generic `NEVER` rules. |

## Step 3: Override Anti-Patterns

- **No Imperative Inflation:** Do not spam `MUST ALWAYS`, `CRITICAL`, or `WITHOUT EXCEPTION` across routine rules; exact tag targeting and concrete constraints outperform capitalization.
- **No Redundant Footer Locks:** Do not mirror the Header override verbatim at the bottom of the document; host precedence wrappers and section Micro-Anchors make duplicate footers dead weight.
- **No Stale Tag Archaeology:** Verify every referenced `<tag>` exists in the target runtime before committing.
