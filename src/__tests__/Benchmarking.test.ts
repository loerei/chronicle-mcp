import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SessionData, type StepData, ToolDomainError, type TurnData } from "../adapters/types.js";
import { SqliteHistoryStore, setStore } from "../db.js";
import { type EmbeddingClient, getEmbeddingClient, setEmbeddingClient } from "../embeddings.js";
import { analyzeSteps, computeSessionBenchmarks, searchHistory, simulateCaching } from "../search.js";
import { MockEmbeddingClient } from "./doubles/MockEmbeddingClient.js";

describe("Benchmarking Logic", () => {
  let sqliteStore: SqliteHistoryStore;
  let originalEmbeddingClient: EmbeddingClient;

  beforeEach(() => {
    originalEmbeddingClient = getEmbeddingClient();
    sqliteStore = new SqliteHistoryStore(":memory:");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setEmbeddingClient(originalEmbeddingClient);
    sqliteStore.close();
    setStore(null as unknown as SqliteHistoryStore);
  });

  it("should calculate session benchmark metrics and caching simulation correctly", async () => {
    const store = sqliteStore;
    setStore(store);

    const sessionId = "bench-session-1";

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Hello",
        assistantResponse: "ResponseOne",
        turnText: "Hello ResponseOne",
        inputTokens: 5,
        outputTokens: 10,
        thinkingTokens: 0,
        toolCount: 1,
        errorCount: 0,
      },
      {
        turnIndex: 2,
        userPrompt: "Hello again",
        assistantResponse: "ResponseTwo",
        turnText: "Hello again ResponseTwo",
        inputTokens: 15,
        outputTokens: 10,
        thinkingTokens: 0,
        toolCount: 0,
        errorCount: 1,
      },
    ];

    const steps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        category: "user",
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "Hello",
        createdAt: 1700000000000,
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        category: undefined,
        type: "PLANNER_RESPONSE",
        toolName: "test_tool",
        toolArgs: JSON.stringify({}),
        status: "DONE",
        content: "ResponseOne",
        createdAt: 1700000002000,
      },
      {
        stepIndex: 2,
        turnIndex: 2,
        category: "user",
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "Hello again",
        createdAt: 1700000003000,
      },
      {
        stepIndex: 3,
        turnIndex: 2,
        category: "agent",
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "ERROR",
        content: "ResponseTwo",
        createdAt: 1700000005000,
      },
    ];

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "Bench Session",
      projectPath: "/projects/bench",
      createdAt: 1700000000000,
      firstPrompt: "Hello",
      secondPrompt: "",
    };

    store.saveSession(session, turns, steps);

    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);

    const m = benchmarks[0];
    assert.strictEqual(m.sessionId, sessionId);
    assert.strictEqual(m.title, "Bench Session");
    assert.strictEqual(m.totalSteps, 4);
    assert.strictEqual(m.totalTurns, 2);
    assert.strictEqual(m.toolCallsCount, 1);
    assert.strictEqual(m.errorStepsCount, 1);
    assert.strictEqual(m.hasDetailedSteps, true);

    // Verify prompt caching metrics are calculated
    assert.ok(m.cumulativeInputTokens > 0);
    assert.ok(m.cacheHitTokens > 0);
    assert.ok(m.cacheMissTokens > 0);
    assert.ok(m.cacheHitRate > 0 && m.cacheHitRate < 100);
    assert.ok(m.estimatedCostSavings > 0 && m.estimatedCostSavings < 100);
    assert.ok(m.estimatedOutputTokens > 0);
  });

  it("should fallback to turn metrics estimation when no steps are present", async () => {
    const store = sqliteStore;
    setStore(store);

    const sessionId = "bench-session-2";

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "Turn-only Session",
      projectPath: "/projects/bench",
      createdAt: 1700000000000,
      firstPrompt: "Chunk prompt",
      secondPrompt: "",
    };

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Chunk prompt",
        assistantResponse: "Response text",
        turnText: "Chunk prompt Response text",
        inputTokens: 10,
        outputTokens: 20,
        thinkingTokens: 5,
        toolCount: 0,
        errorCount: 0,
      },
    ];

    store.saveSession(session, turns, []);

    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);

    const m = benchmarks[0];
    assert.strictEqual(m.sessionId, sessionId);
    assert.strictEqual(m.totalTurns, 1);
    assert.strictEqual(m.toolCallsCount, 0);
    assert.strictEqual(m.errorStepsCount, 0);
    assert.strictEqual(m.cumulativeInputTokens, 10);
    assert.strictEqual(m.estimatedOutputTokens, 25);
  });

  it("should calculate tool usage statistics correctly", async () => {
    const store = sqliteStore;
    setStore(store);

    const session: SessionData = {
      id: "stats-session-1",
      adapter: "antigravity",
      title: "Stats Session",
      projectPath: "/projects/stats",
      createdAt: 1700000000000,
      firstPrompt: "",
      secondPrompt: "",
    };

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "run tools",
        assistantResponse: "ran tools",
        turnText: "run tools ran tools",
        toolCount: 3,
        errorCount: 0,
      },
    ];

    const steps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        category: "execution",
        toolName: "read_graph",
        serverName: "memory",
        status: "DONE",
        createdAt: 1700000001000,
      },
      {
        stepIndex: 2,
        turnIndex: 1,
        category: "execution",
        toolName: "query",
        serverName: "gitnexus",
        status: "DONE",
        createdAt: 1700000002000,
      },
      {
        stepIndex: 3,
        turnIndex: 1,
        category: "execution",
        toolName: "query",
        serverName: "gitnexus",
        status: "DONE",
        createdAt: 1700000003000,
      },
    ];

    store.saveSession(session, turns, steps);

    const { getToolUsageStats } = await import("../search.js");
    const report = await getToolUsageStats({ limit: 5, projectPath: "/projects/stats" });

    assert.strictEqual(report.summary.totalCalls, 3);
    assert.strictEqual(report.summary.totalErrors, 0);

    const memStat = report.tools.find((t) => t.toolName === "read_graph" && t.serverName === "memory");
    assert.ok(memStat);
    assert.strictEqual(memStat.totalCalls, 1);

    const gitStat = report.tools.find((t) => t.toolName === "query" && t.serverName === "gitnexus");
    assert.ok(gitStat);
    assert.strictEqual(gitStat.totalCalls, 2);
  });

  it("should correctly handle CHECKPOINT steps in caching simulation and peakContextSize", async () => {
    const store = sqliteStore;
    setStore(store);

    const sessionId = "checkpoint-session-1";

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "First turn question",
        assistantResponse: "First turn response",
        turnText: "First turn question First turn response",
      },
      {
        turnIndex: 2,
        userPrompt: "Second turn question",
        assistantResponse: "Second turn response",
        turnText: "Second turn question Second turn response",
      },
    ];

    const steps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "First turn question",
        createdAt: 1700000000000,
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "First turn response",
        createdAt: 1700000001000,
      },
      {
        stepIndex: 2,
        turnIndex: 1,
        type: "CHECKPOINT",
        source: "SYSTEM",
        status: "DONE",
        content: "{{ CHECKPOINT 1 }} Summary of truncated content",
        createdAt: 1700000002000,
      },
      {
        stepIndex: 3,
        turnIndex: 2,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "Second turn question",
        createdAt: 1700000003000,
      },
      {
        stepIndex: 4,
        turnIndex: 2,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "Second turn response",
        createdAt: 1700000004000,
      },
    ];

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "Checkpoint Session",
      projectPath: "/projects/ckpt",
      createdAt: 1700000000000,
      firstPrompt: "First turn question",
      secondPrompt: "",
    };

    store.saveSession(session, turns, steps);

    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);

    const m = benchmarks[0];
    assert.strictEqual(m.sessionId, sessionId);
    assert.strictEqual(m.totalSteps, 5);
    assert.ok(m.peakContextSize > 0);
    assert.ok(m.cumulativeInputTokens > 0);
  });

  it("should accurately calculate 2-layer category StepData benchmark metrics (cumulative input, peak context, cache hit rate)", async () => {
    const store = sqliteStore;
    setStore(store);

    const sessionId = "2layer-bench-session";

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Find artifacts from /write-a-request",
        assistantResponse: "Found 5 artifacts in history.",
        turnText: "Find artifacts from /write-a-request Found 5 artifacts in history.",
        inputTokens: 10,
        outputTokens: 30,
        thinkingTokens: 50,
        toolCount: 2,
        errorCount: 0,
        durationMs: 5000,
      },
    ];

    const steps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        stepOrder: 1,
        category: "user",
        status: "DONE",
        content: "Find artifacts from /write-a-request",
        createdAt: 1700000000000,
      },
      {
        stepIndex: 2,
        turnIndex: 1,
        stepOrder: 2,
        category: "execution",
        toolName: "search_history",
        serverName: "chronicle",
        status: "DONE",
        toolArgs: JSON.stringify({ query: "write-a-request" }),
        toolResult: JSON.stringify([{ id: "art-1" }, { id: "art-2" }]),
        createdAt: 1700000001000,
      },
      {
        stepIndex: 3,
        turnIndex: 1,
        stepOrder: 3,
        category: "execution",
        toolName: "get_session_artifacts",
        serverName: "chronicle",
        status: "DONE",
        toolArgs: JSON.stringify({ sessionId: "art-1" }),
        toolResult: JSON.stringify([{ name: "request_1.md" }]),
        createdAt: 1700000002000,
      },
      {
        stepIndex: 4,
        turnIndex: 1,
        stepOrder: 4,
        category: "agent",
        status: "DONE",
        content: "Found 5 artifacts in history.",
        thinking: "Let me summarize the 5 artifacts clearly.",
        createdAt: 1700000004000,
      },
    ];

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "2-Layer Benchmark Session",
      projectPath: "/projects/chronicle",
      createdAt: 1700000000000,
      firstPrompt: "Find artifacts from /write-a-request",
    };

    store.saveSession(session, turns, steps);

    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);

    const m = benchmarks[0];
    assert.strictEqual(m.sessionId, sessionId);
    assert.strictEqual(m.totalSteps, 4);
    assert.strictEqual(m.totalTurns, 1);
    assert.strictEqual(m.toolCallsCount, 2);
    assert.strictEqual(m.errorStepsCount, 0);

    // Verify accurate non-zero cumulative input tokens and peak context
    assert.ok(m.cumulativeInputTokens > 10, "Cumulative input must be greater than user prompt tokens");
    assert.ok(m.peakContextSize > 10, "Peak context must be greater than user prompt tokens");
    assert.ok(m.peakContextSize <= m.cumulativeInputTokens, "Peak context must be <= cumulative input");
    assert.ok(m.estimatedOutputTokens >= 80, "Output tokens must include dialogue + thinking");
    assert.ok(m.cacheHitTokens >= 0);
    assert.ok(m.cacheHitRate >= 0);
    assert.ok(m.cacheHitRate <= 100);
    assert.ok(m.estimatedCostSavings >= 0);
    assert.ok(m.estimatedCostSavings <= 100);
  });

  it("should deterministically compute multi-session benchmarks and bounded hybrid search results", async () => {
    setStore(sqliteStore);
    const mockEmbedding = new MockEmbeddingClient();
    setEmbeddingClient(mockEmbedding);

    // Seed 10 multi-turn sessions (5 turns each)
    const sessionIds: string[] = [];
    for (let s = 1; s <= 10; s++) {
      const sId = `perf-session-${s}`;
      sessionIds.push(sId);

      const turns: TurnData[] = [];
      const steps: StepData[] = [];

      for (let t = 1; t <= 5; t++) {
        const text = `Turn ${t} question for session ${s}`;
        const vec = (await mockEmbedding.embed([text]))[0];
        turns.push({
          turnIndex: t,
          userPrompt: text,
          assistantResponse: `Turn ${t} response for session ${s}`,
          turnText: `${text} Turn ${t} response for session ${s}`,
          turnVector: vec,
          inputTokens: 100 * t,
          outputTokens: 50 * t,
          thinkingTokens: 20 * t,
          toolCount: 1,
          errorCount: 0,
          durationMs: 500,
          createdAt: 1000 + t * 1000,
        });

        steps.push({
          stepIndex: (t - 1) * 2 + 1,
          turnIndex: t,
          stepOrder: 1,
          category: "execution",
          toolName: "read_file",
          serverName: "default_api",
          filePath: `src/file_${t}.ts`,
          status: "DONE",
          createdAt: 1000 + t * 1000 + 100,
        });
      }

      sqliteStore.saveSession(
        {
          id: sId,
          adapter: "antigravity",
          title: `Performance Session ${s}`,
          projectPath: "d:/projects/bench-perf",
          createdAt: 1000,
          lastActiveAt: 6000,
          firstPrompt: `Turn 1 question for session ${s}`,
        },
        turns,
        steps,
      );
    }

    // Deterministic behavioral verification across all 10 seeded sessions
    const benchmarks = await computeSessionBenchmarks(sessionIds);
    assert.strictEqual(benchmarks.length, 10);

    for (let i = 0; i < sessionIds.length; i++) {
      const m = benchmarks[i];
      assert.strictEqual(m.sessionId, sessionIds[i]);
      assert.strictEqual(m.totalTurns, 5);
      assert.strictEqual(m.totalSteps, 5);
      assert.strictEqual(m.toolCallsCount, 5);
      assert.strictEqual(m.errorStepsCount, 0);
      assert.strictEqual(m.hasDetailedSteps, true);
      assert.ok(m.cumulativeInputTokens > 0);
      assert.ok(m.peakContextSize > 0);
      assert.ok(m.peakContextSize <= m.cumulativeInputTokens);
    }

    // Repeated computation must be strictly deterministic with zero drift
    const benchmarksRepeat = await computeSessionBenchmarks(sessionIds);
    assert.deepStrictEqual(benchmarksRepeat, benchmarks);

    // Bounded operation check: single query embedding call and bounded result limit
    let embedCallCount = 0;
    const origEmbed = mockEmbedding.embed.bind(mockEmbedding);
    mockEmbedding.embed = async (texts: string[]) => {
      embedCallCount++;
      return origEmbed(texts);
    };

    const hits = await searchHistory({
      query: "Turn 1 question for session 1",
      mode: "hybrid",
      limit: 5,
    });
    assert.strictEqual(embedCallCount, 1, "Hybrid search should issue exactly one embedding call per query");
    assert.strictEqual(hits.results.length, 5, "Hybrid search must enforce requested limit across 50 indexed turns");
    assert.strictEqual(hits.results[0].sessionId, "perf-session-1");
    assert.strictEqual(hits.results[0].turnIndex, 1);
  });

  it("should generate interactive HTML line chart HTML string correctly", async () => {
    const { generateInteractiveContextChartHtml } = await import("../search.js");
    const steps: StepData[] = [
      { stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "Hello" },
      { stepIndex: 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "Hi" },
      { stepIndex: 2, type: "CHECKPOINT", source: "SYSTEM", status: "DONE", content: "{{ CHECKPOINT 1 }}" },
    ];

    const html = generateInteractiveContextChartHtml("test-chart-id", "Test Session Chart", steps);
    assert.ok(html.includes("<!DOCTYPE html>"));
    assert.ok(html.includes("Context Window Timeline"));
    assert.ok(html.includes("'CHECKPOINT ' + checkpointNum"));
    assert.ok(html.includes("test-chart-id"));
    assert.ok(html.includes("svg"));
  });

  it("should include cumulative output tokens area chart elements in generated HTML", async () => {
    const { generateInteractiveContextChartHtml } = await import("../search.js");
    const steps: StepData[] = [
      { stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "Hello world" },
      { stepIndex: 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "Response one" },
      { stepIndex: 2, type: "MCP_TOOL", source: "SYSTEM", status: "DONE", content: "Tool result" },
      { stepIndex: 3, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "Response two" },
    ];

    const html = generateInteractiveContextChartHtml("output-test-id", "Output Token Test", steps);

    assert.ok(html.includes('id="output-area"'), "Missing output-area polygon");
    assert.ok(html.includes('id="output-line"'), "Missing output-line polyline");
    assert.ok(html.includes('id="output-area-gradient"'), "Missing output-area-gradient");
    assert.ok(html.includes("#ef4444"), "Missing red color for output chart");
    assert.ok(html.includes('id="toggle-output"'), "Missing toggle-output checkbox");
    assert.ok(html.includes("Cumulative Output Area"), "Missing Cumulative Output Area label");
    assert.ok(html.includes("Cumulative Output"), "Missing Cumulative Output in tooltip");
    assert.ok(html.includes('id="pinned-output"'), "Missing pinned-output element");
    assert.ok(html.includes("Total Output"), "Missing Total Output stat badge");
    assert.ok(html.includes("outputContext"), "Missing outputContext in pointsData");
  });

  it("should compute correct cumulative output token values across step types", async () => {
    const { generateInteractiveContextChartHtml } = await import("../search.js");
    const steps: StepData[] = [
      { stepIndex: 0, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "Hello world" },
      { stepIndex: 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "Response one" },
      { stepIndex: 2, type: "MCP_TOOL", source: "MODEL", status: "DONE", content: "Tool result with many tokens" },
      {
        stepIndex: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "Response two",
        thinking: "Internal reasoning",
      },
      { stepIndex: 4, type: "CHECKPOINT", source: "SYSTEM", status: "DONE", content: "{{ CHECKPOINT 1 }}" },
      { stepIndex: 5, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "Response three" },
    ];

    const html = generateInteractiveContextChartHtml("cumval-test", "Cumulative Values Test", steps);

    const b64Match = html.match(/const pointsDataB64 = "([^"]+)"/);
    assert.ok(b64Match, "Expected base64-encoded pointsData in HTML");
    const pointsData = JSON.parse(Buffer.from(b64Match[1], "base64").toString("utf-8"));

    assert.strictEqual(pointsData.length, 6, "Should have 6 data points");

    for (let i = 1; i < pointsData.length; i++) {
      assert.ok(
        pointsData[i].outputContext >= pointsData[i - 1].outputContext,
        `outputContext must be monotonic: step ${i} (${pointsData[i].outputContext}) < step ${i - 1} (${pointsData[i - 1].outputContext})`,
      );
    }

    assert.strictEqual(pointsData[0].outputContext, 0, "USER_INPUT should not contribute to cumulative output");
    assert.strictEqual(
      pointsData[2].outputContext,
      pointsData[1].outputContext,
      "MCP_TOOL step should not increase cumulative output even with source=MODEL",
    );
    assert.ok(pointsData[1].outputContext > 0, "First PLANNER_RESPONSE should contribute output tokens");
    assert.ok(
      pointsData[3].outputContext > pointsData[2].outputContext,
      "PLANNER_RESPONSE with thinking should increase cumulative output",
    );
    assert.ok(
      pointsData[5].outputContext > pointsData[3].outputContext,
      "Cumulative output should keep growing after CHECKPOINT",
    );
    assert.ok(
      pointsData[5].context < pointsData[3].context,
      "Context window should drop after CHECKPOINT while output keeps growing",
    );

    const finalOutput = pointsData[pointsData.length - 1].outputContext;
    assert.ok(html.includes(`Total Output`), "Total Output badge must be present");
    assert.ok(
      html.includes(finalOutput.toLocaleString()),
      `Total Output badge should show ${finalOutput.toLocaleString()}`,
    );
  });

  it("should accurately benchmark and chart 2-layer session steps with system CHECKPOINT and category metadata", async () => {
    const { generateInteractiveContextChartHtml, computeSessionBenchmarks } = await import("../search.js");
    setStore(sqliteStore);

    const sessionId = "2layer-ckpt-benchmark-session";
    const steps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        stepOrder: 1,
        category: "user",
        status: "DONE",
        content: "Implement feature X with 50 tokens",
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        stepOrder: 2,
        category: "agent",
        status: "DONE",
        content: "I will call the search tool",
        thinking: "Planning tool execution",
      },
      {
        stepIndex: 2,
        turnIndex: 1,
        stepOrder: 3,
        category: "execution",
        kind: "native",
        toolName: "find_by_name",
        toolArgs: '{"Pattern":"*.ts"}',
        status: "DONE",
        toolResult: "file1.ts\nfile2.ts\nfile3.ts",
      },
      {
        stepIndex: 3,
        turnIndex: 1,
        stepOrder: 4,
        category: "agent",
        status: "DONE",
        content: "Here are the files found in workspace",
      },
      {
        stepIndex: 4,
        turnIndex: 2,
        stepOrder: 1,
        category: "system",
        status: "DONE",
        content: "{{ CHECKPOINT 1 }}\n **The earlier parts of this conversation have been truncated",
      },
      { stepIndex: 5, turnIndex: 2, stepOrder: 2, category: "user", status: "DONE", content: "Continue next step" },
      {
        stepIndex: 6,
        turnIndex: 2,
        stepOrder: 3,
        category: "agent",
        status: "DONE",
        content: "Done with feature implementation",
      },
    ];

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Implement feature X with 50 tokens",
        assistantResponse: "Here are the files found in workspace",
        turnSummary: "Implement feature X with 50 tokens",
        turnText: "Implement feature X with 50 tokens Here are the files found in workspace",
        inputTokens: 10,
        outputTokens: 20,
        thinkingTokens: 10,
        toolCount: 1,
        errorCount: 0,
        durationMs: 1000,
        isUndone: false,
        createdAt: 1000,
      },
      {
        turnIndex: 2,
        userPrompt: "Continue next step",
        assistantResponse: "Done with feature implementation",
        turnSummary: "Continue next step",
        turnText: "Continue next step Done with feature implementation",
        inputTokens: 5,
        outputTokens: 15,
        thinkingTokens: 0,
        toolCount: 0,
        errorCount: 0,
        durationMs: 500,
        isUndone: false,
        createdAt: 2000,
      },
    ];

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "2-Layer Checkpoint Test",
      projectPath: "/projects/test",
      createdAt: 1000,
      firstPrompt: "Implement feature X",
    };

    sqliteStore.saveSession(session, turns, steps);

    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);
    const m = benchmarks[0];

    // Checkpoint should bound peak context and cumulative input
    assert.ok(m.cumulativeInputTokens > 0);
    assert.ok(m.peakContextSize > 0);
    assert.ok(m.currentContextSize > 0);
    assert.ok(m.currentContextSize <= m.peakContextSize);
    assert.strictEqual(m.checkpointsCount, 1, "Should count exactly 1 checkpoint in 2-layer session");
    assert.ok(m.peakContextSize <= m.cumulativeInputTokens);
    assert.ok(m.estimatedOutputTokens > 0);

    // Chart HTML verification
    const html = generateInteractiveContextChartHtml(sessionId, session.title, steps);
    assert.ok(html.includes("Checkpoints: <strong>1</strong>"), "Chart should report 1 checkpoint detected");
    assert.ok(html.includes("'CHECKPOINT ' + checkpointNum"), "Chart should render CHECKPOINT marker client-side");

    const b64Match = html.match(/const pointsDataB64 = "([^"]+)"/);
    assert.ok(b64Match);
    const pointsData = JSON.parse(Buffer.from(b64Match[1], "base64").toString("utf-8"));

    assert.strictEqual(pointsData.length, 7);
    assert.strictEqual(pointsData[4].isCkpt, true, "Step 4 must be flagged as checkpoint");
    assert.strictEqual(pointsData[0].isConv, true, "Step 0 must be flagged as conversational");
    assert.strictEqual(pointsData[5].isConv, true, "Step 5 must be flagged as conversational");
    assert.ok(pointsData[4].context < pointsData[3].context, "Context window must drop after checkpoint");
    assert.ok(pointsData[6].outputContext > 0, "Cumulative output must be non-zero");

    // Prefix-lookup verification for computeSessionBenchmarks
    const prefixBenchmarks = await computeSessionBenchmarks([sessionId.slice(0, 8)]);
    assert.strictEqual(prefixBenchmarks.length, 1);
    assert.strictEqual(prefixBenchmarks[0].sessionId, sessionId);
    assert.strictEqual(prefixBenchmarks[0].totalSteps, 7);
    assert.ok(prefixBenchmarks[0].cumulativeInputTokens > 0);
  });

  it("should preserve step.type CHECKPOINT in SqliteHistoryStore and recognize Antigravity compaction headers", async () => {
    const { computeSessionBenchmarks } = await import("../search.js");
    setStore(sqliteStore);

    const sessionId = "antigravity-compaction-session-123";
    const steps: StepData[] = [
      { stepIndex: 0, turnIndex: 1, stepOrder: 1, category: "user", status: "DONE", content: "Do some complex task" },
      { stepIndex: 1, turnIndex: 1, stepOrder: 2, category: "agent", status: "DONE", content: "Working on it" },
      {
        stepIndex: 2,
        turnIndex: 2,
        stepOrder: 1,
        category: "system",
        type: "CHECKPOINT",
        status: "DONE",
        content: "# Resuming from a compaction\n\nYou are continuing work on the task described above...",
      },
      { stepIndex: 3, turnIndex: 2, stepOrder: 2, category: "user", status: "DONE", content: "Proceed with step 2" },
      { stepIndex: 4, turnIndex: 2, stepOrder: 3, category: "agent", status: "DONE", content: "Completed step 2" },
    ];

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Do some complex task",
        assistantResponse: "Working on it",
        turnText: "Do some complex task Working on it",
        inputTokens: 10,
        outputTokens: 20,
        toolCount: 0,
        errorCount: 0,
      },
      {
        turnIndex: 2,
        userPrompt: "Proceed with step 2",
        assistantResponse: "Completed step 2",
        turnText: "Proceed with step 2 Completed step 2",
        inputTokens: 5,
        outputTokens: 15,
        toolCount: 0,
        errorCount: 0,
      },
    ];

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "Antigravity Compaction Checkpoint Test",
      createdAt: 1000,
      firstPrompt: "Do some complex task",
    };

    sqliteStore.saveSession(session, turns, steps);

    // Verify roundtrip from SQLite
    const retrievedSteps = sqliteStore.getSteps(sessionId);
    assert.strictEqual(retrievedSteps.length, 5);
    const checkpointStep = retrievedSteps.find((s) => s.stepIndex === 2);
    assert.ok(checkpointStep, "Checkpoint step must exist");
    assert.strictEqual(checkpointStep.type, "CHECKPOINT", "Retrieved step must have type CHECKPOINT");

    // Verify benchmarking detects it
    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);
    assert.strictEqual(benchmarks[0].checkpointsCount, 1, "Should count exactly 1 checkpoint");
  });

  it("uses exact server-side usage tokens when steps have tokenSource='exact'", async () => {
    setStore(sqliteStore);
    const sessionId = "bench-exact-usage-1";

    const steps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        category: "user",
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "Hi",
        createdAt: 1000,
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        category: "agent",
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "Reply 1",
        createdAt: 2000,
        inputTokens: 21481,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        contextTokens: 21481,
        thinkingTokens: 238,
        outputTokens: 249,
        tokenSource: "exact",
      },
      {
        stepIndex: 2,
        turnIndex: 2,
        category: "system",
        type: "CHECKPOINT",
        status: "DONE",
        content: "{{ CHECKPOINT 1 }}",
        createdAt: 2500,
      },
      {
        stepIndex: 3,
        turnIndex: 2,
        category: "agent",
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "Reply 2",
        createdAt: 3000,
        inputTokens: 3409,
        cacheReadTokens: 237215,
        cacheWriteTokens: 0,
        contextTokens: 240624,
        thinkingTokens: 18,
        outputTokens: 154,
        tokenSource: "exact",
      },
    ];

    const turns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Hi",
        assistantResponse: "Reply 1",
        turnText: "Hi Reply 1",
        inputTokens: 21481,
        outputTokens: 249,
        thinkingTokens: 238,
        toolCount: 0,
        errorCount: 0,
      },
      {
        turnIndex: 2,
        userPrompt: "",
        assistantResponse: "Reply 2",
        turnText: "Reply 2",
        inputTokens: 3409,
        outputTokens: 154,
        thinkingTokens: 18,
        toolCount: 0,
        errorCount: 0,
      },
    ];

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "Exact Usage Bench",
      createdAt: 1000,
      firstPrompt: "Hi",
    };

    sqliteStore.saveSession(session, turns, steps);

    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);
    const m = benchmarks[0];

    assert.strictEqual(m.cumulativeInputTokens, 21481 + 240624);
    assert.strictEqual(m.cacheHitTokens, 237215);
    assert.strictEqual(m.cacheMissTokens, 21481 + 3409);
    assert.strictEqual(m.estimatedOutputTokens, 249 + 238 + 154 + 18);
    assert.strictEqual(m.currentContextSize, 240624 + 154 + 18);
    assert.strictEqual(m.peakContextSize, 240624 + 154 + 18);
    assert.strictEqual(m.checkpointsCount, 1);
    assert.ok(m.cacheHitRate > 90 && m.cacheHitRate < 91, `Expected ~90.5% cache hit rate, got ${m.cacheHitRate}`);
  });

  it("handles missing optional exact token fields and keeps historical peak above final context", async () => {
    setStore(sqliteStore);
    const sessionId = "bench-exact-usage-fallback-1";

    const steps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        category: "agent",
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "Peak step",
        createdAt: 1000,
        inputTokens: 1000,
        cacheReadTokens: 9000,
        tokenSource: "exact",
      },
      {
        stepIndex: 1,
        turnIndex: 2,
        category: "agent",
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "Post-compaction step",
        createdAt: 2000,
        cacheReadTokens: 500,
        outputTokens: 100,
        tokenSource: "exact",
      },
    ];

    const session: SessionData = {
      id: sessionId,
      adapter: "antigravity",
      title: "Exact Usage Fallback Bench",
      createdAt: 1000,
      firstPrompt: "Start",
    };

    sqliteStore.saveSession(session, [], steps);

    const benchmarks = await computeSessionBenchmarks([sessionId]);
    assert.strictEqual(benchmarks.length, 1);
    const m = benchmarks[0];

    assert.strictEqual(m.cumulativeInputTokens, 10000 + 500);
    assert.strictEqual(m.cacheHitTokens, 9500);
    assert.strictEqual(m.cacheMissTokens, 1000);
    assert.strictEqual(m.estimatedOutputTokens, 100);
    assert.strictEqual(m.peakContextSize, 10000);
    assert.strictEqual(m.currentContextSize, 600);
  });

  it("does not double-count thinking tokens or inflate output with toolResult in fallback simulateCaching", async () => {
    const store = sqliteStore;
    setStore(store);

    const sessionId = "fallback-math-no-double-count";
    const thinkingText = "Deep reasoning tokens. ".repeat(40);
    const toolResultText = "HUGE_TOOL_RESULT_PAYLOAD ".repeat(200);
    const toolArgsText = JSON.stringify({ path: "src/index.ts" });

    const steps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        category: "user",
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "Inspect src/index.ts",
        createdAt: 1000,
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        category: "agent",
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "Reading file.",
        thinking: thinkingText,
        createdAt: 1100,
      },
      {
        stepIndex: 2,
        turnIndex: 1,
        category: "execution",
        type: "MCP_TOOL",
        status: "DONE",
        toolName: "read_file",
        serverName: "fs",
        toolArgs: toolArgsText,
        toolResult: toolResultText,
        createdAt: 1200,
      },
    ];

    store.saveSession(
      {
        id: sessionId,
        adapter: "antigravity",
        title: "Fallback Math Test",
        createdAt: 1000,
        firstPrompt: "Inspect src/index.ts",
      },
      [],
      steps,
    );

    const [m] = await computeSessionBenchmarks([sessionId]);
    const { estimateTokensFromText } = await import("../adapters/utils.js");
    const expectedAgentOut = estimateTokensFromText(`Reading file.\n${thinkingText}`);
    const expectedToolOut = estimateTokensFromText(`read_file fs ${toolArgsText}`);

    // Output must NOT double-count thinking and must NOT include toolResultText
    assert.strictEqual(m.estimatedOutputTokens, expectedAgentOut + expectedToolOut);
    assert.ok(m.estimatedOutputTokens < estimateTokensFromText(toolResultText));
  });

  it("maps session ID prefixes to canonical IDs in grouped benchmarks and disambiguates multi-session chartOutput", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { loadConfig } = await import("../config.js");
    const { createChronicleServer } = await import("../index.js");
    const { ErrorEnvelopeSchema } = await import("../tools/contracts.js");

    const store = sqliteStore;
    const idA = "aaaa1111-0000-4000-8000-000000000001";
    const idB = "bbbb2222-0000-4000-8000-000000000002";
    const colA = "abcdef12-1111-4000-8000-000000000001";
    const colB = "abcdef12-2222-4000-8000-000000000002";
    const rootSub = "subroot1-0000-4000-8000-000000000001";
    const subCol1 = "subcol12-1111-4000-8000-000000000001";
    const subCol2 = "subcol12-2222-4000-8000-000000000002";
    const undoneSess = "undone01-0000-4000-8000-000000000001";

    for (const [id, title, parentId, rootId] of [
      [idA, "Session A", undefined, undefined],
      [idB, "Session B", undefined, undefined],
      [colA, "Collider Alpha", undefined, undefined],
      [colB, "Collider Beta", undefined, undefined],
      [rootSub, "Subtree Root", undefined, rootSub],
      [subCol1, "Subtree Child One", rootSub, rootSub],
      [subCol2, "Subtree Child Two", rootSub, rootSub],
    ] as const) {
      store.saveSession(
        {
          id,
          adapter: "antigravity",
          title,
          createdAt: 1000,
          firstPrompt: "hi",
          ...(parentId ? { parentId } : {}),
          ...(rootId ? { rootId } : {}),
        },
        [],
        [
          { stepIndex: 0, turnIndex: 1, category: "user", status: "DONE", content: `user-${title}`, createdAt: 1000 },
          { stepIndex: 1, turnIndex: 1, category: "agent", status: "DONE", content: `agent-${title}`, createdAt: 1100 },
        ],
      );
    }

    const hugeActiveContent = "active-payload-".repeat(20);
    const hugeUndoneContent = "undone-payload-".repeat(20);
    store.saveSession(
      { id: undoneSess, adapter: "antigravity", title: "Undone Session", createdAt: 1000, firstPrompt: "hi" },
      [],
      [
        {
          stepIndex: 0,
          turnIndex: 1,
          category: "user",
          status: "DONE",
          content: hugeActiveContent,
          isUndone: false,
          createdAt: 1000,
        },
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "agent",
          status: "DONE",
          content: hugeUndoneContent,
          isUndone: true,
          createdAt: 1100,
        },
      ],
    );

    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpServer = createChronicleServer(loadConfig([], {}), {
      store,
      adapters: [],
      embeddingClient: new MockEmbeddingClient(),
      closeStore: () => {},
    });
    const client = new Client({ name: "bench-chart-client", version: "1.0.0" });
    await Promise.all([mcpServer.connect(sTrans), client.connect(cTrans)]);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-chart-multi-"));
    try {
      // 1. Standard prefix resolution + .html multi-session path derivation (no .html_<id>.html)
      const chartBase = path.join(tmpDir, "report.html");
      const res = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: [idA.slice(0, 8), idB.slice(0, 8)],
          groups: [
            { name: "Group A", sessionIds: [idA.slice(0, 8)] },
            { name: "Group B", sessionIds: [idB.slice(0, 8)] },
          ],
          chartOutput: chartBase,
        },
      });
      const text = (res.content as Array<{ text: string }>)[0].text;
      assert.ok(text.includes("**Group A** (1 sessions)"));
      assert.ok(text.includes("**Group B** (1 sessions)"));
      assert.ok(fs.existsSync(path.join(tmpDir, "report_aaaa1111.html")));
      assert.ok(fs.existsSync(path.join(tmpDir, "report_bbbb2222.html")));
      assert.strictEqual(fs.existsSync(path.join(tmpDir, "report.html_aaaa1111.html")), false);

      // 2. Prefix collision disambiguation across colliding 8-char prefixes
      const colDir = path.join(tmpDir, "collisions");
      const colRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: [colA, colB],
          chartOutput: `${colDir}${path.sep}`,
        },
      });
      assert.ok(!colRes.isError);
      const colPathA = path.join(colDir, `context_chart_${colA}.html`);
      const colPathB = path.join(colDir, `context_chart_${colB}.html`);
      assert.ok(fs.existsSync(colPathA));
      assert.ok(fs.existsSync(colPathB));
      assert.ok(fs.readFileSync(colPathA, "utf-8").includes("Collider Alpha"));
      assert.ok(fs.readFileSync(colPathB, "utf-8").includes("Collider Beta"));

      // 3. Directory-intent ending in .html/ and extensionless multi-session base path
      const htmlDir = path.join(tmpDir, "charts.html");
      const dirRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: [idA, idB],
          chartOutput: `${htmlDir}${path.sep}`,
        },
      });
      assert.ok(!dirRes.isError);
      assert.ok(fs.existsSync(path.join(htmlDir, "context_chart_aaaa1111.html")));
      assert.ok(fs.existsSync(path.join(htmlDir, "context_chart_bbbb2222.html")));
      assert.strictEqual(fs.existsSync(path.join(tmpDir, "charts._aaaa1111.html")), false);

      const extlessBase = path.join(tmpDir, "extless");
      const extlessRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: [idA, idB],
          chartOutput: extlessBase,
        },
      });
      assert.ok(!extlessRes.isError);
      assert.ok(fs.existsSync(path.join(tmpDir, "extless_aaaa1111.html")));
      assert.ok(fs.existsSync(path.join(tmpDir, "extless_bbbb2222.html")));

      // 4. groups-only chartOutput (omitting top-level sessionIds)
      const groupsDir = path.join(tmpDir, "groups-only");
      const groupsRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          groups: [{ name: "Only Group", sessionIds: [idA, idB] }],
          chartOutput: `${groupsDir}${path.sep}`,
        },
      });
      assert.ok(!groupsRes.isError);
      assert.ok(fs.existsSync(path.join(groupsDir, "context_chart_aaaa1111.html")));
      assert.ok(fs.existsSync(path.join(groupsDir, "context_chart_bbbb2222.html")));

      // 5. includeSubtree: true with colliding child prefixes
      const subtreeDir = path.join(tmpDir, "subtree");
      const subRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: [rootSub],
          includeSubtree: true,
          chartOutput: `${subtreeDir}${path.sep}`,
        },
      });
      assert.ok(!subRes.isError);
      assert.ok(fs.existsSync(path.join(subtreeDir, "context_chart_subroot1.html")));
      assert.ok(fs.existsSync(path.join(subtreeDir, `context_chart_${subCol1}.html`)));
      assert.ok(fs.existsSync(path.join(subtreeDir, `context_chart_${subCol2}.html`)));

      // 6. zstdDecompressSync parity (no 2x decompression) & zero decompression of is_undone=1 rows
      const zstdSpy = vi.spyOn(zlib, "zstdDecompressSync");
      await client.callTool({
        name: "get_session_benchmarks",
        arguments: { sessionIds: [undoneSess] },
      });
      const baselineCalls = zstdSpy.mock.calls.length;
      zstdSpy.mockClear();

      const undoneChart = path.join(tmpDir, "undone.html");
      const undoneRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: { sessionIds: [undoneSess], chartOutput: undoneChart },
      });
      assert.ok(!undoneRes.isError);
      assert.strictEqual(zstdSpy.mock.calls.length, baselineCalls);
      const undoneChartHtml = fs.readFileSync(undoneChart, "utf-8");
      assert.strictEqual(undoneChartHtml.includes("undone-payload-"), false);
      zstdSpy.mockRestore();

      // 7. Out-of-root and NTFS ADS chartOutput rejected before fs.statSync
      const statSpy = vi.spyOn(fs, "statSync");
      const outsideChart = process.platform === "win32" ? "C:\\Windows\\System32\\drivers\\etc\\hosts" : "/etc/hosts";
      const outsideRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: { sessionIds: [idA], chartOutput: outsideChart },
      });
      assert.strictEqual(outsideRes.isError, true);
      const outsideCode = ErrorEnvelopeSchema.parse(JSON.parse((outsideRes.content as Array<{ text: string }>)[0].text))
        .error.code;
      assert.strictEqual(outsideCode, "PATH_BLOCKED");
      assert.strictEqual(statSpy.mock.calls.filter(([p]) => String(p).toLowerCase().includes("hosts")).length, 0);

      const adsRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: { sessionIds: [idA], chartOutput: "chart:stream.html" },
      });
      assert.strictEqual(adsRes.isError, true);
      const adsCode = ErrorEnvelopeSchema.parse(JSON.parse((adsRes.content as Array<{ text: string }>)[0].text)).error
        .code;
      assert.strictEqual(adsCode, "INVALID_OUTPUT_PATH");
      assert.strictEqual(statSpy.mock.calls.filter(([p]) => String(p).includes(":stream")).length, 0);
      statSpy.mockRestore();

      // 8. realpathSync throwing ELOOP maps to IO_ERROR (never STORE_ERROR)
      const loopTarget = path.join(tmpDir, "eloop-chart.html");
      const realRp = fs.realpathSync.bind(fs);
      vi.spyOn(fs, "realpathSync").mockImplementation((p) => {
        if (String(p).includes("eloop-chart")) {
          throw Object.assign(new Error("symlink loop"), { code: "ELOOP" });
        }
        return realRp(p);
      });
      const eloopRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: { sessionIds: [idA], chartOutput: loopTarget },
      });
      assert.strictEqual(eloopRes.isError, true);
      const eloopCode = ErrorEnvelopeSchema.parse(JSON.parse((eloopRes.content as Array<{ text: string }>)[0].text))
        .error.code;
      assert.strictEqual(eloopCode, "IO_ERROR");
    } finally {
      await client.close();
      await mcpServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("escapes XSS payloads in generated chart HTML with CSP header and zero innerHTML sinks", async () => {
    const { generateInteractiveContextChartHtml } = await import("../search.js");
    const xssSessionId = `<script>alert(1)</script>`;
    const xssTitle = `<img src=x onerror=alert(2)>`;
    const xssTool = `"><svg onload=alert(3)>`;
    const xssSource = `</script><script>alert(4)</script>`;

    const steps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        category: "execution",
        type: "MCP_TOOL",
        source: xssSource,
        status: "DONE",
        toolName: xssTool,
        toolArgs: "{}",
        createdAt: 1000,
      },
    ];

    const html = generateInteractiveContextChartHtml(xssSessionId, xssTitle, steps);
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'));
    assert.ok(!html.includes(".innerHTML"));
    assert.ok(!html.includes(xssSessionId));
    assert.ok(!html.includes(xssTitle));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes("&lt;img src=x onerror=alert(2)&gt;"));
  });

  it("matches exact O(1) simulateCaching arithmetic on non-zero checkpoint steps", () => {
    const steps: StepData[] = [
      { stepIndex: 0, turnIndex: 1, category: "system", type: "CHECKPOINT", status: "DONE", content: "ckpt" },
      { stepIndex: 1, turnIndex: 1, category: "user", status: "DONE", content: "user" },
      { stepIndex: 2, turnIndex: 1, category: "agent", status: "DONE", content: "model1" },
      { stepIndex: 3, turnIndex: 1, category: "agent", status: "DONE", content: "model2" },
    ];
    const ctx = [100, 50, 20, 30];
    const out = [0, 0, 20, 30];
    const res = simulateCaching(steps, ctx, out);

    assert.strictEqual(res.cumulativeInputTokens, 320);
    assert.strictEqual(res.cacheHitTokens, 170);
    assert.strictEqual(res.cacheMissTokens, 150);
    assert.strictEqual(res.peakContextSize, 170);
    assert.strictEqual(res.currentContextSize, 200);
    assert.strictEqual(res.checkpointsCount, 1);
    assert.deepStrictEqual(res.checkpointStepIndices, [0]);
  });

  it("tracks tokenSource, cacheWriteTokens, thinkingTokens, undone counts, missingSessionIds, MIXED_TOKEN_SOURCES, subtree, toolBreakdown, groups, and fields", async () => {
    const store = sqliteStore;
    setStore(store);

    const exactId = "bench-v3-exact-root";
    const childId = "bench-v3-exact-child";
    const estId = "bench-v3-estimated-1";

    store.saveSession(
      {
        id: exactId,
        adapter: "antigravity",
        title: "Exact Root",
        role: "Lead",
        projectPath: "/repo/demo",
        createdAt: 1000,
        firstPrompt: "start",
      },
      [
        {
          turnIndex: 1,
          userPrompt: "active",
          assistantResponse: "ok",
          inputTokens: 100,
          outputTokens: 20,
          thinkingTokens: 5,
          isUndone: false,
          createdAt: 1000,
        },
        {
          turnIndex: 2,
          userPrompt: "undone",
          assistantResponse: "gone",
          inputTokens: 9999,
          outputTokens: 9999,
          thinkingTokens: 9999,
          isUndone: true,
          createdAt: 1500,
        },
      ],
      [
        {
          stepIndex: 0,
          turnIndex: 1,
          category: "agent",
          status: "DONE",
          content: "reply",
          inputTokens: 100,
          cacheReadTokens: 40,
          cacheWriteTokens: 15,
          contextTokens: 155,
          outputTokens: 20,
          thinkingTokens: 5,
          tokenSource: "exact",
          createdAt: 1000,
        },
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "execution",
          kind: "mcp",
          serverName: "github",
          toolName: "list_issues",
          status: "DONE",
          toolDurationMs: 25,
          createdAt: 1100,
        },
        {
          stepIndex: 2,
          turnIndex: 2,
          category: "agent",
          status: "DONE",
          content: "undone step",
          inputTokens: 8888,
          contextTokens: 8888,
          outputTokens: 8888,
          thinkingTokens: 8888,
          tokenSource: "exact",
          isUndone: true,
          createdAt: 1500,
        },
      ],
    );

    store.saveSession(
      {
        id: childId,
        adapter: "antigravity",
        title: "Exact Child",
        parentId: exactId,
        rootId: exactId,
        depth: 1,
        createdAt: 1200,
        firstPrompt: "sub",
      },
      [{ turnIndex: 1, userPrompt: "sub", assistantResponse: "done", createdAt: 1200 }],
      [
        {
          stepIndex: 0,
          turnIndex: 1,
          category: "agent",
          status: "DONE",
          content: "subreply",
          inputTokens: 50,
          cacheReadTokens: 10,
          cacheWriteTokens: 5,
          contextTokens: 65,
          outputTokens: 10,
          thinkingTokens: 2,
          tokenSource: "exact",
          createdAt: 1200,
        },
      ],
    );

    store.saveSession(
      {
        id: estId,
        adapter: "cursor",
        title: "Estimated Session",
        createdAt: 2000,
        firstPrompt: "hello",
      },
      [{ turnIndex: 1, userPrompt: "hello", assistantResponse: "world", thinkingTokens: 12, createdAt: 2000 }],
      [
        { stepIndex: 0, turnIndex: 1, category: "user", status: "DONE", content: "hello", createdAt: 2000 },
        { stepIndex: 1, turnIndex: 1, category: "agent", status: "DONE", content: "world", createdAt: 2100 },
      ],
    );

    // Groups without top-level sessionIds + missing ID + mixed sources + tool breakdown
    const resp = await computeSessionBenchmarks(
      {
        groups: [
          { name: "Exact", sessionIds: [exactId] },
          { name: "Est", sessionIds: [estId, "missing-bench-xyz"] },
        ],
        includeToolBreakdown: true,
        topTools: 5,
      },
      { store },
    );

    expect(resp.missingSessionIds).toEqual(["missing-bench-xyz"]);
    expect(resp.warnings.some((w) => w.code === "MISSING_SESSIONS_SKIPPED")).toBe(true);
    expect(resp.warnings.some((w) => w.code === "MIXED_TOKEN_SOURCES")).toBe(true);
    expect(resp.metrics).toHaveLength(2);

    const exactM = resp.metrics.find((m) => m.sessionId === exactId);
    expect(exactM?.tokenSource).toBe("exact");
    expect(exactM?.exactStepCount).toBe(1);
    expect(exactM?.cacheWriteTokens).toBe(15);
    expect(exactM?.thinkingTokens).toBe(5);
    expect(exactM?.undoneTurnCount).toBe(1);
    expect(exactM?.undoneStepCount).toBe(1);
    expect(exactM?.totalTurns).toBe(1);
    expect(exactM?.totalSteps).toBe(2);
    expect(exactM?.cumulativeInputTokens).toBe(155);
    expect(exactM?.adapter).toBe("antigravity");
    expect(exactM?.role).toBe("Lead");
    expect(exactM?.projectPath).toBe("/repo/demo");
    expect(exactM?.topTools?.length).toBeGreaterThan(0);

    const estM = resp.metrics.find((m) => m.sessionId === estId);
    expect(estM?.tokenSource).toBe("estimated");
    expect(estM?.thinkingTokens).toBe(12);
    expect(estM?.cacheWriteTokens).toBe(0);
    expect(Number.isNaN(estM?.durationMs)).toBe(false);

    // Subtree rollup
    const subResp = await computeSessionBenchmarks({ sessionIds: [exactId], includeSubtree: true }, { store });
    expect(subResp.metrics).toHaveLength(1);
    expect(subResp.metrics[0].subtreeSessionCount).toBe(2);
    expect(subResp.metrics[0].cumulativeInputTokens).toBe(220);
    expect(subResp.metrics[0].cacheWriteTokens).toBe(20);
    expect(subResp.metrics[0].thinkingTokens).toBe(7);

    // fields projection
    const projResp = await computeSessionBenchmarks(
      { sessionIds: [exactId], includeToolBreakdown: true, fields: ["sessionId", "adapter", "role", "topTools"] },
      { store },
    );
    expect(Object.keys(projResp.metrics[0]).sort()).toEqual(["adapter", "role", "sessionId", "topTools"]);

    // Guard analyzeSteps / durationMs against createdAt: Number.NaN
    const nanAnalysis = analyzeSteps([
      { stepIndex: 0, turnIndex: 1, category: "user", status: "DONE", content: "a", createdAt: 1000 },
      { stepIndex: 1, turnIndex: 1, category: "agent", status: "DONE", content: "b", createdAt: Number.NaN },
    ]);
    expect(nanAnalysis.minCreatedAt).toBe(1000);
    expect(nanAnalysis.maxCreatedAt).toBe(1000);
    expect(Number.isNaN(nanAnalysis.maxCreatedAt - nanAnalysis.minCreatedAt)).toBe(false);

    const nanStore = {
      resolveSessionIdDetailed: (id: string) => ({ status: "exact" as const, id }),
      getSession: (id: string) => ({
        id,
        adapter: "cursor",
        title: "NaN Timestamp",
        createdAt: 1000,
        firstPrompt: "x",
      }),
      getTurns: () => [],
      getSteps: () => [
        { stepIndex: 0, turnIndex: 1, category: "user" as const, status: "DONE", content: "x", createdAt: Number.NaN },
      ],
    } as unknown as typeof store;
    const nanResp = await computeSessionBenchmarks({ sessionIds: ["nan-ts-1"] }, { store: nanStore });
    expect(nanResp.metrics[0].durationMs).toBeNull();
  });

  it("skips zstd decompression on exact-token sessions without non-CHECKPOINT system steps and overlays only system content otherwise", async () => {
    const store = sqliteStore;
    setStore(store);

    const noSysId = "bench-zstd-no-sys";
    const withSysId = "bench-zstd-with-sys";
    const bigBody = "Z".repeat(300);

    store.saveSession(
      { id: noSysId, adapter: "antigravity", title: "No Sys", createdAt: 1000, firstPrompt: "hi" },
      [],
      [
        { stepIndex: 0, turnIndex: 1, category: "user", status: "DONE", content: bigBody, createdAt: 1000 },
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "agent",
          status: "DONE",
          content: bigBody,
          inputTokens: 100,
          contextTokens: 100,
          outputTokens: 20,
          tokenSource: "exact",
          createdAt: 1100,
        },
      ],
    );

    store.saveSession(
      { id: withSysId, adapter: "antigravity", title: "With Sys", createdAt: 1000, firstPrompt: "hi" },
      [],
      [
        { stepIndex: 0, turnIndex: 1, category: "user", status: "DONE", content: bigBody, createdAt: 1000 },
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "agent",
          status: "DONE",
          content: bigBody,
          inputTokens: 100,
          contextTokens: 100,
          outputTokens: 20,
          tokenSource: "exact",
          createdAt: 1100,
        },
        {
          stepIndex: 5,
          turnIndex: 2,
          category: "system",
          type: "SYSTEM_NOTE",
          status: "DONE",
          content: `# Resuming from a compaction\n${bigBody}`,
          createdAt: 1200,
        },
      ],
    );

    const spy = vi.spyOn(zlib, "zstdDecompressSync");

    spy.mockClear();
    const r1 = await computeSessionBenchmarks({ sessionIds: [noSysId] }, { store });
    expect(spy).toHaveBeenCalledTimes(0);
    expect(r1.metrics[0].checkpointsCount).toBe(0);

    spy.mockClear();
    const r2 = await computeSessionBenchmarks({ sessionIds: [withSysId] }, { store });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r2.metrics[0].checkpointsCount).toBe(1);
    expect(r2.metrics[0].checkpointStepIndices).toEqual([5]);
  });

  it("throws AMBIGUOUS_SESSION_ID when benchmark prefix collides", async () => {
    const store = sqliteStore;
    store.saveSession(
      { id: "benchamb-111", adapter: "antigravity", title: "A1", createdAt: 1000, firstPrompt: "1" },
      [],
      [],
    );
    store.saveSession(
      { id: "benchamb-222", adapter: "antigravity", title: "A2", createdAt: 1001, firstPrompt: "2" },
      [],
      [],
    );

    await expect(computeSessionBenchmarks({ sessionIds: ["benchamb"] }, { store })).rejects.toMatchObject({
      name: ToolDomainError.name,
      code: "AMBIGUOUS_SESSION_ID",
    });
  });

  it("invokes onSessionSteps once with active-only steps and precomputed StepAnalysis", async () => {
    const store = sqliteStore;
    const sid = "bench-hook-sess";
    store.saveSession(
      { id: sid, adapter: "antigravity", title: "Hook", createdAt: 1000, firstPrompt: "hi" },
      [],
      [
        { stepIndex: 0, turnIndex: 1, category: "user", status: "DONE", content: "active", createdAt: 1000 },
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "agent",
          status: "DONE",
          content: "undone",
          isUndone: true,
          createdAt: 1100,
        },
      ],
    );

    const received: Array<{ sessionId: string; stepCount: number; hasAnalysis: boolean }> = [];
    const resp = await computeSessionBenchmarks(
      {
        sessionIds: [sid],
        onSessionSteps: (sessionId, steps, analysis) => {
          received.push({
            sessionId,
            stepCount: steps.length,
            hasAnalysis: Boolean(analysis && analysis.stepContextTokens.length === steps.length),
          });
        },
      },
      { store },
    );
    expect(resp.metrics[0].undoneStepCount).toBe(1);
    expect(received).toEqual([{ sessionId: sid, stepCount: 1, hasAnalysis: true }]);
  });

  it("supports O(1) checkpoint reset, precomputedAnalysis reuse, payload toggle, circular toolArgs, safe UTF-16 truncation, unlimited 0/null, and safe timestamps in chart HTML", async () => {
    const benchmarksMod = await import("../search/benchmarks.js");
    const { generateInteractiveContextChartHtml } = await import("../search/chart.js");

    const decodePoints = (html: string) => {
      const m = html.match(/const pointsDataB64 = "([^"]+)";/);
      assert.ok(m, "pointsDataB64 must be embedded in chart HTML");
      return JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as Array<{
        context: number;
        preview: string;
        fullContent: string;
        createdAt: string;
        stepIndex: number;
      }>;
    };

    // 1. Exact O(1) checkpoint reset + precomputedAnalysis reuse (zero duplicate analyzeSteps)
    const ckptSteps: StepData[] = [
      {
        stepIndex: 0,
        turnIndex: 1,
        category: "user",
        status: "DONE",
        content: "A".repeat(400),
        createdAt: 1700000000000,
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        category: "system",
        type: "CHECKPOINT",
        status: "DONE",
        content: "C".repeat(400),
        createdAt: 1700000060000,
      },
      {
        stepIndex: 2,
        turnIndex: 1,
        category: "user",
        status: "DONE",
        content: "D".repeat(200),
        createdAt: Number.POSITIVE_INFINITY,
      },
      { stepIndex: 3, turnIndex: 1, category: "agent", status: "DONE", content: "E".repeat(100), createdAt: 1e16 },
    ];
    const precomputed = benchmarksMod.analyzeSteps(ckptSteps);
    const analyzeSpy = vi.spyOn(benchmarksMod, "analyzeSteps");
    const ckptHtml = generateInteractiveContextChartHtml("ckpt-sess", "Ckpt Test", ckptSteps, {
      precomputedAnalysis: precomputed,
    });
    expect(analyzeSpy).not.toHaveBeenCalled();
    const ckptPoints = decodePoints(ckptHtml);
    expect(ckptPoints[1].context).toBe(precomputed.stepContextTokens[1]);
    expect(ckptPoints[1].context).toBeGreaterThan(0);
    expect(ckptPoints[2].context).toBe(precomputed.stepContextTokens[1] + precomputed.stepContextTokens[2]);
    // Time-of-day present for finite timestamp; N/A for Infinity / out-of-range
    expect(ckptPoints[0].createdAt).toContain(":");
    expect(ckptPoints[2].createdAt).toBe("N/A");
    expect(ckptPoints[3].createdAt).toBe("N/A");

    // 2. Payload toggle (default false retains metadata only; true includes body blocks) + circular toolArgs
    const circular: Record<string, unknown> = { name: "circ" };
    circular.self = circular;
    const toggleStep: StepData = {
      stepIndex: 0,
      turnIndex: 1,
      category: undefined,
      status: "ERROR",
      toolName: "demo_tool",
      serverName: "srv",
      filePath: "src/foo.ts",
      toolDurationMs: 42,
      errorMessage: "boom",
      toolArgs: '{"argKey":"argVal"}',
      toolResult: "result-secret-body",
      thinking: "thinking-secret-body",
      content: "content-secret-body",
      createdAt: 1700000000000,
    };
    const defaultPts = decodePoints(generateInteractiveContextChartHtml("t1", "T", [toggleStep]));
    expect(defaultPts[0].fullContent).toContain("Tool: demo_tool (srv)");
    expect(defaultPts[0].fullContent).toContain("File: src/foo.ts");
    expect(defaultPts[0].fullContent).toContain("Status: ERROR");
    expect(defaultPts[0].fullContent).toContain("Duration: 42ms");
    expect(defaultPts[0].fullContent).toContain("Error: boom");
    expect(defaultPts[0].fullContent).not.toContain("argVal");
    expect(defaultPts[0].fullContent).not.toContain("result-secret-body");
    expect(defaultPts[0].fullContent).not.toContain("thinking-secret-body");
    expect(defaultPts[0].fullContent).not.toContain("content-secret-body");

    const fullPts = decodePoints(
      generateInteractiveContextChartHtml("t1", "T", [toggleStep], { includeChartPayloads: true }),
    );
    expect(fullPts[0].fullContent).toContain("argVal");
    expect(fullPts[0].fullContent).toContain("result-secret-body");
    expect(fullPts[0].fullContent).toContain("thinking-secret-body");
    expect(fullPts[0].fullContent).toContain("content-secret-body");

    const circStep: StepData = {
      ...toggleStep,
      toolArgs: circular as unknown as string,
    };
    expect(() =>
      generateInteractiveContextChartHtml("t-circ", "Circ", [circStep], { includeChartPayloads: true }),
    ).not.toThrow();

    // 3. Unlimited 0/null bypass preserves full text (>150 / >8000 chars); invalid limits throw RangeError
    const longText = "L".repeat(8500);
    const longStep: StepData = {
      stepIndex: 0,
      turnIndex: 1,
      category: "user",
      status: "DONE",
      content: longText,
      createdAt: 1700000000000,
    };
    for (const unlimited of [0, null] as const) {
      const pts = decodePoints(
        generateInteractiveContextChartHtml("t-unlim", "Unlim", [longStep], {
          includeChartPayloads: true,
          maxLabelChars: unlimited,
          maxTooltipChars: unlimited,
        }),
      );
      expect(pts[0].preview).toBe(longText);
      expect(pts[0].fullContent).toContain(longText);
    }
    expect(() => generateInteractiveContextChartHtml("t-bad", "Bad", [longStep], { maxLabelChars: -1 })).toThrow(
      RangeError,
    );
    expect(() => generateInteractiveContextChartHtml("t-bad", "Bad", [longStep], { maxTooltipChars: 1.5 })).toThrow(
      RangeError,
    );

    // 4. Non-BMP emoji boundary leaves zero lone trailing UTF-16 high surrogates
    const emojiStep: StepData = {
      stepIndex: 0,
      turnIndex: 1,
      category: "user",
      status: "DONE",
      content: "😀".repeat(20),
      createdAt: 1700000000000,
    };
    const emojiPts = decodePoints(
      generateInteractiveContextChartHtml("t-emoji", "Emoji", [emojiStep], {
        includeChartPayloads: true,
        maxLabelChars: 5,
        maxTooltipChars: 21,
      }),
    );
    const loneHighSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
    expect(loneHighSurrogateRe.test(emojiPts[0].preview)).toBe(false);
    expect(loneHighSurrogateRe.test(emojiPts[0].fullContent)).toBe(false);

    // 5. Undone rows excluded from pointsDataB64 when driven via onSessionSteps
    const undoneSid = "bench-chart-undone-excl";
    sqliteStore.saveSession(
      { id: undoneSid, adapter: "antigravity", title: "Chart Undone", createdAt: 1000, firstPrompt: "hi" },
      [{ turnIndex: 1, userPrompt: "hi", assistantResponse: "ok", createdAt: 1000 }],
      [
        { stepIndex: 10, turnIndex: 1, category: "user", status: "DONE", content: "active", createdAt: 1000 },
        {
          stepIndex: 20,
          turnIndex: 1,
          category: "user",
          status: "DONE",
          content: "undone",
          isUndone: true,
          createdAt: 1100,
        },
      ],
    );
    let chartFromHook = "";
    const hookResp = await computeSessionBenchmarks(
      {
        sessionIds: [undoneSid],
        onSessionSteps: (sid, steps, analysis) => {
          chartFromHook = generateInteractiveContextChartHtml(sid, "Hook Chart", steps, {
            precomputedAnalysis: analysis,
          });
        },
      },
      { store: sqliteStore },
    );
    expect(hookResp.metrics[0].undoneStepCount).toBe(1);
    const hookPts = decodePoints(chartFromHook);
    expect(hookPts.map((p) => p.stepIndex)).toEqual([10]);
  });
});
