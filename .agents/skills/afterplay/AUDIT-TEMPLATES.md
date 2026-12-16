# Afterplay Diff Audit Templates, Schemas & Synthesis Format

> If [BUG-ISOLATION.md](BUG-ISOLATION.md) is active for a bug/regression branch, include its `Observed Symptom / Repro` context and substitute the 6-tier taxonomy (`Type 0 / 1 / 2 / 3 / U / 2U`) in the prompt, schemas, and matrix below.

## 1. Subagent Prompt Templates

### Standard Full Audit Prompt
```markdown
Analyze the diff file at the Git Hunk level:
Diff file: <scratch_dir>/<filename>.diff
Target file: <absolute_path_to_source_file>

Context:
Goal: <quantified_goal_metrics_or_acceptance_criteria>
(If <scratch_dir>/PR.md exists, read it directly as the Goal spec.)

You may read diffs and source files using your file-reading/search tools.

Per-hunk analysis:
1. Split the diff into Git Hunks (`@@ -L,N +L,M @@` or logical blocks).
2. For EACH hunk, report:
   - Exact changes made and changed line count (+ and -).
   - Exactly one category:
     * Goal (Keep): Contributes directly to Goal without bloat.
     * Missing / Adjust: Incomplete Goal logic or defect in Goal-relevant code (specify minimal change).
     * Unrelated (Strip): Does not contribute to Goal (bloat, debug leftovers, unasked edits).
   - Hunk action: Keep, Implement / Surgical Fix, or Strip.
3. Compute line-weighted percentages:
   `% <Category> = (total changed lines in <Category> hunks / total changed lines in diff) * 100%`
4. Recommend an overall file action (`Full Keep`, `Partial Strip`, `Surgical Fix`, or `Full Discard`) with confidence (0-100%) and optional cross-file pointers.
```

### `!HU` (Bloat Hunt) Prompt
```markdown
Run a fast BLOAT HUNT pass on:
Diff file: <scratch_dir>/<filename>.diff
Target file: <absolute_path_to_source_file>

Context:
Goal: <quantified_goal_metrics_or_acceptance_criteria>
(If <scratch_dir>/PR.md exists, read it directly.)

Identify whether each hunk is Unrelated bloat for immediate stripping:
1. Is this hunk required for the Goal? (Yes/No)
2. Classification: Unrelated (Strip) or Goal-Relevant (defer to full audit).
3. Include confidence (0-100%).
```

## 2. Subagent Assessment Schemas

### Markdown Format
```markdown
### Subagent Review: <file-basename>

1. **Total Changed Lines**: <N lines (+ / -)>
2. **Per-Hunk Breakdown**:
   - **Hunk 1 (`@@ -12,5 +12,18 @@`)**: Goal (Keep), 13 lines changed. Action: Keep. Reason: <explanation>
   - **Hunk 2 (`@@ -45,8 +58,15 @@`)**: Unrelated (Strip), 7 lines changed. Action: Strip. Reason: <explanation>
3. **Line-Weighted Category Percentages**:
   - **Goal**: 65% (13/20 lines)
   - **Unrelated**: 35% (7/20 lines)
4. **Overall File Recommendation**: <Full Keep | Partial Strip | Surgical Fix | Full Discard> (Confidence: X%)
5. **Cross-File Pointing (Optional)**: Points to `<other-file>` as potential missing seam or defect (Confidence: Z%).
```

### JSON Schema
```json
{
  "targetFile": "path/to/File.ext",
  "diffFile": "<scratch_dir>/File.ext.diff",
  "prGoalSpec": "<scratch_dir>/PR.md",
  "totalChangedLines": 85,
  "hunks": [
    {
      "hunkId": "Hunk 1 (lines 12-28)",
      "changedLines": 16,
      "category": "Goal",
      "action": "Keep",
      "reason": "Logic conforming to Goal specification"
    },
    {
      "hunkId": "Hunk 2 (lines 45-60)",
      "changedLines": 15,
      "category": "Unrelated",
      "action": "Strip",
      "reason": "Debug logging and unused helper methods"
    },
    {
      "hunkId": "Hunk 3 (lines 102-156)",
      "changedLines": 54,
      "category": "Missing / Adjust",
      "action": "Surgical Fix",
      "reason": "Missing boundary check required by Goal"
    }
  ],
  "categoryPercentages": {
    "Goal": "18.8%",
    "Unrelated": "17.6%",
    "Missing / Adjust": "63.5%"
  },
  "overallFileRecommendation": {
    "action": "Partial Strip & Surgical Fix",
    "details": "Strip Hunk 2 (Unrelated), fix Hunk 3 (Missing / Adjust), keep Hunk 1 (Goal)",
    "confidenceScore": 95
  },
  "crossFilePointers": [
    {
      "pointedFile": "path/to/OtherFile.ext",
      "reason": "Missing delegation or defect in target method",
      "confidenceScore": 95
    }
  ]
}
```

## 3. Consensus Matrix & Synthesis Template

Write aggregated findings to `<scratch_dir>/diff_audit_summary.md`:

```markdown
# Multi-Subagent Diff Audit Summary

## 1. Overview Matrix

| File Name | Total Lines Changed | Category Breakdown (%) | Primary Action | Confidence | Hunk Summary & Notes | Cross-File Pointing |
| :--- | :---: | :--- | :--- | :---: | :--- | :--- |
| `File1.ext` | 45 | 100% Goal | Full Keep | 95% | Clean goal implementation | None |
| `File2.ext` | 30 | 70% Missing / Adjust, 30% Goal | Surgical Fix | 90% | Complete boundary check in Hunk 1 | `OtherFile.ext` |
| `File3.ext` | 60 | 60% Goal, 40% Unrelated | Partial Strip | 95% | Strip Hunk 2 (Unrelated), keep Hunk 1 | None |
| `LegacyHelper.ext` | 25 | 100% Unrelated | Full Discard | 95% | Throwaway bloat | None |

## 2. Synthesis & Action Plan

1. **Goal Specification Anchor**: `<scratch_dir>/PR.md` (or recorded Goal criteria)
2. **Unrelated Hunks / Files to Strip**: <List diffs/hunks to discard without fixing>
3. **Clean Goal Code to Retain**: <List clean diffs/hunks contributing to Goal>
4. **Surgical Adjustments (`Missing / Adjust`)**: <Minimal edits required to satisfy Goal>
5. **Verification Command**: <Build and test commands>
```
