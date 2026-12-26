import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, it } from "vitest";
import { AntigravityAdapter, getAntigravityAdapter, setAntigravityAdapter } from "../adapters/antigravity/index.js";
import { ADAPTERS, formatSessionLink, getSessionArtifactDir } from "../adapters/index.js";
import type { SessionData, StepData, TurnData } from "../adapters/types.js";
import { loadConfig, readPackageVersion } from "../config.js";
import { SqliteHistoryStore, setStore } from "../db.js";
import { type EmbeddingClient, getEmbeddingClient, setEmbeddingClient } from "../embeddings.js";
import { handleChronicleGuide } from "../guide.js";
import { createChronicleServer, handleOutputWrite } from "../index.js";
import { writeConfinedOutput } from "../output.js";
import { ErrorEnvelopeSchema } from "../tools/contracts.js";
import { MockEmbeddingClient } from "./doubles/MockEmbeddingClient.js";

function firstText(res: Record<string, unknown>): string {
  const content = res.content as Array<{ type: string; text: string }>;
  assert.ok(Array.isArray(content) && content.length > 0);
  return content[0].text;
}

describe("Chronicle MCP v3 Tool Query Surface", () => {
  let tempDir: string;
  let brainDir: string;
  let store: SqliteHistoryStore;
  let originalEmbeddingClient: EmbeddingClient;
  let mcpServer: McpServer;
  let client: Client;
  let clientTransport: InMemoryTransport;
  let serverTransport: InMemoryTransport;
  let adapter: AntigravityAdapter;

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    return client.callTool({ name, arguments: args });
  }

  beforeEach(async () => {
    originalEmbeddingClient = getEmbeddingClient();
    setEmbeddingClient(new MockEmbeddingClient());

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-mcp-tools-test-"));
    brainDir = path.join(tempDir, "brain");
    fs.mkdirSync(brainDir, { recursive: true });

    store = new SqliteHistoryStore(":memory:");
    setStore(store);
    adapter = new AntigravityAdapter(brainDir);
    setAntigravityAdapter(adapter);

    [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpServer = createChronicleServer(loadConfig([], {}), {
      store,
      adapters: [adapter],
      embeddingClient: new MockEmbeddingClient(),
      closeStore: () => {},
    });
    client = new Client({ name: "mcp-tools-v3-client", version: "1.0.0" });
    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await mcpServer.close();
    await clientTransport.close();
    await serverTransport.close();
    setEmbeddingClient(originalEmbeddingClient);
    setAntigravityAdapter(null);
    store.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  function populateSampleData() {
    const rootSession: SessionData = {
      id: "root-sess-1",
      adapter: "antigravity",
      title: "Root Architecture Session",
      role: "Architect",
      projectPath: "d:/projects/my-app",
      createdAt: 1000,
      lastActiveAt: 5000,
      firstPrompt: "Design the 2-layer storage model",
      artifacts: ["implementation_plan.md"],
      filesTouched: ["src/db.ts"],
    };

    const rootTurns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Design the 2-layer storage model",
        assistantResponse: "I have designed the storage engine with SQLite.",
        turnText: "Design the 2-layer storage model I have designed the storage engine with SQLite.",
        inputTokens: 100,
        outputTokens: 50,
        thinkingTokens: 20,
        toolCount: 1,
        errorCount: 0,
        createdAt: 1500,
      },
      {
        turnIndex: 2,
        userPrompt: "Run benchmark tests",
        assistantResponse: "Benchmarks completed successfully.",
        turnText: "Run benchmark tests Benchmarks completed successfully.",
        inputTokens: 120,
        outputTokens: 60,
        thinkingTokens: 10,
        toolCount: 2,
        errorCount: 0,
        createdAt: 3000,
      },
      {
        turnIndex: 3,
        userPrompt: "Check for regression",
        assistantResponse: "Regression detected in index.ts.",
        turnText: "Check for regression Regression detected in index.ts.",
        inputTokens: 150,
        outputTokens: 70,
        thinkingTokens: 15,
        toolCount: 1,
        errorCount: 1,
        createdAt: 4500,
      },
    ];

    const rootSteps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        category: "execution",
        toolName: "write_to_file",
        serverName: "default_api",
        filePath: "src/db.ts",
        toolArgs: JSON.stringify({ TargetFile: "src/db.ts" }),
        toolResult: JSON.stringify({ success: true }),
        status: "DONE",
        toolDurationMs: 80,
        createdAt: 1600,
      },
      {
        stepIndex: 2,
        turnIndex: 2,
        category: "execution",
        toolName: "run_command",
        serverName: "default_api",
        toolArgs: JSON.stringify({ CommandLine: "npm test" }),
        toolResult: "Tests passed: 42 passed",
        status: "DONE",
        toolDurationMs: 500,
        createdAt: 3100,
      },
      {
        stepIndex: 3,
        turnIndex: 2,
        category: "execution",
        toolName: "view_file",
        serverName: "default_api",
        filePath: "src/index.ts",
        status: "DONE",
        toolDurationMs: 30,
        createdAt: 3200,
      },
      {
        stepIndex: 4,
        turnIndex: 3,
        category: "execution",
        toolName: "patch_file",
        serverName: "patchitright",
        filePath: "src/index.ts",
        status: "ERROR",
        errorMessage: "Target content not found",
        toolDurationMs: 120,
        createdAt: 4600,
      },
    ];

    const childSession: SessionData = {
      id: "child-sess-1",
      adapter: "antigravity",
      title: "Subagent Test Runner",
      role: "Tester",
      parentId: "root-sess-1",
      rootId: "root-sess-1",
      depth: 1,
      projectPath: "d:/projects/my-app",
      createdAt: 2000,
      lastActiveAt: 4000,
      firstPrompt: "Execute unit tests in isolation",
      artifacts: ["walkthrough.md"],
    };

    const childTurns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Execute unit tests in isolation",
        assistantResponse: "All 15 tests passed.",
        turnText: "Execute unit tests in isolation All 15 tests passed.",
        inputTokens: 80,
        outputTokens: 40,
        thinkingTokens: 5,
        toolCount: 1,
        errorCount: 0,
        createdAt: 2500,
      },
    ];

    const childSteps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        category: "execution",
        toolName: "run_command",
        serverName: "default_api",
        toolArgs: JSON.stringify({ CommandLine: "npm run test:unit" }),
        toolResult: "15 passed",
        status: "DONE",
        toolDurationMs: 300,
        createdAt: 2600,
      },
    ];

    const cleanSession: SessionData = {
      id: "clean-sess-1",
      adapter: "cursor",
      title: "Clean Documentation Session",
      role: "Writer",
      projectPath: "d:/projects/docs",
      createdAt: 6000,
      lastActiveAt: 7000,
      firstPrompt: "Draft README documentation",
      artifacts: ["README.md"],
    };

    const cleanTurns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Draft README documentation",
        assistantResponse: "README.md created.",
        turnText: "Draft README documentation README.md created.",
        inputTokens: 90,
        outputTokens: 60,
        toolCount: 1,
        errorCount: 0,
        createdAt: 6500,
      },
    ];

    const cleanSteps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        category: "execution",
        toolName: "write_to_file",
        serverName: "default_api",
        filePath: "README.md",
        status: "DONE",
        toolDurationMs: 40,
        createdAt: 6600,
      },
    ];

    store.saveSession(rootSession, rootTurns, rootSteps);
    store.saveSession(childSession, childTurns, childSteps);
    store.saveSession(cleanSession, cleanTurns, cleanSteps);

    const rootBrainDir = path.join(brainDir, "root-sess-1");
    fs.mkdirSync(rootBrainDir, { recursive: true });
    fs.writeFileSync(
      path.join(rootBrainDir, "implementation_plan.md"),
      "# Implementation Plan\n\n- [x] Step 1\n- [ ] Step 2\n",
      "utf-8",
    );

    const childBrainDir = path.join(brainDir, "child-sess-1");
    fs.mkdirSync(childBrainDir, { recursive: true });
    fs.writeFileSync(
      path.join(childBrainDir, "walkthrough.md"),
      "# Walkthrough\n\nAll tests passed successfully.\n",
      "utf-8",
    );
  }

  it("1. validates all 8 v3 MCP tool schemas from createChronicleServer", async () => {
    const { tools } = await client.listTools();
    const toolNames = tools.map((t) => t.name).sort();

    assert.deepStrictEqual(toolNames, [
      "get_session_benchmarks",
      "get_tool_usage_stats",
      "inspect_session",
      "list_sessions",
      "query_steps",
      "query_transcript",
      "search_history",
      "sync_history",
    ]);
  });

  it("2. lists sessions with adapter, parentId, hasErrors, pagination filters and v3 object envelope", async () => {
    populateSampleData();

    const resAntigravity = await callTool("list_sessions", { adapter: "antigravity", format: "json" });
    const rowsAntigravity = JSON.parse(firstText(resAntigravity));
    assert.strictEqual(rowsAntigravity.totalCount, 2);
    assert.strictEqual(rowsAntigravity.sessions.length, 2);

    const resRoot = await callTool("list_sessions", { parentId: "root", format: "json" });
    const rowsRoot = JSON.parse(firstText(resRoot)).sessions;
    assert.strictEqual(rowsRoot.length, 2);
    assert.ok(rowsRoot.some((r: { id: string }) => r.id === "root-sess-1"));
    assert.ok(rowsRoot.some((r: { id: string }) => r.id === "clean-sess-1"));

    const resClean = await callTool("list_sessions", { hasErrors: false, format: "json" });
    const rowsClean = JSON.parse(firstText(resClean)).sessions;
    assert.strictEqual(rowsClean.length, 2);
    assert.ok(!rowsClean.some((r: { id: string }) => r.id === "root-sess-1"));

    const resError = await callTool("list_sessions", { hasErrors: true, format: "json" });
    const rowsError = JSON.parse(firstText(resError)).sessions;
    assert.strictEqual(rowsError.length, 1);
    assert.strictEqual(rowsError[0].id, "root-sess-1");

    const resPage1 = await callTool("list_sessions", { limit: 1, offset: 0, format: "json" });
    const page1 = JSON.parse(firstText(resPage1));
    assert.strictEqual(page1.sessions.length, 1);
    assert.strictEqual(page1.hasMore, true);

    const resPage2 = await callTool("list_sessions", { limit: 1, offset: 1, format: "json" });
    const page2 = JSON.parse(firstText(resPage2));
    assert.strictEqual(page2.sessions.length, 1);
    assert.notStrictEqual(page1.sessions[0].id, page2.sessions[0].id);
  });

  it("3. inspects session relationships with recursive tree, ancestry, and disk export", async () => {
    populateSampleData();

    const resRootRelCompact = await callTool("inspect_session", {
      sessionId: "root-sess-1",
      view: "relationship",
      maxDepth: 2,
    });
    assert.ok(firstText(resRootRelCompact).includes("# Session Hierarchy for `root-sess-1`"));
    assert.ok(firstText(resRootRelCompact).includes("[child-se](conversation://child-sess-1)"));

    const resRootRel = await callTool("inspect_session", {
      sessionId: "root-sess-1",
      view: "relationship",
      maxDepth: 2,
      format: "json",
      detailLevel: "full",
    });
    const rootRel = JSON.parse(firstText(resRootRel));
    assert.strictEqual(rootRel.sessionId, "root-sess-1");
    assert.strictEqual(rootRel.children.length, 1);
    assert.strictEqual(rootRel.children[0].id, "child-sess-1");

    const resCompactJson = await callTool("inspect_session", {
      sessionId: "child-sess-1",
      view: "relationship",
      format: "json",
      detailLevel: "compact",
    });
    const compactRel = JSON.parse(firstText(resCompactJson));
    assert.strictEqual(compactRel.sessionId, "child-sess-1");
    assert.strictEqual(compactRel.parentId, "root-sess-1");
    assert.deepStrictEqual(compactRel.ancestorIds, ["root-sess-1"]);

    const tempExportPath = path.join(os.tmpdir(), `test_rel_${Date.now()}.md`);
    try {
      const resExport = await callTool("inspect_session", {
        sessionId: "child-sess-1",
        view: "relationship",
        output: tempExportPath,
      });
      assert.ok(firstText(resExport).includes("Exported to ["));
      assert.ok(fs.existsSync(tempExportPath));
      assert.ok(fs.readFileSync(tempExportPath, "utf-8").includes("# Session Hierarchy for `child-sess-1`"));
    } finally {
      if (fs.existsSync(tempExportPath)) {
        fs.unlinkSync(tempExportPath);
      }
    }
  });

  it("4. slices transcript turns symmetrically with negative indexing and boundaries", async () => {
    populateSampleData();

    const resTurn1 = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: 1,
      detailLevel: "compact",
    });
    assert.ok(firstText(resTurn1).includes("### [Turn 1]"));
    assert.ok(!firstText(resTurn1).includes("### [Turn 2]"));

    const resTurnLatest = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: -1,
      detailLevel: "compact",
    });
    assert.ok(firstText(resTurnLatest).includes("### [Turn 3]"));
    assert.ok(firstText(resTurnLatest).includes("Check for regression"));
    assert.ok(!firstText(resTurnLatest).includes("### [Turn 1]"));

    const resTurnOob = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: -4,
    });
    assert.strictEqual(firstText(resTurnOob), "");

    const resTurnZero = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: 0,
    });
    assert.ok(!resTurnZero.isError);
    assert.strictEqual(firstText(resTurnZero), "");

    const resLast2 = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      lastTurns: 2,
    });
    assert.ok(!firstText(resLast2).includes("### [Turn 1]"));
    assert.ok(firstText(resLast2).includes("### [Turn 2]"));
    assert.ok(firstText(resLast2).includes("### [Turn 3]"));

    // lastTurns: 0 rejected by Zod min(1)
    const resLastZero = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      lastTurns: 0,
    });
    assert.strictEqual(resLastZero.isError, true);

    const resRange = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      startTurn: -2,
      endTurn: -1,
    });
    assert.ok(!firstText(resRange).includes("### [Turn 1]"));
    assert.ok(firstText(resRange).includes("### [Turn 2]"));
    assert.ok(firstText(resRange).includes("### [Turn 3]"));
  });

  it("5. supports granular detailLevel, flat v3 step filters, and rejects nested toolFilter", async () => {
    populateSampleData();

    // Dialogue only via granular v3 detailLevel
    const resDialogueOnly = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: 1,
      detailLevel: { dialogue: "both", executions: "off" },
    });
    assert.ok(firstText(resDialogueOnly).includes("**User**:\nDesign the 2-layer storage model"));
    assert.ok(firstText(resDialogueOnly).includes("**Assistant**:\nI have designed the storage engine with SQLite."));
    assert.ok(!firstText(resDialogueOnly).includes("Tool Call:"));

    // Full: tool call arguments and results
    const resFull = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: 1,
      detailLevel: "full",
    });
    assert.ok(firstText(resFull).includes("#### Tool Call: `default_api/write_to_file` (DONE)"));
    assert.ok(firstText(resFull).includes("**File**: `src/db.ts`"));
    assert.ok(firstText(resFull).includes('"TargetFile":"src/db.ts"'));

    // Flat v3 filter by status=ERROR
    const resErrorFilter = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      detailLevel: "compact",
      status: "ERROR",
    });
    assert.ok(firstText(resErrorFilter).includes("patchitright/patch_file"));
    assert.ok(!firstText(resErrorFilter).includes("write_to_file"));

    // Granular detailLevel: dialogue both (full text via maxFieldChars: 0), executions summary
    const resGranular = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: 1,
      detailLevel: { dialogue: "both", executions: "summary" },
      maxFieldChars: 0,
    });
    assert.ok(firstText(resGranular).includes("**User**:\nDesign the 2-layer storage model"));
    assert.ok(firstText(resGranular).includes("- [default_api/write_to_file] `src/db.ts` - DONE"));
    assert.ok(!firstText(resGranular).includes('"TargetFile":"src/db.ts"'));

    // Flat v3 multi-tool filter
    const resMultiFilter = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      detailLevel: "compact",
      toolName: ["write_to_file", "view_file"],
    });
    assert.ok(firstText(resMultiFilter).includes("write_to_file"));
    assert.ok(firstText(resMultiFilter).includes("view_file"));
    assert.ok(!firstText(resMultiFilter).includes("run_command"));

    // Legacy nested toolFilter rejected by z.strictObject
    const legacyToolFilter = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      toolFilter: { status: "ERROR" },
    });
    assert.strictEqual(legacyToolFilter.isError, true);

    // Legacy dialogueDetailLevel rejected by z.strictObject
    const legacyDialogueOverride = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      dialogueDetailLevel: "full",
    });
    assert.strictEqual(legacyDialogueOverride.isError, true);
  });

  it("6. aggregates subtree turns chronologically with includeSubtree=true", async () => {
    populateSampleData();

    const resSubtree = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      includeSubtree: true,
      detailLevel: "compact",
    });
    const text = firstText(resSubtree);
    assert.ok(text.includes("### [Turn 1]"));
    assert.ok(text.includes("### [Turn 4]"));
    assert.ok(text.includes("Role: Tester, Session: child-sess-1"));
  });

  it("7. exports transcript directly to disk using standardized Exported confirmation", async () => {
    populateSampleData();

    const exportPath = path.join(tempDir, "exports", "transcript.md");
    const resExport = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      output: exportPath,
    });
    assert.ok(!resExport.isError);
    assert.ok(firstText(resExport).includes("Exported to [transcript.md]"));
    assert.ok(fs.existsSync(exportPath));
    assert.ok(fs.readFileSync(exportPath, "utf-8").includes("### [Turn 1]"));
  });

  it("8. retrieves session artifacts via inspect_session(view='artifacts') with subtree and filter", async () => {
    populateSampleData();

    const resDirect = await callTool("inspect_session", {
      sessionId: "root-sess-1",
      view: "artifacts",
    });
    assert.ok(firstText(resDirect).includes("File: [implementation_plan.md]"));
    assert.ok(firstText(resDirect).includes("Step 1"));
    assert.ok(!firstText(resDirect).includes("walkthrough.md"));

    const resSubtree = await callTool("inspect_session", {
      sessionId: "root-sess-1",
      view: "artifacts",
      includeSubtree: true,
    });
    assert.ok(firstText(resSubtree).includes("File: [implementation_plan.md]"));
    assert.ok(firstText(resSubtree).includes("File: [walkthrough.md]"));

    const resFiltered = await callTool("inspect_session", {
      sessionId: "root-sess-1",
      view: "artifacts",
      includeSubtree: true,
      artifactName: "walkthrough",
    });
    assert.ok(!firstText(resFiltered).includes("implementation_plan.md"));
    assert.ok(firstText(resFiltered).includes("File: [walkthrough.md]"));
  });

  it("9. computes tool usage analytics (incl. mixed sessionIds warning) and benchmarks", async () => {
    populateSampleData();

    const resStats = await callTool("get_tool_usage_stats", {
      projectPath: "d:/projects/my-app",
      format: "json",
    });
    const stats = JSON.parse(firstText(resStats));
    assert.ok(stats.summary.totalCalls >= 4);
    assert.ok(stats.tools.some((s: { toolName: string }) => s.toolName === "write_to_file"));
    assert.strictEqual(stats.missingSessionIds, undefined);

    // Mixed valid + nonexistent sessionIds surfaces MISSING_SESSIONS_SKIPPED + missingSessionIds
    const resMixed = await callTool("get_tool_usage_stats", {
      sessionIds: ["root-sess-1", "nonexistent-id"],
      format: "json",
    });
    assert.ok(!resMixed.isError);
    const mixed = JSON.parse(firstText(resMixed));
    assert.ok(mixed.summary.totalCalls >= 4);
    assert.deepStrictEqual(mixed.missingSessionIds, ["nonexistent-id"]);
    assert.ok(
      mixed.warnings.some((w: { code: string }) => w.code === "MISSING_SESSIONS_SKIPPED"),
      "Expected MISSING_SESSIONS_SKIPPED warning",
    );

    // All missing sessionIds returns SESSION_NOT_FOUND
    const resAllMissing = await callTool("get_tool_usage_stats", {
      sessionIds: ["nonexistent-id"],
      format: "json",
    });
    assert.strictEqual(resAllMissing.isError, true);
    const env = ErrorEnvelopeSchema.parse(JSON.parse(firstText(resAllMissing)));
    assert.strictEqual(env.error.code, "SESSION_NOT_FOUND");

    const resBenchmarks = await callTool("get_session_benchmarks", {
      sessionIds: ["root-sess-1", "child-sess-1"],
      groups: [
        { name: "Root Group", sessionIds: ["root-sess-1"] },
        { name: "Child Group", sessionIds: ["child-sess-1"] },
      ],
    });
    assert.ok(firstText(resBenchmarks).includes("# Session Benchmarking Report"));
    assert.ok(firstText(resBenchmarks).includes("Root Group"));
    assert.ok(firstText(resBenchmarks).includes("Child Group"));
  });

  it("10. returns dynamic package version for chronicle_guide and rejects unknown MCP tool", async () => {
    const guideRes = handleChronicleGuide();
    const parsedGuide = JSON.parse(guideRes.content[0].text);
    assert.strictEqual(parsedGuide.version, readPackageVersion());
    assert.ok(parsedGuide.content.includes("### Four Orthogonal Retrieval Axes"));
    assert.ok(parsedGuide.content.includes("### 8 Tools"));
    assert.ok(parsedGuide.content.includes("### 4 MCP Resources"));

    const unknownRes = await callTool("non_existent_tool", {});
    assert.strictEqual(unknownRes.isError, true);
  });

  it("11. returns compact 1-line markdown by default in search_history with zero-match text", async () => {
    populateSampleData();

    const res = await callTool("search_history", { query: "benchmark" });
    const text = firstText(res);
    assert.ok(text.startsWith('# Search Results for "benchmark"'));
    assert.ok(text.includes('1. [root-ses:T2] (role:Architect) - "Run benchmark tests"'));

    const resZero = await callTool("search_history", { query: "non_existent_keyword_xyz", mode: "keyword" });
    assert.strictEqual(firstText(resZero), 'No matching history turns found for "non_existent_keyword_xyz".');
  });

  it("12. supports session prefix resolution in query_transcript", async () => {
    populateSampleData();

    const res = await callTool("query_transcript", {
      sessionId: "root-ses",
      turnIndex: 1,
      detailLevel: "compact",
    });
    assert.ok(firstText(res).includes("### [Turn 1]"));
    assert.ok(firstText(res).includes("Design the 2-layer storage model"));
  });

  it("13. supports JSON format, detailLevel, and strict fields projection in search_history", async () => {
    populateSampleData();

    const resCompact = await callTool("search_history", {
      query: "benchmark",
      format: "json",
      detailLevel: "compact",
    });
    const compactPayload = JSON.parse(firstText(resCompact));
    assert.ok(Array.isArray(compactPayload.results));
    assert.ok(compactPayload.results.length > 0);
    assert.deepEqual(Object.keys(compactPayload.results[0]), [
      "sessionId",
      "turnIndex",
      "score",
      "snippet",
      "role",
      "projectPath",
    ]);

    const resProjected = await callTool("search_history", {
      query: "benchmark",
      format: "json",
      fields: ["sessionId", "turnIndex", "snippet"],
      limit: 1,
    });
    const projList = JSON.parse(firstText(resProjected)).results;
    assert.strictEqual(projList.length, 1);
    assert.deepEqual(Object.keys(projList[0]), ["sessionId", "turnIndex", "snippet"]);

    const resZeroJson = await callTool("search_history", {
      query: "non_existent_zero_match",
      mode: "keyword",
      format: "json",
    });
    assert.deepEqual(JSON.parse(firstText(resZeroJson)).results, []);
  });

  it("14. enforces output traversal containment in handleOutputWrite, writeConfinedOutput, and MCP seam", async () => {
    populateSampleData();

    const validOutputFile = path.join(tempDir, "search_results.md");
    const resValid = await callTool("search_history", {
      query: "benchmark",
      output: validOutputFile,
    });
    assert.ok(!resValid.isError);
    assert.ok(fs.existsSync(validOutputFile));
    assert.ok(fs.readFileSync(validOutputFile, "utf-8").includes('# Search Results for "benchmark"'));

    const dangerousPath =
      process.platform === "win32" ? "Z:\\unauthorized\\evil.md" : "/etc/chronicle-unauthorized/evil.md";
    const resBlocked = handleOutputWrite("evil payload", dangerousPath);
    assert.strictEqual(resBlocked.isError, true);
    assert.ok(firstText(resBlocked).includes("Access denied"));
    assert.strictEqual(fs.existsSync(dangerousPath), false);

    const confinedBlocked = writeConfinedOutput("evil payload", dangerousPath);
    assert.strictEqual(confinedBlocked.ok, false);
    if (!confinedBlocked.ok) {
      assert.strictEqual(confinedBlocked.code, "PATH_BLOCKED");
    }

    const mcpBlocked = await callTool("list_sessions", { output: dangerousPath });
    assert.strictEqual(mcpBlocked.isError, true);
    assert.strictEqual(ErrorEnvelopeSchema.parse(JSON.parse(firstText(mcpBlocked))).error.code, "PATH_BLOCKED");

    const relativeTraversalPath = `${"../".repeat(12)}chronicle-unauthorized/escaped.md`;
    const resRelativeTraversal = handleOutputWrite("traversal payload", relativeTraversalPath);
    assert.strictEqual(resRelativeTraversal.isError, true);
    assert.ok(firstText(resRelativeTraversal).includes("Access denied"));
    assert.strictEqual(fs.existsSync(path.resolve(relativeTraversalPath)), false);

    const tempTraversalPath = `${tempDir}/${"../".repeat(12)}chronicle-unauthorized/escaped-tmp.md`;
    const resTempTraversal = handleOutputWrite("traversal payload", tempTraversalPath);
    assert.strictEqual(resTempTraversal.isError, true);
    assert.ok(firstText(resTempTraversal).includes("Access denied"));
    assert.strictEqual(fs.existsSync(path.resolve(tempTraversalPath)), false);

    const nullByteRes = handleOutputWrite("null payload", "safe_name\0.md");
    assert.strictEqual(nullByteRes.isError, true);
    assert.ok(firstText(nullByteRes).includes("Invalid or dangerous"));

    const confinedNull = writeConfinedOutput("null payload", "safe_name\0.md");
    assert.strictEqual(confinedNull.ok, false);
    if (!confinedNull.ok) {
      assert.strictEqual(confinedNull.code, "INVALID_OUTPUT_PATH");
    }
  });

  it("15. supports list_sessions markdown, camelCase JSON projection, and disk export", async () => {
    populateSampleData();

    const resMd = await callTool("list_sessions", {});
    const mdText = firstText(resMd);
    assert.ok(mdText.startsWith("# Indexed Sessions"));
    assert.ok(mdText.includes('[root-ses] (my-app) - "Root Architecture Session" (3 turns, 4 steps, 1 error)'));
    assert.ok(mdText.includes('[clean-se] (docs) - "Clean Documentation Session" (1 turns, 1 steps)'));

    const resJson = await callTool("list_sessions", { format: "json" });
    const jsonPayload = JSON.parse(firstText(resJson));
    assert.strictEqual(jsonPayload.sessions.length, 3);
    assert.deepEqual(Object.keys(jsonPayload.sessions[0]), [
      "id",
      "title",
      "projectPath",
      "totalTurns",
      "totalSteps",
      "role",
    ]);

    const resProj = await callTool("list_sessions", { format: "json", fields: ["id", "title", "totalTurns"] });
    const projList = JSON.parse(firstText(resProj)).sessions;
    assert.deepEqual(Object.keys(projList[0]), ["id", "title", "totalTurns"]);

    const exportFile = path.join(tempDir, "sessions_export.md");
    const resDisk = await callTool("list_sessions", { output: exportFile });
    assert.ok(!resDisk.isError);
    assert.ok(fs.existsSync(exportFile));
    assert.ok(fs.readFileSync(exportFile, "utf-8").includes("# Indexed Sessions"));

    const resEmptyMd = await callTool("list_sessions", { projectPath: "non_existent_folder_xyz" });
    assert.strictEqual(firstText(resEmptyMd), "No indexed sessions found.");

    const resEmptyJson = await callTool("list_sessions", { projectPath: "non_existent_folder_xyz", format: "json" });
    const emptyJson = JSON.parse(firstText(resEmptyJson));
    assert.deepEqual(emptyJson.sessions, []);
    assert.strictEqual(emptyJson.totalCount, 0);
    assert.strictEqual(emptyJson.hasMore, false);
  });

  it("16. supports get_tool_usage_stats default markdown, JSON empty state, and disk export", async () => {
    populateSampleData();

    const resMd = await callTool("get_tool_usage_stats", { projectPath: "d:/projects/my-app" });
    const mdText = firstText(resMd);
    assert.ok(mdText.includes("# Tool Usage & Execution Statistics"));
    assert.ok(
      mdText.includes(
        "| Tool Name | Server | Calls | Failures | Error Rate (%) | Avg Duration (ms) | Thrashing Loop |",
      ),
    );
    assert.ok(mdText.includes("write_to_file"));

    const resEmptyMd = await callTool("get_tool_usage_stats", { projectPath: "non_existent_path_xyz" });
    assert.strictEqual(firstText(resEmptyMd), "No tool usage data recorded.");

    const resEmptyJson = await callTool("get_tool_usage_stats", {
      projectPath: "non_existent_path_xyz",
      format: "json",
    });
    assert.deepEqual(JSON.parse(firstText(resEmptyJson)), {
      summary: { totalTools: 0, totalCalls: 0, totalErrors: 0, overallFailureRate: 0 },
      tools: [],
      thrashingTools: [],
    });

    const exportStatsFile = path.join(tempDir, "stats_export.md");
    const resDisk = await callTool("get_tool_usage_stats", {
      projectPath: "d:/projects/my-app",
      format: "markdown",
      output: exportStatsFile,
    });
    assert.ok(!resDisk.isError);
    assert.ok(fs.existsSync(exportStatsFile));
    assert.ok(fs.readFileSync(exportStatsFile, "utf-8").includes("# Tool Usage & Execution Statistics"));
  });

  it("17. validates v3 orthogonal parameter schemas across tools", async () => {
    const { tools: defs } = await client.listTools();
    const searchDef = defs.find((t) => t.name === "search_history");
    assert.ok(searchDef?.inputSchema.properties?.format);
    assert.ok(searchDef?.inputSchema.properties?.detailLevel);
    assert.ok(searchDef?.inputSchema.properties?.fields);
    assert.ok(searchDef?.inputSchema.properties?.maxFieldChars);
    assert.ok(searchDef?.inputSchema.properties?.maxTotalChars);
    assert.ok(searchDef?.inputSchema.properties?.output);

    const listDef = defs.find((t) => t.name === "list_sessions");
    assert.ok(listDef?.inputSchema.properties?.format);
    assert.ok(listDef?.inputSchema.properties?.view);
    assert.ok(listDef?.inputSchema.properties?.includeHealth);

    const statsDef = defs.find((t) => t.name === "get_tool_usage_stats");
    assert.ok(statsDef?.inputSchema.properties?.format);
    assert.ok(statsDef?.inputSchema.properties?.topN);
    assert.ok(statsDef?.inputSchema.properties?.thrashThreshold);
  });

  it("19. achieves >= 75% byte reduction for 20 search results in compact markdown vs full JSON", async () => {
    const verboseTurns: TurnData[] = [];
    for (let i = 1; i <= 25; i++) {
      const verboseResponse = `In step ${i}, we analyzed the AST nodes and discovered recurring memory leaks in the parser module. We refactored the TokenStream scanner to allocate buffers using ArrayBuffer views, resulting in an immediate 45% reduction in garbage collector pressure. Comprehensive trace logs confirm all 120 benchmarks pass without anomalies.`;
      verboseTurns.push({
        turnIndex: i,
        userPrompt: `Investigate memory regression and benchmark execution trace number ${i}`,
        assistantResponse: verboseResponse,
        turnText: `Investigate memory regression and benchmark execution trace number ${i} ${verboseResponse}`,
        inputTokens: 1200,
        outputTokens: 450,
        thinkingTokens: 180,
        toolCount: 3,
        errorCount: 0,
        createdAt: 10000 + i * 1000,
      });
    }

    store.saveSession(
      {
        id: "bench-sess-token-probe",
        adapter: "antigravity",
        title: "Memory Regression & Token Reduction Benchmark Probe",
        projectPath: "d:/projects/benchmark-app",
        createdAt: 10000,
        lastActiveAt: 35000,
        firstPrompt: "Investigate memory regression and benchmark execution trace",
      },
      verboseTurns,
      [],
    );

    const fullJsonRes = await callTool("search_history", {
      query: "benchmark",
      format: "json",
      detailLevel: "full",
      limit: 20,
    });
    const compactMdRes = await callTool("search_history", {
      query: "benchmark",
      format: "markdown",
      limit: 20,
    });

    const fullSize = Buffer.byteLength(firstText(fullJsonRes), "utf-8");
    const compactSize = Buffer.byteLength(firstText(compactMdRes), "utf-8");
    const reductionRate = (fullSize - compactSize) / fullSize;

    assert.ok(
      reductionRate >= 0.75,
      `Expected >= 75% size/token reduction, got ${(reductionRate * 100).toFixed(1)}% (Full: ${fullSize} bytes, Compact: ${compactSize} bytes)`,
    );
  });

  it("20. reports session lifecycle health and send_message delivery verification", async () => {
    populateSampleData();

    const childId = "child-sess-1";
    const undeliveredDir = path.join(brainDir, childId, ".system_generated", "messages", "undelivered");
    const messagesDir = path.join(brainDir, childId, ".system_generated", "messages");
    fs.mkdirSync(undeliveredDir, { recursive: true });

    const msgUuid = "msg-123-abc";
    fs.writeFileSync(path.join(undeliveredDir, msgUuid), "");
    fs.writeFileSync(
      path.join(messagesDir, `${msgUuid}.json`),
      JSON.stringify({
        id: msgUuid,
        sender: "root-sess-1",
        message: "Verify worker state",
        timestamp: "2026-09-05T12:00:00.000Z",
      }),
    );

    store.saveSession({
      id: childId,
      adapter: "antigravity",
      title: "Subagent Test Runner",
      role: "Tester",
      parentId: "root-sess-1",
      rootId: "root-sess-1",
      depth: 1,
      createdAt: 2000,
      lastActiveAt: 4000,
      firstPrompt: "Execute unit tests in isolation",
      lifecycle: {
        status: "interrupted_mid_turn",
        hasTurnCompletion: false,
        lastStepIndex: 3,
        lastToolExecuted: "find_by_name",
      },
    });

    const relRes = await callTool("inspect_session", {
      sessionId: "root-sess-1",
      view: "relationship",
      format: "json",
      detailLevel: "full",
    });
    const rel = JSON.parse(firstText(relRes));
    assert.strictEqual(rel.children.length, 1);
    const child = rel.children[0];
    assert.deepStrictEqual(child.lifecycle, {
      status: "interrupted_mid_turn",
      hasTurnCompletion: false,
      lastStepIndex: 3,
      lastToolExecuted: "find_by_name",
    });
    assert.strictEqual(child.inbox?.pendingCount, 1);
    assert.strictEqual(child.inbox?.undelivered[0].id, msgUuid);

    const rootSession = store.getSession("root-sess-1");
    assert.ok(rootSession);
    const rootTurns = store.getTurns("root-sess-1");
    const existingSteps = store.getSteps("root-sess-1");
    store.saveSession(rootSession, rootTurns, [
      ...existingSteps,
      {
        stepIndex: 10,
        turnIndex: 2,
        category: "execution",
        kind: "native",
        toolName: "send_message",
        serverName: "default_api",
        toolArgs: JSON.stringify({ Recipient: childId, Message: "Verify worker state" }),
        toolResult: `Message sent to ${childId}`,
        status: "DONE",
        createdAt: 3500,
      },
    ]);

    const transcriptRes = await callTool("query_transcript", {
      sessionId: "root-sess-1",
      turnIndex: 2,
      detailLevel: "full",
    });
    const text = firstText(transcriptRes);
    assert.ok(text.includes("Delivery Verification"));
    assert.ok(text.includes("UNDELIVERED (1 message(s) pending in inbox)"));
    assert.ok(text.includes("**Recipient State**: `INTERRUPTED_MID_TURN`"));
    assert.ok(text.includes("last tool: find_by_name"));
  });

  it("resolves session links and artifacts through adapter capabilities", async () => {
    populateSampleData();

    const expectedRootArtifactUrl = pathToFileURL(
      fs.realpathSync(path.join(brainDir, "root-sess-1", "implementation_plan.md")),
    ).href;
    const expectedChildArtifactUrl = pathToFileURL(
      fs.realpathSync(path.join(brainDir, "child-sess-1", "walkthrough.md")),
    ).href;
    const artifactsRes = await callTool("inspect_session", {
      sessionId: "root-sess-1",
      view: "artifacts",
      includeSubtree: true,
    });
    const artifactsText = firstText(artifactsRes);
    assert.ok(artifactsText.includes("File: [implementation_plan.md]"));
    assert.ok(artifactsText.includes("File: [walkthrough.md]"));
    assert.ok(artifactsText.includes(expectedRootArtifactUrl));
    assert.ok(artifactsText.includes(expectedChildArtifactUrl));

    assert.strictEqual(store.getSession("orphan-unindexed-id"), null);
    assert.strictEqual(
      getSessionArtifactDir("orphan-unindexed-id", undefined),
      path.resolve(brainDir, "orphan-unindexed-id"),
    );

    assert.strictEqual(getSessionArtifactDir("../escape", "antigravity"), null);
    assert.strictEqual(
      formatSessionLink("cursor-123", "cursor", "Cursor Title"),
      "[Cursor Title](conversation://cursor-123)",
    );

    const customAdapter = new AntigravityAdapter(brainDir);
    setAntigravityAdapter(customAdapter);
    assert.strictEqual(
      ADAPTERS.find((a) => a.name === "antigravity"),
      customAdapter,
    );
    setAntigravityAdapter(null);
    const restored = ADAPTERS.find((a) => a.name === "antigravity");
    assert.ok(restored);
    assert.strictEqual(restored, getAntigravityAdapter());
  });
});
