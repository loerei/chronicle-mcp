# Bug & Regression Isolation

Load this subdocument ONLY when the dirty prototype or bloated PR still exhibits an active bug or regression symptom that must be separated from unrelated bloat.

## 1. Symptom Isolation (Before Per-File Diff Audit)

1. Tag baseline commits with symptoms for traceability (`dirty-<goal>-but-<symptom>` and `clean-<goal>-but-<symptom>`).
2. Reconstruct the clean target branch with minimal Goal changes and reproduce the symptom:
   - **Scenario A (Symptom disappears on clean branch):** The defect came from dirty prototype wrappers or throwaway edits. Discard the dirty wrappers and verify build and tests.
   - **Scenario B (Symptom persists on clean branch):** The defect lives in core Goal code or a pre-existing code seam touched by the Goal. Proceed to per-file diff audit using the 6-tier defect taxonomy below.

## 2. Prompt Addendum for Bug Audits

When spawning diff audit subagents under Scenario B, include:
- `Observed Symptom / Repro`: `<symptoms_and_reproduction_steps>`
- Instruct subagents to classify each Git hunk using the 6-tier taxonomy below instead of the 3-category default in [AUDIT-TEMPLATES.md](AUDIT-TEMPLATES.md).

## 3. 6-Tier Defect & Relevance Taxonomy

| Code | Name | Description | Action |
| :---: | :--- | :--- | :--- |
| **Type 0** | Clean Goal | Contributes to Goal; unrelated to defect | **Keep** |
| **Type 1** | Missing Code | Defect caused by missing Goal logic | **Implement** |
| **Type 2** | Existing Code Bug | Defect in pre-existing code required for Goal | **Surgical Fix** |
| **Type 3** | Both | Pre-existing defect + missing Goal logic | **Implement + Surgical Fix** |
| **Type U** | Unrelated | Does not contribute to Goal (bloat, dead code) | **Strip / Discard** |
| **Type 2U** | Unrelated Bug | Defect in code unrelated to Goal | **Strip / Discard** (do NOT fix) |
