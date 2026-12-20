import assert from "node:assert";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, it } from "vitest";
import { ADAPTERS, type DiscoverSessionsOptions, type HistoryAdapter } from "../adapters/index.js";
import type { SessionData, StepData, TurnData } from "../adapters/types.js";
import { loadConfig } from "../config.js";
import { SqliteHistoryStore, setStore } from "../db.js";
import { type EmbeddingClient, getEmbeddingClient, setEmbeddingClient } from "../embeddings.js";
import { createChronicleServer } from "../index.js";
import { MockEmbeddingClient } from "./doubles/MockEmbeddingClient.js";

function extractFirstText(result: Record<string, unknown>): string {
  const content = result.content;
  assert.ok(Array.isArray(content), "Tool response must include a content array");
  const first = content[0] as { type?: string; text?: string } | undefined;
  assert.ok(first, "Tool response content array must be non-empty");
  assert.strictEqual(first.type, "text");
  assert.strictEqual(typeof first.text, "string");
  return first.text as string;
}

describe("MCP Protocol Wire Contract (InMemoryTransport)", () => {
  let store: SqliteHistoryStore;
  let originalEmbeddingClient: EmbeddingClient;
  let originalAdapters: HistoryAdapter[];
  let origAutoSync: string | undefined;
  let client: Client;
  let mcpServer: McpServer;
  let closeStoreCalls: number;
  let clientTransport: InMemoryTransport;
  let serverTransport: InMemoryTransport;
  let stubDiscoverCalls: number;
  let lastDiscoverOptions: DiscoverSessionsOptions | undefined;

  function seedGoldenFixtures() {
    const rootSession: SessionData = {
      id: "contract-root-1",
      adapter: "antigravity",
      title: "Contract Root Session",
      role: "Architect",
      projectPath: "d:/projects/contract-app",
      createdAt: 1000,
      lastActiveAt: 5000,
      firstPrompt: "Design the storage engine contract",
      artifacts: ["implementation_plan.md"],
      filesTouched: ["src/db.ts", "src/index.ts"],
    };

    const rootTurns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Design the storage engine contract",
        assistantResponse: "Storage engine contract implemented with SQLite.",
        turnText: "Design the storage engine contract Storage engine contract implemented with SQLite.",
        inputTokens: 120,
        outputTokens: 60,
        thinkingTokens: 25,
        toolCount: 1,
        errorCount: 0,
        createdAt: 1500,
      },
      {
        turnIndex: 2,
        userPrompt: "Verify error recovery",
        assistantResponse: "Patch failed on index.ts.",
        turnText: "Verify error recovery Patch failed on index.ts.",
        inputTokens: 90,
        outputTokens: 40,
        thinkingTokens: 10,
        toolCount: 1,
        errorCount: 1,
        createdAt: 4000,
      },
    ];

    const rootSteps: StepData[] = [
      {
        stepIndex: 1,
        turnIndex: 1,
        stepOrder: 1,
        category: "execution",
        kind: "mcp",
        toolName: "write_to_file",
        serverName: "default_api",
        filePath: "src/db.ts",
        toolArgs: JSON.stringify({ TargetFile: "src/db.ts" }),
        toolResult: JSON.stringify({ success: true }),
        status: "DONE",
        toolDurationMs: 75,
        createdAt: 1600,
      },
      {
        stepIndex: 2,
        turnIndex: 2,
        stepOrder: 1,
        category: "execution",
        kind: "mcp",
        toolName: "patch_file",
        serverName: "patchitright",
        filePath: "src/index.ts",
        toolArgs: JSON.stringify({ target_file: "src/index.ts" }),
        status: "ERROR",
        errorMessage: "Target block mismatch",
        toolDurationMs: 110,
        createdAt: 4100,
      },
    ];

    const childSession: SessionData = {
      id: "contract-child-1",
      adapter: "antigravity",
      title: "Contract Subagent Runner",
      role: "Tester",
      parentId: "contract-root-1",
      rootId: "contract-root-1",
      depth: 1,
      projectPath: "d:/projects/contract-app",
      createdAt: 2000,
      lastActiveAt: 3500,
      firstPrompt: "Run isolated protocol verification",
      artifacts: ["walkthrough.md"],
    };

    const childTurns: TurnData[] = [
      {
        turnIndex: 1,
        userPrompt: "Run isolated protocol verification",
        assistantResponse: "Protocol checks passed.",
        turnText: "Run isolated protocol verification Protocol checks passed.",
        inputTokens: 70,
        outputTokens: 35,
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
        stepOrder: 1,
        category: "execution",
        kind: "command",
        toolName: "run_command",
        serverName: "default_api",
        toolArgs: JSON.stringify({ CommandLine: "pnpm run test:unit" }),
        toolResult: "All unit tests passed",
        status: "DONE",
        toolDurationMs: 250,
        createdAt: 2600,
      },
    ];

    store.saveSession(rootSession, rootTurns, rootSteps);
    store.saveSession(childSession, childTurns, childSteps);
  }

  beforeEach(async () => {
    originalEmbeddingClient = getEmbeddingClient();
    setEmbeddingClient(new MockEmbeddingClient());

    store = new SqliteHistoryStore(":memory:");
    setStore(store);
    seedGoldenFixtures();

    origAutoSync = process.env.CHRONICLE_AUTO_SYNC;
    delete process.env.CHRONICLE_AUTO_SYNC;
    closeStoreCalls = 0;

    stubDiscoverCalls = 0;
    lastDiscoverOptions = undefined;
    originalAdapters = [...ADAPTERS];
    const stubAdapter: HistoryAdapter = {
      name: "stub-contract-adapter",
      async discoverSessions(options?: unknown) {
        stubDiscoverCalls++;
        const opts = options as DiscoverSessionsOptions | undefined;
        lastDiscoverOptions = opts;
        opts?.onProgress?.({ current: 1, total: 2, detail: "Scanned 1/2 stub sessions" });
        return [
          {
            id: "contract-synced-1",
            adapter: "antigravity",
            title: "Synced Stub Session",
            projectPath: "d:/projects/contract-app",
            createdAt: 6000,
            lastActiveAt: 6500,
            firstPrompt: "Synced via stub adapter",
            logMtime: 6500,
            logSize: 128,
            turns: [
              {
                turnIndex: 1,
                userPrompt: "Synced via stub adapter",
                assistantResponse: "Indexed cleanly in memory.",
                turnText: "Synced via stub adapter Indexed cleanly in memory.",
                inputTokens: 12,
                outputTokens: 10,
                toolCount: 0,
                errorCount: 0,
                createdAt: 6100,
              },
            ],
            steps: [],
          },
        ];
      },
    };
    ADAPTERS.splice(0, ADAPTERS.length, stubAdapter);

    [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpServer = createChronicleServer(loadConfig([], {}), {
      store,
      adapters: [stubAdapter],
      embeddingClient: new MockEmbeddingClient(),
      closeStore: () => {
        closeStoreCalls++;
      },
    });
    client = new Client({
      name: "chronicle-contract-test-client",
      version: "1.0.0",
    });

    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await mcpServer.close();
    await clientTransport.close();
    await serverTransport.close();

    ADAPTERS.splice(0, ADAPTERS.length, ...originalAdapters);
    setEmbeddingClient(originalEmbeddingClient);
    store.close();
    setStore(null as unknown as SqliteHistoryStore);

    if (origAutoSync !== undefined) {
      process.env.CHRONICLE_AUTO_SYNC = origAutoSync;
    } else {
      delete process.env.CHRONICLE_AUTO_SYNC;
    }
  });

  it("lists all 9 active default tools with schemas and excludes legacy tools by default", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort((a, b) => a.localeCompare(b));

    assert.deepStrictEqual(names, [
      "chronicle_guide",
      "get_session_artifacts",
      "get_session_benchmarks",
      "get_session_relationship",
      "get_tool_usage_stats",
      "list_sessions",
      "query_transcript",
      "search_history",
      "sync_history",
    ]);

    for (const legacyName of ["get_session_details", "get_step_details", "search_steps"]) {
      assert.strictEqual(names.includes(legacyName), false, `Legacy tool ${legacyName} should be excluded by default`);
    }

    for (const tool of tools) {
      assert.strictEqual(tool.inputSchema.type, "object");
      assert.ok(tool.inputSchema.properties, `Tool ${tool.name} must define inputSchema.properties`);
    }

    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.ok(byName.get("get_session_relationship")?.inputSchema.required?.includes("sessionId"));
    assert.ok(byName.get("get_session_artifacts")?.inputSchema.required?.includes("sessionId"));
    assert.ok(byName.get("search_history")?.inputSchema.required?.includes("query"));

    // Verify official MCP ToolAnnotations on every registered tool
    for (const tool of tools) {
      assert.ok(tool.annotations, `Tool ${tool.name} must declare ToolAnnotations`);
      assert.strictEqual(tool.annotations.idempotentHint, true);
      assert.strictEqual(tool.annotations.openWorldHint, false);
      if (tool.name === "sync_history") {
        assert.strictEqual(tool.annotations.readOnlyHint, false);
      } else {
        assert.strictEqual(tool.annotations.readOnlyHint, true);
      }
    }
  });

  it("executes chronicle_guide and sync_history over JSON-RPC", async () => {
    const guideRes = await client.callTool({
      name: "chronicle_guide",
      arguments: { topic: "search" },
    });
    assert.ok(!guideRes.isError);
    const guidePayload = JSON.parse(extractFirstText(guideRes)) as { version: string; content: string };
    assert.strictEqual(guidePayload.version, "2.0.0");
    assert.ok(guidePayload.content.includes("## Topic: Historical Search & Turn Slicing"));

    const syncRes = await client.callTool({
      name: "sync_history",
      arguments: {},
    });
    assert.ok(!syncRes.isError);
    assert.ok(extractFirstText(syncRes).includes("History synchronization completed successfully."));
    assert.strictEqual(stubDiscoverCalls, 1);
    assert.strictEqual(lastDiscoverOptions?.force, true);
    assert.ok(store.getSession("contract-synced-1"), "Stub session should be persisted into in-memory SQLite store");

    const incrementalSyncRes = await client.callTool({
      name: "sync_history",
      arguments: { force: false },
    });
    assert.ok(!incrementalSyncRes.isError);
    assert.strictEqual(stubDiscoverCalls, 2);
    assert.strictEqual(lastDiscoverOptions?.force, false);
  });

  it("executes list_sessions with compact markdown and JSON parity", async () => {
    const mdRes = await client.callTool({
      name: "list_sessions",
      arguments: {},
    });
    assert.ok(!mdRes.isError);
    const mdText = extractFirstText(mdRes);
    assert.ok(mdText.startsWith("# Indexed Sessions"));
    assert.ok(mdText.includes("Contract Root Session"));
    assert.ok(mdText.includes("1 error"));

    const compactJsonRes = await client.callTool({
      name: "list_sessions",
      arguments: { format: "json", detailLevel: "compact" },
    });
    assert.ok(!compactJsonRes.isError);
    const compactRows = JSON.parse(extractFirstText(compactJsonRes)) as Array<Record<string, unknown>>;
    assert.strictEqual(compactRows.length, 2);
    assert.deepStrictEqual(Object.keys(compactRows[0]), [
      "id",
      "title",
      "project_path",
      "total_turns",
      "total_steps",
      "role",
    ]);

    const fullJsonRes = await client.callTool({
      name: "list_sessions",
      arguments: { format: "json", detailLevel: "full" },
    });
    assert.ok(!fullJsonRes.isError);
    const fullRows = JSON.parse(extractFirstText(fullJsonRes)) as Array<Record<string, unknown>>;
    assert.strictEqual(fullRows.length, 2);
    assert.ok(fullRows[0].created_at !== undefined);
    assert.ok(fullRows[0].first_prompt !== undefined);
  });

  it("executes query_transcript with compact, full, and subtree formatting parity", async () => {
    const compactRes = await client.callTool({
      name: "query_transcript",
      arguments: { sessionId: "contract-root-1", turnIndex: 1, detailLevel: "compact" },
    });
    assert.ok(!compactRes.isError);
    const compactText = extractFirstText(compactRes);
    assert.ok(compactText.includes("### [Turn 1]"));
    assert.ok(compactText.includes("- [default_api/write_to_file] `src/db.ts` - DONE"));
    assert.strictEqual(compactText.includes('"TargetFile": "src/db.ts"'), false);

    const fullRes = await client.callTool({
      name: "query_transcript",
      arguments: { sessionId: "contract-root-1", turnIndex: 1, detailLevel: "full" },
    });
    assert.ok(!fullRes.isError);
    const fullText = extractFirstText(fullRes);
    assert.ok(fullText.includes("#### Tool Call: `default_api/write_to_file` (DONE)"));
    assert.ok(fullText.includes('"TargetFile": "src/db.ts"'));

    const subtreeRes = await client.callTool({
      name: "query_transcript",
      arguments: { sessionId: "contract-root-1", includeSubtree: true, detailLevel: "compact" },
    });
    assert.ok(!subtreeRes.isError);
    const subtreeText = extractFirstText(subtreeRes);
    assert.ok(subtreeText.includes("Role: Tester, Session: contract-child-1"));
  });

  it("executes get_session_relationship and get_session_artifacts over JSON-RPC", async () => {
    const relCompactRes = await client.callTool({
      name: "get_session_relationship",
      arguments: { sessionId: "contract-root-1" },
    });
    assert.ok(!relCompactRes.isError);
    const relCompactText = extractFirstText(relCompactRes);
    assert.ok(relCompactText.includes("# Session Hierarchy for `contract-root-1`"));
    assert.ok(relCompactText.includes("conversation://contract-child-1"));

    const relFullRes = await client.callTool({
      name: "get_session_relationship",
      arguments: { sessionId: "contract-root-1", format: "json", detailLevel: "full" },
    });
    assert.ok(!relFullRes.isError);
    const relFull = JSON.parse(extractFirstText(relFullRes)) as {
      sessionId: string;
      children: Array<{ id: string }>;
    };
    assert.strictEqual(relFull.sessionId, "contract-root-1");
    assert.strictEqual(relFull.children.length, 1);
    assert.strictEqual(relFull.children[0].id, "contract-child-1");

    const artifactsRes = await client.callTool({
      name: "get_session_artifacts",
      arguments: { sessionId: "contract-root-1", includeSubtree: true },
    });
    assert.ok(!artifactsRes.isError);
    const artifactsText = extractFirstText(artifactsRes);
    assert.ok(artifactsText.includes("# Artifacts for Session: contract-root-1"));
    assert.ok(artifactsText.includes("implementation_plan.md"));
    assert.ok(artifactsText.includes("walkthrough.md"));
  });

  it("executes search_history, get_tool_usage_stats, and get_session_benchmarks over JSON-RPC", async () => {
    const searchMdRes = await client.callTool({
      name: "search_history",
      arguments: { query: "storage" },
    });
    assert.ok(!searchMdRes.isError);
    const searchMdText = extractFirstText(searchMdRes);
    assert.ok(searchMdText.startsWith('# Search Results for "storage"'));
    assert.ok(searchMdText.includes("Design the storage engine contract"));

    const searchFullRes = await client.callTool({
      name: "search_history",
      arguments: { query: "storage", format: "json", detailLevel: "full" },
    });
    assert.ok(!searchFullRes.isError);
    const searchHits = JSON.parse(extractFirstText(searchFullRes)) as Array<{
      sessionId: string;
      matchedUserPrompt?: string;
    }>;
    assert.ok(searchHits.length >= 1);
    assert.strictEqual(searchHits[0].sessionId, "contract-root-1");
    assert.ok(searchHits[0].matchedUserPrompt !== undefined);

    const statsJsonRes = await client.callTool({
      name: "get_tool_usage_stats",
      arguments: { projectPath: "d:/projects/contract-app", format: "json" },
    });
    assert.ok(!statsJsonRes.isError);
    const stats = JSON.parse(extractFirstText(statsJsonRes)) as {
      summary: { totalCalls: number; totalErrors: number };
    };
    assert.strictEqual(stats.summary.totalCalls, 3);
    assert.strictEqual(stats.summary.totalErrors, 1);

    const statsMdRes = await client.callTool({
      name: "get_tool_usage_stats",
      arguments: { projectPath: "d:/projects/contract-app", format: "markdown" },
    });
    assert.ok(!statsMdRes.isError);
    assert.ok(extractFirstText(statsMdRes).includes("# Tool Usage & Execution Statistics"));

    const benchRes = await client.callTool({
      name: "get_session_benchmarks",
      arguments: { sessionIds: ["contract-root-1", "contract-child-1"] },
    });
    assert.ok(!benchRes.isError);
    const benchText = extractFirstText(benchRes);
    assert.ok(benchText.includes("# Session Benchmarking Report"));
    assert.ok(benchText.includes("Contract Root Session"));
    assert.ok(benchText.includes("Contract Subagent Runner"));
  });

  it("delivers notifications/progress over the wire when _meta.progressToken is provided", async () => {
    const receivedNotifications: Array<{
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    }> = [];

    client.setNotificationHandler(ProgressNotificationSchema, (notification) => {
      receivedNotifications.push(notification.params);
    });

    const res = await client.callTool({
      name: "sync_history",
      arguments: {},
      _meta: { progressToken: "tok-1" },
    });

    assert.ok(!res.isError);
    assert.ok(
      receivedNotifications.length >= 2,
      `Expected >= 2 progress notifications, got ${receivedNotifications.length}`,
    );
    for (const note of receivedNotifications) {
      assert.strictEqual(note.progressToken, "tok-1");
    }

    const lastNote = receivedNotifications[receivedNotifications.length - 1];
    assert.strictEqual(lastNote.progress, 1);
    assert.strictEqual(lastNote.total, 1);
    assert.ok(lastNote.message?.includes("Sync completed!"));
  });

  it("returns structured error envelopes for unknown tools and invalid/missing session IDs without crashing transport", async () => {
    const unknownRes = await client.callTool({
      name: "non_existent_tool",
      arguments: {},
    });
    assert.strictEqual(unknownRes.isError, true);
    assert.ok(extractFirstText(unknownRes).includes("not found"));

    const missingRelRes = await client.callTool({
      name: "get_session_relationship",
      arguments: {},
    });
    assert.strictEqual(missingRelRes.isError, true);
    assert.ok(extractFirstText(missingRelRes).includes("sessionId"));

    const missingArtRes = await client.callTool({
      name: "get_session_artifacts",
      arguments: {},
    });
    assert.strictEqual(missingArtRes.isError, true);
    assert.ok(extractFirstText(missingArtRes).includes("sessionId"));

    // Zod bounds validation rejections
    const badLimitRes = await client.callTool({
      name: "list_sessions",
      arguments: { limit: 999 },
    });
    assert.strictEqual(badLimitRes.isError, true);

    const badDepthRes = await client.callTool({
      name: "get_session_relationship",
      arguments: { sessionId: "contract-root-1", maxDepth: 99 },
    });
    assert.strictEqual(badDepthRes.isError, true);

    const emptyBenchRes = await client.callTool({
      name: "get_session_benchmarks",
      arguments: { sessionIds: [] },
    });
    assert.strictEqual(emptyBenchRes.isError, true);

    const wrongTypeLimitRes = await client.callTool({
      name: "search_history",
      arguments: { query: "storage", limit: "five" as unknown as number },
    });
    assert.strictEqual(wrongTypeLimitRes.isError, true);

    const unknownRelRes = await client.callTool({
      name: "get_session_relationship",
      arguments: { sessionId: "non-existent-session-xyz" },
    });
    assert.strictEqual(unknownRelRes.isError, true);
    assert.ok(extractFirstText(unknownRelRes).includes("not found"));

    const unknownTranscriptRes = await client.callTool({
      name: "query_transcript",
      arguments: { sessionId: "non-existent-session-xyz" },
    });
    assert.ok(!unknownTranscriptRes.isError);
    assert.ok(extractFirstText(unknownTranscriptRes).includes("0 indexed turns"));

    // Verify transport remains open and responsive after error envelopes
    const { tools } = await client.listTools();
    assert.strictEqual(tools.length, 9);
  });

  it("closes injected store cleanly when server closes", async () => {
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    let localCloseCount = 0;
    const localStore = new SqliteHistoryStore(":memory:");
    const localServer = createChronicleServer(loadConfig([], {}), {
      store: localStore,
      adapters: [],
      embeddingClient: new MockEmbeddingClient(),
      closeStore: () => {
        localCloseCount++;
      },
    });
    const localClient = new Client({ name: "close-test-client", version: "1.0.0" });
    await localServer.connect(sTrans);
    await localClient.connect(cTrans);
    await localClient.close();
    await localServer.close();
    assert.strictEqual(localCloseCount >= 1, true);
    localStore.close();
  });

  it("supports isolated parallel createChronicleServer instances and hides sync_history when autoSync is true", async () => {
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const localStore = new SqliteHistoryStore(":memory:");
    const autoSyncServer = createChronicleServer(loadConfig(["--auto-sync"], {}), {
      store: localStore,
      adapters: [],
      embeddingClient: new MockEmbeddingClient(),
      closeStore: () => {},
    });
    const localClient = new Client({ name: "autosync-client", version: "1.0.0" });
    await autoSyncServer.connect(sTrans);
    await localClient.connect(cTrans);
    try {
      const { tools } = await localClient.listTools();
      assert.strictEqual(tools.length, 8);
      assert.strictEqual(
        tools.some((t) => t.name === "sync_history"),
        false,
      );
      // Original server still exposes 9 tools (no shared mutable state)
      const outerTools = await client.listTools();
      assert.strictEqual(outerTools.tools.length, 9);
      assert.strictEqual(closeStoreCalls, 0);
    } finally {
      await localClient.close();
      await autoSyncServer.close();
      localStore.close();
    }
  });
});
