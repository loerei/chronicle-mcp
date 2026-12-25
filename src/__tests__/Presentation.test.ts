import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { SessionBenchmarkMetrics, SessionData, ToolUsageReport } from "../adapters/types.js";
import {
  applyTotalCharBudget,
  BENCHMARK_FIELDS,
  cleanTitle,
  escapeMdTableCell,
  formatListSessionsMarkdown,
  formatProjectsMarkdown,
  formatQueryStepsMarkdown,
  formatRelationshipTreeMarkdown,
  formatSearchHistoryMarkdown,
  formatSessionBenchmarksMarkdown,
  formatToolUsageStatsMarkdown,
  projectFields,
  SEARCH_FIELDS,
  SESSION_FIELDS,
  STEP_FIELDS,
  sanitizeSnippet,
  sliceSafeUtf16,
  truncateField,
} from "../presentation.js";
import type { SearchHistoryResult } from "../search.js";
import type { QueryStepRow } from "../storage/types.js";
import { BenchmarkFieldSchema, SearchFieldSchema, SessionFieldSchema, StepFieldSchema } from "../tools/contracts.js";

describe("Presentation Layer Tests", () => {
  describe("sliceSafeUtf16, truncateField, cleanTitle, sanitizeSnippet, applyTotalCharBudget", () => {
    it("slices safely without leaving a trailing lone UTF-16 high surrogate", () => {
      assert.equal(sliceSafeUtf16("a😀b", 0), "");
      assert.equal(sliceSafeUtf16("a😀b", 2), "a");
      assert.ok(!sliceSafeUtf16("a😀b", 2).includes("\uD83D"));
      assert.equal(sliceSafeUtf16("a😀b", 3), "a😀");
      assert.equal(sliceSafeUtf16("abc", 10), "abc");
    });

    it("truncateField honors 0/null verbatim, truncates safely, and throws RangeError on invalid limits", () => {
      assert.equal(truncateField("Hello world", 0), "Hello world");
      assert.equal(truncateField("Hello world", null), "Hello world");
      assert.equal(truncateField("Hello world", undefined), "Hello world");
      assert.equal(truncateField("Short", 10), "Short");

      const emojiTrunc = truncateField("a😀b", 2);
      assert.ok(emojiTrunc.startsWith("a[truncated: showing 1/4 chars; pass maxFieldChars=0 for full]"));
      assert.ok(!emojiTrunc.includes("\uD83D"));

      for (const bad of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
        assert.throws(() => truncateField("abc", bad), RangeError);
      }
    });

    it("cleanTitle supports 0/null verbatim, clamps 1..3 without ellipsis overflow, handles surrogates, and validates limits", () => {
      assert.equal(cleanTitle("Hello world", 0), "Hello world");
      assert.equal(cleanTitle("Hello world", null), "Hello world");
      assert.equal(cleanTitle("Hello world", 2), "He");
      assert.equal(cleanTitle("Hello world", 3), "Hel");
      assert.equal(cleanTitle("a😀bcde", 5), "a...");
      assert.ok(!cleanTitle("a😀bcde", 5).includes("\uD83D"));
      assert.equal(cleanTitle(null, 10), "");
      assert.equal(cleanTitle("  a   b  ", 10), "a b");

      for (const bad of [-1, Number.NaN, 1.5, Number.NEGATIVE_INFINITY]) {
        assert.throws(() => cleanTitle("Hello world", bad), RangeError);
      }
    });

    it("sanitizeSnippet returns empty for null/empty, collapses whitespace, honors 0/null verbatim, and validates limits", () => {
      assert.equal(sanitizeSnippet(null), "");
      assert.equal(sanitizeSnippet(undefined), "");
      assert.equal(sanitizeSnippet(""), "");
      assert.equal(sanitizeSnippet("Hello world", 0), "Hello world");
      assert.equal(sanitizeSnippet("Hello world", null), "Hello world");

      const multiline = "Line 1\r\n\tLine 2   \n\n  Line 3  ";
      assert.equal(sanitizeSnippet(multiline), "Line 1 Line 2 Line 3");
      assert.equal(sanitizeSnippet("Short prompt text", 50), "Short prompt text");
      assert.equal(sanitizeSnippet("The quick brown fox jumps over the lazy dog", 10), "The quick ...");

      const sanitized = sanitizeSnippet("Hello 😀 world", 7);
      assert.equal(sanitized, "Hello ...");
      assert.ok(!sanitized.includes("\uD83D"));

      for (const bad of [-1, Number.NaN, 1.5]) {
        assert.throws(() => sanitizeSnippet("Hello world", bad), RangeError);
      }
    });

    it("applyTotalCharBudget returns verbatim on 0/null, emits exact counts + hint, guards surrogates, and validates limits", () => {
      assert.equal(applyTotalCharBudget("abcdef", 0), "abcdef");
      assert.equal(applyTotalCharBudget("abcdef", null), "abcdef");
      assert.equal(applyTotalCharBudget("abcdef", 10), "abcdef");

      const capped = applyTotalCharBudget("a😀bcde", 2, "pass offset=2");
      assert.equal(capped, "a\n[truncated: showing 1/7 chars; pass offset=2]");
      assert.ok(!capped.includes("\uD83D"));

      const defaultHint = applyTotalCharBudget("abcdef", 3);
      assert.equal(defaultHint, "abc\n[truncated: showing 3/6 chars; pass maxTotalChars=0 for full]");

      for (const bad of [-1, Number.NaN, 1.5]) {
        assert.throws(() => applyTotalCharBudget("abcdef", bad), RangeError);
      }
    });

    it("escapeMdTableCell collapses newlines/tabs and escapes pipes", () => {
      assert.equal(escapeMdTableCell("line1 | col\r\nline2\tcol2"), "line1 \\| col line2 col2");
    });
  });

  describe("formatSearchHistoryMarkdown", () => {
    it("returns explicit zero-match notification when results array is empty", () => {
      assert.equal(formatSearchHistoryMarkdown("find-bugs", []), 'No matching history turns found for "find-bugs".');
    });

    it("formats search results into a compact 1-line numbered markdown list and collapses query newlines", () => {
      const mockResults: SearchHistoryResult[] = [
        {
          sessionId: "105081dd-a4e8-4b79-983e-267df2d178ab",
          turnIndex: 23,
          title: "Session title",
          projectPath: "/d/Projects/chronicle-mcp",
          score: 0.95,
          matchedUserPrompt: "test user prompt\nwith multiple lines",
          matchedAssistantSnippet: "assistant snippet",
          matchedField: "user",
          createdAt: 1700000000,
          conversationLink: "conversation://105081dd-a4e8-4b79-983e-267df2d178ab",
        },
        {
          sessionId: "829fc62c-4705-4dce-99dc-2dfd4a8592b9",
          turnIndex: 5,
          title: "Subagent session",
          role: "researcher",
          score: 0.88,
          matchedUserPrompt: "non-empty user prompt",
          matchedAssistantSnippet: "Found 3 relevant files",
          matchedField: "assistant",
          createdAt: 1700001000,
          conversationLink: "conversation://829fc62c-4705-4dce-99dc-2dfd4a8592b9",
        },
      ];

      const markdown = formatSearchHistoryMarkdown("progressive\n# injected\tdisclosure", mockResults, "hybrid");

      assert.ok(
        markdown.startsWith('# Search Results for "progressive # injected disclosure" (2 hits, mode: hybrid)\n\n'),
      );
      assert.ok(markdown.includes('1. [105081dd:T23] (chronicle-mcp) - "test user prompt with multiple lines"'));
      assert.ok(markdown.includes('2. [829fc62c:T5] (role:researcher) - "Found 3 relevant files"'));
    });

    it("honors maxFieldChars=0 verbatim in search markdown", () => {
      const longText = "x".repeat(250);
      const md = formatSearchHistoryMarkdown(
        "q",
        [
          {
            sessionId: "105081dd-a4e8-4b79-983e-267df2d178ab",
            turnIndex: 1,
            title: "t",
            score: 1,
            matchedUserPrompt: longText,
            matchedAssistantSnippet: "",
            createdAt: 1,
            conversationLink: "conversation://105081dd-a4e8-4b79-983e-267df2d178ab",
          },
        ],
        "keyword",
        0,
      );
      assert.ok(md.includes(`"${longText}"`));
    });
  });

  describe("formatListSessionsMarkdown", () => {
    it("returns explicit zero-session notification when sessions array is empty", () => {
      assert.equal(formatListSessionsMarkdown([]), "No indexed sessions found.");
    });

    it("formats sessions into compact 1-line markdown with error, in_flight, interrupted, orphaned, and lastToolExecuted badges", () => {
      const mockSessions: SessionData[] = [
        {
          id: "105081dd-a4e8-4b79-983e-267df2d178ab",
          adapter: "antigravity",
          title: "Progressive Disclosure Optimization",
          projectPath: "d:\\Projects\\chronicle-mcp",
          totalTurns: 34,
          totalSteps: 857,
          errorCount: 0,
          createdAt: 1700000000,
          firstPrompt: "init",
        },
        {
          id: "829fc62c-4705-4dce-99dc-2dfd4a8592b9",
          adapter: "antigravity",
          title: "Single Error Session",
          projectPath: "d:/Projects/chronicle-mcp",
          totalTurns: 10,
          totalSteps: 40,
          errorCount: 1,
          createdAt: 1700001000,
          firstPrompt: "init",
          lifecycle: { status: "in_flight", hasTurnCompletion: false, lastToolExecuted: "read_file" },
        },
        {
          id: "94564142-f134-4c4e-ba46-1abb0f786c90",
          adapter: "cursor",
          title: "Multiple Errors Session",
          projectPath: null,
          totalTurns: 5,
          totalSteps: 20,
          errorCount: 4,
          createdAt: 1700002000,
          firstPrompt: "init",
          lifecycle: { status: "interrupted_mid_turn", hasTurnCompletion: false, lastToolExecuted: "run_command" },
        },
      ];

      const markdown = formatListSessionsMarkdown(mockSessions, "workspace");

      assert.ok(markdown.startsWith("# Indexed Sessions (3 sessions, scope: workspace)\n\n"));
      assert.ok(
        markdown.includes(
          '1. [105081dd] (chronicle-mcp) - "Progressive Disclosure Optimization" (34 turns, 857 steps)',
        ),
      );
      assert.ok(
        markdown.includes(
          '2. [829fc62c] (chronicle-mcp) - "Single Error Session" (10 turns, 40 steps, 1 error, in_flight, lastTool: read_file)',
        ),
      );
      assert.ok(
        markdown.includes(
          '3. [94564142] (cursor) - "Multiple Errors Session" (5 turns, 20 steps, 4 errors, interrupted, lastTool: run_command)',
        ),
      );
    });
  });

  describe("formatToolUsageStatsMarkdown", () => {
    it("returns empty dataset notification for null or empty stats", () => {
      assert.equal(formatToolUsageStatsMarkdown(null), "No tool usage data recorded.");
      assert.equal(
        formatToolUsageStatsMarkdown({
          summary: { totalTools: 0, totalCalls: 0, totalErrors: 0, overallFailureRate: 0 },
          tools: [],
          thrashingTools: [],
        }),
        "No tool usage data recorded.",
      );
    });

    it("formats tool table, escapes pipes/newlines, renders ## Thrashing Loops, and shows topN summary counts", () => {
      const mockReport: ToolUsageReport = {
        summary: {
          totalTools: 5,
          totalCalls: 45,
          totalErrors: 6,
          overallFailureRate: 13.3,
        },
        tools: [
          {
            serverName: "chronicle",
            toolName: "search_history",
            totalCalls: 30,
            errorCount: 0,
            successCount: 30,
            pendingCount: 0,
            failureRate: 0.0,
            avgDurationMs: 45.2,
            maxDurationMs: 90,
            distinctSessions: 3,
          },
          {
            serverName: "github|tools\nsrv",
            toolName: "create|issue\nname",
            totalCalls: 15,
            errorCount: 6,
            successCount: 9,
            pendingCount: 0,
            failureRate: 40.0,
            avgDurationMs: 120.8,
            maxDurationMs: 250,
            distinctSessions: 2,
          },
        ],
        thrashingTools: [
          {
            sessionId: "105081dd-0000-0000-0000-000000000000",
            turnIndex: 12,
            serverName: "github|tools\nsrv",
            toolName: "create|issue\nname",
            consecutiveFailures: 3,
            sampleError: "line1 | col\nline2",
          },
        ],
      };

      const markdown = formatToolUsageStatsMarkdown(mockReport, 0);

      assert.ok(markdown.includes("# Tool Usage & Execution Statistics\n\n"));
      assert.ok(
        markdown.includes(
          "| Tool Name | Server | Calls | Failures | Error Rate (%) | Avg Duration (ms) | Thrashing Loop |",
        ),
      );
      assert.ok(markdown.includes("| search_history | chronicle | 30 | 0 | 0.0% | 45.2 | No |"));
      assert.ok(markdown.includes("| create\\|issue name | github\\|tools srv | 15 | 6 | 40.0% | 120.8 | YES |"));
      assert.ok(markdown.includes("**Total Tool Executions**: 45 across 5 matching tools (showing top 2)."));
      assert.ok(markdown.includes("## Thrashing Loops"));
      assert.ok(
        markdown.includes("| github\\|tools srv::create\\|issue name | [105081dd:T12] | 3 | line1 \\| col line2 |"),
      );
      // Every row in both tables stays on a single line.
      const tableLines = markdown.split("\n").filter((l) => l.startsWith("|"));
      assert.equal(tableLines.length, 7);
    });

    it("defensively formats NaN and missing numeric values", () => {
      const mockReport: ToolUsageReport = {
        summary: { totalTools: 1, totalCalls: 0, totalErrors: 0, overallFailureRate: 0 },
        tools: [
          {
            serverName: "custom",
            toolName: "broken_tool",
            totalCalls: 0,
            errorCount: 0,
            successCount: 0,
            pendingCount: 0,
            failureRate: NaN,
            avgDurationMs: NaN,
            maxDurationMs: null,
            distinctSessions: 0,
          },
        ],
        thrashingTools: [],
      };

      const markdown = formatToolUsageStatsMarkdown(mockReport);
      assert.ok(markdown.includes("| broken_tool | custom | 0 | 0 | 0.0% | 0.0 | No |"));
      assert.ok(markdown.includes("**Total Tool Executions**: 0 across 1 tools."));
    });
  });

  describe("formatQueryStepsMarkdown & formatProjectsMarkdown", () => {
    it("renders query_steps groups and rows with pipe escaping", () => {
      const steps: QueryStepRow[] = [
        {
          sessionId: "sess-12345678",
          turnIndex: 2,
          stepIndex: 4,
          category: "execution",
          kind: "mcp",
          status: "ERROR",
          serverName: "srv",
          toolName: "read|file",
          filePath: "src/a.ts",
          toolDurationMs: 42,
          errorMessage: "err1 | err2\nline2",
        },
      ];
      const md = formatQueryStepsMarkdown(
        {
          steps,
          groups: [{ key: "srv|read", count: 1, errorCount: 1 }],
          totalCount: 1,
          hasMore: false,
        },
        { groupBy: "tool", maxFieldChars: 0 },
      );
      assert.ok(md.includes("## Summary by tool"));
      assert.ok(md.includes("| srv\\|read | 1 | 1 |"));
      assert.ok(
        md.includes("| [sess-123:T2:S4] | execution | srv::read\\|file src/a.ts | ERROR | 42 | err1 \\| err2 line2 |"),
      );
    });

    it("renders projects table", () => {
      const md = formatProjectsMarkdown([
        {
          projectPath: "d:/Projects/demo|app",
          isActiveProject: true,
          sessionCount: 3,
          errorSessionCount: 1,
          totalTurns: 12,
          totalTokens: 5000,
          lastActiveAt: 1000,
          adapters: ["antigravity"],
        },
      ]);
      assert.ok(md.includes("# Indexed Projects (1)"));
      assert.ok(md.includes("| d:/Projects/demo\\|app | YES | 3 | 1 | 12 | 5,000 | antigravity |"));
    });
  });

  describe("projectFields & schema lockstep", () => {
    it("keeps presentation field tuples locked with Zod contract schemas", () => {
      assert.deepEqual([...SessionFieldSchema.options], [...SESSION_FIELDS]);
      assert.deepEqual([...SearchFieldSchema.options], [...SEARCH_FIELDS]);
      assert.deepEqual([...StepFieldSchema.options], [...STEP_FIELDS]);
      assert.deepEqual([...BenchmarkFieldSchema.options], [...BENCHMARK_FIELDS]);
    });

    it("returns empty array for empty inputs when fields are valid or omitted", () => {
      assert.deepEqual(projectFields([]), []);
      assert.deepEqual(projectFields([], ["sessionId"], "search"), []);
    });

    it("throws RangeError on forbidden or invalid fields even when items is empty or entityType is omitted", () => {
      assert.throws(() => projectFields([], ["__proto__"]), RangeError);
      assert.throws(() => projectFields([], ["constructor"]), RangeError);
      assert.throws(() => projectFields([], ["prototype"]), RangeError);
      assert.throws(() => projectFields([], ["unknownField"], "search"), RangeError);
    });

    it("projects default compact fields for search entities and honors matchedField === 'assistant'", () => {
      const items = [
        {
          sessionId: "105081dd",
          turnIndex: 1,
          title: "Title",
          score: 0.9,
          matchedUserPrompt: "User prompt",
          matchedAssistantSnippet: "Assistant snippet",
          matchedField: "assistant",
          role: "coder",
          projectPath: "/root",
          createdAt: 1000,
        },
      ];

      const projected = projectFields(items, undefined, "search");
      assert.equal(projected.length, 1);
      assert.deepEqual(Object.keys(projected[0]), [
        "sessionId",
        "turnIndex",
        "score",
        "snippet",
        "role",
        "projectPath",
      ]);
      assert.equal(projected[0].snippet, "Assistant snippet");
    });

    it("rejects legacy alias 'id' in search projection and projects canonical 'sessionId'", () => {
      const items = [
        {
          sessionId: "105081dd",
          turnIndex: 4,
          matchedUserPrompt: "Hello world",
          matchedAssistantSnippet: "Hi there",
        },
      ];

      assert.throws(
        () => projectFields(items, "id, turnIndex, snippet", "search"),
        (err: unknown) => err instanceof RangeError && err.message.includes("id") && err.message.includes("sessionId"),
      );

      const projected = projectFields(items, "sessionId, turnIndex, snippet", "search");
      assert.deepEqual(Object.keys(projected[0]), ["sessionId", "turnIndex", "snippet"]);
      assert.equal(projected[0].sessionId, "105081dd");
      assert.equal(projected[0].snippet, "Hello world");
    });

    it("projects canonical camelCase session fields and rejects snake_case or unbacked keys", () => {
      const items = [
        {
          id: "session-123",
          title: "Session 123",
          totalTurns: 15,
          totalSteps: 45,
          projectPath: "/workspace",
          lifecycle: { status: "completed", hasTurnCompletion: true },
          errorCount: 2,
          totalTokens: 1200,
          parentId: null,
          rootId: "session-123",
          depth: 0,
        },
      ];

      const projectedCamel = projectFields(
        items,
        ["id", "totalTurns", "projectPath", "lifecycle", "errorCount", "totalTokens", "parentId", "rootId", "depth"],
        "session",
      );
      assert.deepEqual(projectedCamel[0], {
        id: "session-123",
        totalTurns: 15,
        projectPath: "/workspace",
        lifecycle: { status: "completed", hasTurnCompletion: true },
        errorCount: 2,
        totalTokens: 1200,
        parentId: null,
        rootId: "session-123",
        depth: 0,
      });

      assert.throws(
        () => projectFields(items, "id, total_turns, project_path", "session"),
        (err: unknown) =>
          err instanceof RangeError && err.message.includes("total_turns") && err.message.includes("project_path"),
      );

      // Verify snake_case input properties are never silently bridged to camelCase keys.
      const snakeOnly = [{ id: "s1", total_turns: 99, project_path: "/snake" }];
      const notBridged = projectFields(snakeOnly, ["id", "totalTurns", "projectPath"], "session");
      assert.equal(notBridged[0].totalTurns, undefined);
      assert.equal(notBridged[0].projectPath, undefined);

      // Verify unbacked column name throws RangeError.
      assert.throws(() => projectFields(items, ["turnErrorCount"], "session"), RangeError);
    });

    it("projects step and benchmark whitelist fields with explicit resolver mappings", () => {
      const stepRows: QueryStepRow[] = [
        {
          sessionId: "s1",
          turnIndex: 1,
          stepIndex: 3,
          category: "execution",
          kind: "mcp",
          status: "ERROR",
          toolDurationMs: 250,
          toolArgs: '{"a":1}',
          toolResult: "boom",
          errorMessage: "Failed",
        },
      ];
      const projectedSteps = projectFields(
        stepRows,
        ["sessionId", "turnIndex", "stepIndex", "durationMs", "input", "output", "error"],
        "step",
      );
      assert.deepEqual(projectedSteps[0], {
        sessionId: "s1",
        turnIndex: 1,
        stepIndex: 3,
        durationMs: 250,
        input: '{"a":1}',
        output: "boom",
        error: "Failed",
      });

      const benchRows: SessionBenchmarkMetrics[] = [
        {
          sessionId: "b1",
          title: "Bench",
          adapter: "antigravity",
          role: "lead",
          projectPath: "/repo",
          totalTurns: 5,
          totalSteps: 20,
          durationMs: 1500,
          cumulativeInputTokens: 1000,
          estimatedOutputTokens: 250,
          cacheHitTokens: 600,
          cacheMissTokens: 400,
          cacheHitRate: 60,
          estimatedCostSavings: 54,
          peakContextSize: 500,
          currentContextSize: 300,
          checkpointsCount: 1,
          errorStepsCount: 2,
          toolCallsCount: 8,
          hasDetailedSteps: true,
          topTools: [],
        },
      ];
      const projectedBench = projectFields(
        benchRows,
        [
          "inputTokens",
          "outputTokens",
          "totalTokens",
          "costSavingsPercent",
          "errorCount",
          "toolCount",
          "adapter",
          "role",
          "projectPath",
          "topTools",
        ],
        "benchmark",
      );
      assert.deepEqual(projectedBench[0], {
        inputTokens: 1000,
        outputTokens: 250,
        totalTokens: 1250,
        costSavingsPercent: 54,
        errorCount: 2,
        toolCount: 8,
        adapter: "antigravity",
        role: "lead",
        projectPath: "/repo",
        topTools: [],
      });
    });

    it("throws RangeError listing all rejected prototype, unknown, and alias keys in search projection", () => {
      const items = [{ sessionId: "105081dd", turnIndex: 1, title: "Test" }];

      assert.throws(
        () => projectFields(items, ["__proto__", "constructor", "prototype", "unknownField", "sessionId"], "search"),
        (err: unknown) =>
          err instanceof RangeError &&
          err.message.includes("__proto__") &&
          err.message.includes("constructor") &&
          err.message.includes("prototype") &&
          err.message.includes("unknownField"),
      );
    });

    it("creates new immutable objects without mutating source objects", () => {
      const source = { sessionId: "105081dd", turnIndex: 1, title: "Original" };
      const projected = projectFields([source], ["sessionId", "title"], "search");

      projected[0].title = "Mutated";
      assert.equal(source.title, "Original");
    });
  });

  describe("formatRelationshipTreeMarkdown & formatSessionBenchmarksMarkdown", () => {
    it("renders mandate, inbox, relationship tree, and escaped benchmark tables (including empty group and N/A duration)", () => {
      const relMd = formatRelationshipTreeMarkdown({
        sessionId: "root-12345678",
        rootSessionId: "root-12345678",
        current: {
          id: "root-12345678",
          adapter: "antigravity",
          title: "Root session",
          createdAt: 1000,
          totalTurns: 2,
          mandate: "Coordinate\nreview",
          inbox: {
            pendingCount: 1,
            undelivered: [{ id: "m1", sender: "worker-1", content: "Report ready" }],
          },
          lifecycle: { status: "completed", hasTurnCompletion: true },
        },
        parent: null,
        ancestors: [],
        children: [
          {
            id: "child-abcdef12",
            adapter: "antigravity",
            title: "Child worker",
            role: "researcher",
            createdAt: 1100,
            totalTurns: 1,
            lifecycle: { status: "completed", hasTurnCompletion: true },
            children: [],
          },
        ],
        siblings: [],
      });
      assert.ok(relMd.includes("# Session Hierarchy for `root-12345678`"));
      assert.ok(relMd.includes("[CURRENT / ROOT]"));
      assert.ok(relMd.includes("[researcher]"));
      assert.ok(relMd.includes('mandate: "Coordinate review"'));
      assert.ok(relMd.includes('inbox: 1 pending [worker-1: "Report ready"]'));

      const benchMd = formatSessionBenchmarksMarkdown(
        [
          {
            sessionId: "sess-11112222",
            title: "Alpha | Title\n# Injected",
            totalSteps: 10,
            toolCallsCount: 4,
            durationMs: null,
            cumulativeInputTokens: 1000,
            cacheHitTokens: 600,
            cacheMissTokens: 400,
            cacheHitRate: 60,
            estimatedCostSavings: 54,
            peakContextSize: 500,
            currentContextSize: 300,
            checkpointsCount: 1,
            estimatedOutputTokens: 200,
            errorStepsCount: 0,
            hasDetailedSteps: true,
          },
        ],
        {
          groups: [
            { name: "Grp A | B\n# Injected", sessionIds: ["sess-11112222"] },
            { name: "Empty | B\n# Injected", sessionIds: ["missing-id"] },
          ],
          maxFieldChars: 0,
        },
      );
      assert.ok(benchMd.includes("## Group Comparison"));
      assert.ok(benchMd.includes("**Grp A \\| B # Injected** (1 sessions)"));
      assert.ok(benchMd.includes("**Empty \\| B # Injected**"));
      assert.ok(benchMd.includes("Alpha \\| Title # Injected"));
      assert.ok(benchMd.includes("| N/A |"));
      assert.ok(!benchMd.includes("N/As"));
      assert.ok(!benchMd.includes("\n# Injected"));
      assert.ok(benchMd.includes("54.0%"));
    });

    it("renders multi-level ancestor/sibling and parent/sibling relationship trees", () => {
      const baseNode = (id: string, title: string) => ({
        id,
        adapter: "antigravity",
        title,
        createdAt: 1000,
        totalTurns: 1,
        lifecycle: { status: "completed" as const, hasTurnCompletion: true as const },
      });

      const withAncestors = formatRelationshipTreeMarkdown({
        sessionId: "curr-11111111",
        rootSessionId: "root-00000000",
        current: baseNode("curr-11111111", "Current"),
        parent: baseNode("par-22222222", "Parent"),
        ancestors: [baseNode("root-00000000", "Root"), baseNode("par-22222222", "Parent")],
        children: [{ ...baseNode("kid-33333333", "Child"), children: [] }],
        siblings: [baseNode("sib-44444444", "Sibling")],
      });
      assert.ok(withAncestors.includes("[ROOT]"));
      assert.ok(withAncestors.includes("[ANCESTOR]"));
      assert.ok(withAncestors.includes("[CURRENT]"));
      assert.ok(withAncestors.includes("[SIBLING]"));

      const withParentOnly = formatRelationshipTreeMarkdown({
        sessionId: "curr-11111111",
        rootSessionId: "par-22222222",
        current: baseNode("curr-11111111", "Current"),
        parent: baseNode("par-22222222", "Parent"),
        ancestors: [],
        children: [{ ...baseNode("kid-33333333", "Child"), children: [] }],
        siblings: [baseNode("sib-44444444", "Sibling")],
      });
      assert.ok(withParentOnly.includes("[PARENT]"));
      assert.ok(withParentOnly.includes("[CURRENT]"));
      assert.ok(withParentOnly.includes("[SIBLING]"));
    });
  });
});
