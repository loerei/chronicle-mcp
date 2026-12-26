import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { DiscoverSessionsOptions, HistoryAdapter, SessionData, StepData, TurnData } from "../adapters/types.js";
import { loadConfig, readPackageVersion } from "../config.js";
import { SqliteHistoryStore } from "../db.js";
import type { EmbeddingClient } from "../embeddings.js";
import { createChronicleServer } from "../index.js";
import type { SyncResult } from "../sync.js";
import { ErrorEnvelopeSchema, WarningCodeSchema } from "../tools/contracts.js";
import { createToolContext, createToolWrapper } from "../tools/register.js";
import { registerChronicleResources } from "../tools/resources.js";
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

function parseErrorEnvelope(result: Record<string, unknown>) {
  assert.strictEqual(result.isError, true);
  const parsed = ErrorEnvelopeSchema.safeParse(JSON.parse(extractFirstText(result)));
  assert.ok(parsed.success, `Expected valid ErrorEnvelope, got: ${extractFirstText(result)}`);
  return parsed.data.error;
}

function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir" = "file"): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

describe("MCP Protocol Wire Contract v3 (InMemoryTransport)", () => {
  let tempDir: string;
  let brainDir: string;
  let store: SqliteHistoryStore;
  let client: Client;
  let mcpServer: McpServer;
  let closeStoreCalls: number;
  let clientTransport: InMemoryTransport;
  let serverTransport: InMemoryTransport;
  let stubDiscoverCalls: number;
  let lastDiscoverOptions: DiscoverSessionsOptions | undefined;
  let stubAdapter: HistoryAdapter;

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
      artifacts: ["implementation_plan.md", "notes.md"],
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

    const rootDir = path.join(brainDir, "contract-root-1");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "implementation_plan.md"), "# Plan\n\nRoot plan body.\n", "utf-8");
    fs.writeFileSync(path.join(rootDir, "notes.md"), "# Notes\n\nExact notes body.\n", "utf-8");
    fs.writeFileSync(path.join(rootDir, "my-notes.md"), "# Other Notes\n\nShould never match notes.md.\n", "utf-8");
    fs.writeFileSync(path.join(rootDir, "huge.md"), "H".repeat(512 * 1024 + 128), "utf-8");
    fs.writeFileSync(path.join(rootDir, "secret.env"), "TOKEN=do-not-expose", "utf-8");
    const subDir = path.join(rootDir, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "secret.md"), "# Nested Secret", "utf-8");

    const childDir = path.join(brainDir, "contract-child-1");
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(path.join(childDir, "walkthrough.md"), "# Walkthrough\n\nChild walkthrough.\n", "utf-8");
  }

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-contract-v3-"));
    brainDir = path.join(tempDir, "brain");
    fs.mkdirSync(brainDir, { recursive: true });

    store = new SqliteHistoryStore(":memory:");
    seedGoldenFixtures();
    closeStoreCalls = 0;

    stubDiscoverCalls = 0;
    lastDiscoverOptions = undefined;
    stubAdapter = {
      name: "antigravity",
      getArtifactBaseDir: () => brainDir,
      getSessionArtifactDir: (sid: string) => path.join(brainDir, sid),
      getInbox: (sid: string) =>
        sid === "contract-child-1"
          ? { pendingCount: 1, undelivered: [{ id: "msg-1", sender: "contract-root-1", content: "Ping" }] }
          : { pendingCount: 0, undelivered: [] },
      checkMessageDelivery: (sid: string) =>
        sid === "contract-child-1" ? { isDelivered: false, pendingCount: 1 } : { isDelivered: true, pendingCount: 0 },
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

    [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpServer = createChronicleServer(loadConfig([], { CHRONICLE_DB_PATH: path.join(tempDir, "secret-db.sqlite") }), {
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
    vi.restoreAllMocks();
    await client.close();
    await mcpServer.close();
    await clientTransport.close();
    await serverTransport.close();
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("lists all 8 v3 tools, instructions, and 4 MCP resources with strict schemas and annotations", async () => {
    const instructions = client.getInstructions();
    assert.ok(instructions && instructions.length > 0);
    assert.ok(
      Buffer.byteLength(instructions, "utf-8") <= 600,
      `Expected concise instructions <= 600 B, got ${Buffer.byteLength(instructions, "utf-8")} B`,
    );
    assert.ok(instructions.includes("chronicle://guide/{topic}"));
    assert.ok(instructions.includes("autoSyncEnabled=true"));

    const { tools } = await client.listTools();
    const rawToolsJson = JSON.stringify(tools);
    const toolsBytes = Buffer.byteLength(rawToolsJson, "utf-8");
    const baselineBytes = 16_090;
    const maxBytes = 16_500;
    console.info(
      `[tools/list budget] measured=${toolsBytes} B, limit=${maxBytes} B, v2_baseline=${baselineBytes} B, pre_strip=17933 B`,
    );
    assert.strictEqual(
      rawToolsJson.includes("9007199254740991"),
      false,
      "Serialized tools/list must not include Zod safe-int sentinel bounds",
    );
    assert.strictEqual(
      rawToolsJson.includes('"$schema"'),
      false,
      'Serialized tools/list must not include "$schema" URIs',
    );
    assert.ok(toolsBytes <= maxBytes, `Expected tools/list serialized byte size <= ${maxBytes} B, got ${toolsBytes} B`);

    const names = tools.map((t) => t.name).sort((a, b) => a.localeCompare(b));

    assert.deepStrictEqual(names, [
      "get_session_benchmarks",
      "get_tool_usage_stats",
      "inspect_session",
      "list_sessions",
      "query_steps",
      "query_transcript",
      "search_history",
      "sync_history",
    ]);

    for (const legacyName of [
      "chronicle_guide",
      "get_session_relationship",
      "get_session_artifacts",
      "get_session_details",
      "get_step_details",
      "search_steps",
    ]) {
      assert.strictEqual(names.includes(legacyName), false, `Legacy tool ${legacyName} must be excluded by default`);
    }

    for (const tool of tools) {
      assert.strictEqual(tool.inputSchema.type, "object");
      assert.strictEqual(
        tool.inputSchema.additionalProperties,
        false,
        `Tool ${tool.name} inputSchema must set additionalProperties: false`,
      );
      assert.ok(tool.inputSchema.properties, `Tool ${tool.name} must define inputSchema.properties`);
      assert.ok(tool.annotations, `Tool ${tool.name} must declare ToolAnnotations`);
      assert.strictEqual(tool.annotations.idempotentHint, true);
      assert.strictEqual(tool.annotations.openWorldHint, false);
      assert.strictEqual(tool.annotations.readOnlyHint, tool.name !== "sync_history");
      if (tool.name === "sync_history") {
        assert.ok(tool.outputSchema, "sync_history must declare outputSchema");
      } else {
        assert.strictEqual(tool.outputSchema, undefined, `${tool.name} must not declare outputSchema`);
      }
    }

    const { resources } = await client.listResources();
    assert.ok(resources.some((r) => r.uri === "chronicle://status"));
    assert.ok(resources.some((r) => r.uri === "chronicle://guide/general"));

    const { resourceTemplates } = await client.listResourceTemplates();
    const templateUris = resourceTemplates.map((t) => t.uriTemplate).sort();
    assert.deepStrictEqual(templateUris, [
      "chronicle://guide/{topic}",
      "chronicle://sessions/{sessionId}/artifacts/{filename}",
      "chronicle://sessions/{sessionId}/inbox",
    ]);
  });

  it("reads chronicle://guide/{topic}, chronicle://status (without dbPath), inbox, and exact artifact resources", async () => {
    const expectedVersion = readPackageVersion();
    const guideGeneralRes = await client.readResource({ uri: "chronicle://guide/general" });
    const guideGeneralFirst = guideGeneralRes.contents[0] as { mimeType?: string; text?: string };
    assert.strictEqual(guideGeneralFirst.mimeType, "text/markdown");
    assert.ok(guideGeneralFirst.text?.includes(`### chronicle-mcp (v${expectedVersion})`));

    const guideRes = await client.readResource({ uri: "chronicle://guide/search" });
    const guideFirst = guideRes.contents[0] as { mimeType?: string; text?: string };
    assert.strictEqual(guideFirst.mimeType, "text/markdown");
    assert.ok(guideFirst.text?.includes("## Topic: Search, Steps & Transcript Slicing"));

    const statusRes = await client.readResource({ uri: "chronicle://status" });
    const statusText = (statusRes.contents[0] as { text: string }).text;
    assert.strictEqual(statusText.includes("dbPath"), false, "dbPath key must not appear in chronicle://status");
    assert.strictEqual(statusText.includes("secret-db.sqlite"), false, "dbPath value must not leak in status");
    const statusJson = JSON.parse(statusText) as {
      health: { totalSessions: number };
      config: Record<string, unknown>;
      authorizedExportRoots: string[];
    };
    assert.strictEqual(statusJson.health.totalSessions, 2);
    assert.strictEqual("dbPath" in statusJson.config, false);
    assert.ok(statusJson.authorizedExportRoots.includes(fs.realpathSync(brainDir)));

    const artRes = await client.readResource({ uri: "chronicle://sessions/contract-root-1/artifacts/notes.md" });
    const artText = (artRes.contents[0] as { text: string }).text;
    assert.ok(artText.includes("Exact notes body."));
    assert.strictEqual(artText.includes("Should never match notes.md"), false);

    const inboxRes = await client.readResource({ uri: "chronicle://sessions/contract-child-1/inbox" });
    const inboxJson = JSON.parse((inboxRes.contents[0] as { text: string }).text) as {
      supported: boolean;
      pendingCount: number;
    };
    assert.strictEqual(inboxJson.supported, true);
    assert.strictEqual(inboxJson.pendingCount, 1);
  });

  it("rejects adversarial resource URIs on both {filename} and {sessionId} and oversized artifacts with structured stderr logging", async () => {
    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });

    const symlinkPath = path.join(brainDir, "contract-root-1", "evil-link.md");
    const hasSymlink = tryCreateSymlink(path.join(brainDir, "contract-root-1", "secret.env"), symlinkPath, "file");

    const badArtifactUris = [
      "chronicle://sessions/contract-root-1/artifacts/%2e%2e%2fsecret.md",
      "chronicle://sessions/contract-root-1/artifacts/%E0%A4%A",
      "chronicle://sessions/contract-root-1/artifacts/%ZZ",
      "chronicle://sessions/contract-root-1/artifacts/notes.md%00.txt",
      "chronicle://sessions/contract-root-1/artifacts/sub/secret.md",
      "chronicle://sessions/contract-root-1/artifacts/..%5Csecret.md",
      "chronicle://sessions/contract-root-1/artifacts/secret.env",
      "chronicle://sessions/contract-root-1/artifacts/huge.md",
      ...(hasSymlink ? ["chronicle://sessions/contract-root-1/artifacts/evil-link.md"] : []),
    ];

    for (const uri of badArtifactUris) {
      await assert.rejects(async () => client.readResource({ uri }), `Expected rejection for ${uri}`);
    }

    const badSessionUris = [
      "chronicle://sessions/%E0%A4%A/artifacts/notes.md",
      "chronicle://sessions/%ZZ/artifacts/notes.md",
      "chronicle://sessions/%2e%2e%2f/artifacts/notes.md",
      "chronicle://sessions/%252e%252e%252f/artifacts/notes.md",
      "chronicle://sessions/%E0%A4%A/inbox",
      "chronicle://sessions/%ZZ/inbox",
      "chronicle://sessions/%2e%2e%2f/inbox",
      "chronicle://sessions/%252e%252e%252f/inbox",
    ];

    for (const uri of badSessionUris) {
      stderrLines.length = 0;
      let errMsg = "";
      try {
        await client.readResource({ uri });
        assert.fail(`Expected rejection for ${uri}`);
      } catch (e: unknown) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      assert.strictEqual(errMsg.includes("stack"), false);
      const resourceLog = stderrLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.event === "resource.error");
      assert.ok(resourceLog, `Expected resource.error stderr log for ${uri}`);
      assert.strictEqual(resourceLog.level, "error");
      assert.strictEqual(resourceLog.code, "INVALID_ARGUMENT");
      assert.ok(resourceLog.cause);
      assert.ok(typeof resourceLog.stack === "string");
    }

    // Transport stays responsive after resource errors
    const { tools } = await client.listTools();
    assert.strictEqual(tools.length, 8);
  });

  it("rejects non-string, array, and empty URI template variables with INVALID_ARGUMENT", async () => {
    const callbacks = new Map<string, (uri: URL, vars: Record<string, unknown>, extra: unknown) => Promise<unknown>>();
    const fakeServer = {
      registerResource(
        name: string,
        _uriOrTemplate: unknown,
        _meta: unknown,
        cb: (uri: URL, vars: Record<string, unknown>, extra: unknown) => Promise<unknown>,
      ) {
        callbacks.set(name, cb);
      },
    } as unknown as McpServer;
    const ctx = createToolContext(loadConfig([], {}), { store, adapters: [stubAdapter] });
    const passWrap = ((_name: string, fn: unknown) => fn) as Parameters<typeof registerChronicleResources>[2];
    registerChronicleResources(fakeServer, ctx, passWrap);

    const artCb = callbacks.get("session_artifact")!;
    const inboxCb = callbacks.get("session_inbox")!;
    const guideCb = callbacks.get("chronicle_guide")!;

    const badCases: Array<[typeof artCb, Record<string, unknown>]> = [
      [guideCb, { topic: ["search"] }],
      [guideCb, { topic: "" }],
      [artCb, { sessionId: ["a", "b"], filename: "notes.md" }],
      [artCb, { sessionId: "", filename: "notes.md" }],
      [artCb, { sessionId: "contract-root-1", filename: ["notes.md"] }],
      [artCb, { sessionId: "contract-root-1", filename: "" }],
      [inboxCb, { sessionId: ["contract-child-1"] }],
      [inboxCb, { sessionId: "" }],
    ];

    for (const [cb, vars] of badCases) {
      await assert.rejects(
        async () => cb(new URL("chronicle://test"), vars, {}),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.strictEqual((err as { code?: string }).code, "INVALID_ARGUMENT");
          return true;
        },
      );
    }
  });

  it("executes sync_history with force=false default, outputSchema validation, and progress notifications", async () => {
    const receivedNotifications: Array<{ progressToken: string | number; progress: number; message?: string }> = [];
    client.setNotificationHandler(ProgressNotificationSchema, (notification) => {
      receivedNotifications.push(notification.params);
    });

    const syncRes = await client.callTool({
      name: "sync_history",
      arguments: {},
      _meta: { progressToken: "tok-1" },
    });
    assert.ok(!syncRes.isError);
    assert.strictEqual(stubDiscoverCalls, 1);
    assert.strictEqual(lastDiscoverOptions?.force, false);
    const sc = syncRes.structuredContent as Record<string, unknown>;
    assert.strictEqual(sc.status, "completed");
    assert.strictEqual(sc.forceApplied, false);
    assert.strictEqual(sc.indexedCount, 1);
    assert.deepStrictEqual(sc.warnings, []);
    assert.deepStrictEqual(sc, JSON.parse(extractFirstText(syncRes)));
    assert.ok(receivedNotifications.length >= 2);
  });

  it("emits WarningCodeSchema entries from sync_history for cooldown, cancellation, and partial failure", async () => {
    const cases: Array<{ res: SyncResult; expectedCode: string }> = [
      {
        res: {
          scannedCount: 0,
          indexedCount: 0,
          unchangedCount: 0,
          failedCount: 0,
          skippedDueToCooldown: true,
          cancelled: false,
        },
        expectedCode: "SYNC_SKIPPED_COOLDOWN",
      },
      {
        res: {
          scannedCount: 1,
          indexedCount: 0,
          unchangedCount: 0,
          failedCount: 0,
          skippedDueToCooldown: false,
          cancelled: true,
        },
        expectedCode: "SYNC_CANCELLED",
      },
      {
        res: {
          scannedCount: 2,
          indexedCount: 1,
          unchangedCount: 0,
          failedCount: 1,
          skippedDueToCooldown: false,
          cancelled: false,
        },
        expectedCode: "SYNC_PARTIAL_FAILURE",
      },
    ];

    for (const tc of cases) {
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      const s = createChronicleServer(loadConfig([], {}), {
        store,
        adapters: [],
        embeddingClient: new MockEmbeddingClient(),
        syncRunner: async () => tc.res,
        closeStore: () => {},
      });
      const c = new Client({ name: "sync-warn-client", version: "1.0.0" });
      await s.connect(sTrans);
      await c.connect(cTrans);
      try {
        const callRes = await c.callTool({ name: "sync_history", arguments: {} });
        assert.ok(!callRes.isError);
        const sc = callRes.structuredContent as { warnings: Array<{ code: string; message: string }> };
        assert.ok(sc.warnings.some((w) => w.code === tc.expectedCode));
        for (const w of sc.warnings) {
          assert.ok(WarningCodeSchema.safeParse(w.code).success);
        }
      } finally {
        await c.close();
        await s.close();
      }
    }
  });

  it("executes list_sessions, search_history, query_steps, inspect_session, query_transcript, stats, and benchmarks with v3 camelCase contracts", async () => {
    const listCompact = await client.callTool({
      name: "list_sessions",
      arguments: { format: "json", detailLevel: "compact" },
    });
    const compactEnvelope = JSON.parse(extractFirstText(listCompact)) as {
      sessions: Array<Record<string, unknown>>;
      totalCount: number;
      hasMore: boolean;
    };
    assert.strictEqual(compactEnvelope.totalCount, 2);
    assert.strictEqual(compactEnvelope.hasMore, false);
    assert.deepStrictEqual(Object.keys(compactEnvelope.sessions[0]), [
      "id",
      "title",
      "projectPath",
      "totalTurns",
      "totalSteps",
      "role",
    ]);

    const listFull = await client.callTool({
      name: "list_sessions",
      arguments: { format: "json", detailLevel: "full" },
    });
    const fullEnvelope = JSON.parse(extractFirstText(listFull)) as { sessions: Array<Record<string, unknown>> };
    assert.ok("errorCount" in fullEnvelope.sessions[0]);
    assert.ok("totalTokens" in fullEnvelope.sessions[0]);
    assert.ok("createdAt" in fullEnvelope.sessions[0]);

    const searchRes = await client.callTool({
      name: "search_history",
      arguments: { query: "storage", format: "json", detailLevel: "full" },
    });
    const searchPayload = JSON.parse(extractFirstText(searchRes)) as {
      requestedMode: string;
      effectiveMode: string;
      results: Array<{ sessionId: string }>;
    };
    assert.strictEqual(searchPayload.requestedMode, "hybrid");
    assert.strictEqual(searchPayload.results[0].sessionId, "contract-root-1");

    const stepsRes = await client.callTool({
      name: "query_steps",
      arguments: { status: "ERROR", format: "json" },
    });
    const stepsPayload = JSON.parse(extractFirstText(stepsRes)) as {
      totalCount: number;
      steps: Array<{ toolName: string }>;
    };
    assert.strictEqual(stepsPayload.totalCount, 1);
    assert.strictEqual(stepsPayload.steps[0].toolName, "patch_file");

    const inspectOverview = await client.callTool({
      name: "inspect_session",
      arguments: { sessionId: "contract-root-1" },
    });
    assert.ok(!inspectOverview.isError);
    assert.ok(extractFirstText(inspectOverview).includes("# Session Overview: `contract-root-1`"));
    assert.ok(extractFirstText(inspectOverview).includes("implementation_plan.md"));

    const inspectArtifacts = await client.callTool({
      name: "inspect_session",
      arguments: { sessionId: "contract-root-1", view: "artifacts", includeSubtree: true, artifactName: "plan" },
    });
    assert.ok(!inspectArtifacts.isError);
    assert.ok(extractFirstText(inspectArtifacts).includes("implementation_plan.md"));

    const turnZero = await client.callTool({
      name: "query_transcript",
      arguments: { sessionId: "contract-root-1", turnIndex: 0 },
    });
    assert.ok(!turnZero.isError);
    assert.strictEqual(extractFirstText(turnZero), "");

    const statsMd = await client.callTool({
      name: "get_tool_usage_stats",
      arguments: { projectPath: "d:/projects/contract-app" },
    });
    assert.ok(!statsMd.isError);
    assert.ok(extractFirstText(statsMd).includes("# Tool Usage & Execution Statistics"));

    const benchRes = await client.callTool({
      name: "get_session_benchmarks",
      arguments: { sessionIds: ["contract-root-1", "contract-child-1"] },
    });
    assert.ok(!benchRes.isError);
    assert.ok(extractFirstText(benchRes).includes("# Session Benchmarking Report"));
  });

  it("maps domain, output, embedding, and RangeError failures through ErrorEnvelopeSchema and logs stderr diagnostics", async () => {
    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });

    // query_transcript unknown session -> SESSION_NOT_FOUND
    const unknownTr = parseErrorEnvelope(
      await client.callTool({ name: "query_transcript", arguments: { sessionId: "non-existent-session-xyz" } }),
    );
    assert.strictEqual(unknownTr.code, "SESSION_NOT_FOUND");

    // query_transcript blocked output path -> PATH_BLOCKED
    const outsidePath =
      process.platform === "win32" ? "Z:\\unauthorized\\escape.md" : "/etc/chronicle-unauthorized/escape.md";
    const blockedTr = parseErrorEnvelope(
      await client.callTool({
        name: "query_transcript",
        arguments: { sessionId: "contract-root-1", output: outsidePath },
      }),
    );
    assert.strictEqual(blockedTr.code, "PATH_BLOCKED");

    // search_history semantic mode with throwing embeddingClient -> EMBEDDING_UNAVAILABLE + stderr stack/cause
    const throwingEmbedding: EmbeddingClient = {
      modelName: "throwing-test",
      async embed() {
        throw new Error("Ollama offline");
      },
    };
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const embServer = createChronicleServer(loadConfig([], {}), {
      store,
      adapters: [stubAdapter],
      embeddingClient: throwingEmbedding,
      closeStore: () => {},
    });
    const embClient = new Client({ name: "emb-err-client", version: "1.0.0" });
    await embServer.connect(sTrans);
    await embClient.connect(cTrans);
    try {
      stderrLines.length = 0;
      const embErr = parseErrorEnvelope(
        await embClient.callTool({ name: "search_history", arguments: { query: "storage", mode: "semantic" } }),
      );
      assert.strictEqual(embErr.code, "EMBEDDING_UNAVAILABLE");
      const log = stderrLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.event === "tool.error");
      assert.ok(log);
      assert.strictEqual(log.code, "EMBEDDING_UNAVAILABLE");
      assert.ok(log.cause);
      assert.ok(typeof log.stack === "string");
    } finally {
      await embClient.close();
      await embServer.close();
    }

    // query_transcript with forbidden prototype projection key -> RangeError mapped to INVALID_ARGUMENT
    const projErr = parseErrorEnvelope(
      await client.callTool({
        name: "query_transcript",
        arguments: { sessionId: "contract-root-1", format: "json", fields: ["__proto__"] },
      }),
    );
    assert.strictEqual(projErr.code, "INVALID_ARGUMENT");

    // Direct wrapTool check for raw RangeError -> INVALID_ARGUMENT
    const ctx = createToolContext(loadConfig([], {}), { store, adapters: [stubAdapter] });
    const wrap = createToolWrapper(ctx);
    const wrappedRange = wrap("range_probe", async () => {
      throw new RangeError("bad field projection");
    });
    const rangeErr = parseErrorEnvelope(await wrappedRange({}, {}));
    assert.strictEqual(rangeErr.code, "INVALID_ARGUMENT");

    // Invalid timeRange rejected over MCP wire
    const badRange = await client.callTool({
      name: "list_sessions",
      arguments: { timeRange: { start: "2026-02-30" } },
    });
    assert.strictEqual(badRange.isError, true);
  });

  it("isolates parallel createChronicleServer instances across store, embeddingClient, adapters, and keeps sync_history when autoSync=true", async () => {
    const localBrainDir = path.join(tempDir, "local-brain");
    const localSessDir = path.join(localBrainDir, "local-only-1");
    fs.mkdirSync(localSessDir, { recursive: true });
    fs.writeFileSync(path.join(localSessDir, "notes.md"), "Local adapter artifact body.", "utf-8");

    const localStore = new SqliteHistoryStore(":memory:");
    localStore.saveSession(
      {
        id: "local-only-1",
        adapter: "antigravity",
        title: "Local Isolated Session",
        projectPath: "d:/projects/local-app",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "localalpha search token",
        artifacts: ["notes.md"],
      },
      [
        {
          turnIndex: 1,
          userPrompt: "localalpha search token",
          assistantResponse: "Local response body.",
          turnText: "localalpha search token Local response body.",
          createdAt: 1500,
        },
      ],
      [],
    );

    let embedCalls = 0;
    const localEmbed: EmbeddingClient = {
      modelName: "local-mock",
      async embed(texts: string[]) {
        embedCalls += texts.length;
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };

    const localAdapter: HistoryAdapter = {
      name: "antigravity",
      getArtifactBaseDir: () => localBrainDir,
      getSessionArtifactDir: (sid: string) => path.join(localBrainDir, sid),
      getInbox: () => ({ pendingCount: 7, undelivered: [{ id: "local-msg", content: "Isolated inbox" }] }),
      async discoverSessions() {
        return [];
      },
    };

    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const autoSyncServer = createChronicleServer(loadConfig(["--auto-sync"], {}), {
      store: localStore,
      adapters: [localAdapter],
      embeddingClient: localEmbed,
      syncRunner: async () => ({
        scannedCount: 0,
        indexedCount: 0,
        unchangedCount: 0,
        failedCount: 0,
        skippedDueToCooldown: true,
        cancelled: false,
      }),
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
        true,
        "sync_history must remain registered when autoSync=true",
      );

      // Search executes against localStore using localEmbed and never sees outer contract-root-1
      const searchRes = await localClient.callTool({
        name: "search_history",
        arguments: { query: "localalpha", mode: "hybrid", format: "json" },
      });
      const searchText = extractFirstText(searchRes);
      assert.ok(searchText.includes("local-only-1"));
      assert.strictEqual(searchText.includes("contract-root-1"), false);
      assert.ok(embedCalls >= 1, "Injected embeddingClient must be invoked");

      // Custom adapters isolated for status, inbox, and artifacts
      const statusText = (
        (await localClient.readResource({ uri: "chronicle://status" })).contents[0] as { text: string }
      ).text;
      const statusJson = JSON.parse(statusText) as { authorizedExportRoots: string[] };
      assert.ok(statusJson.authorizedExportRoots.includes(fs.realpathSync(localBrainDir)));
      assert.strictEqual(statusJson.authorizedExportRoots.includes(fs.realpathSync(brainDir)), false);

      const inboxText = (
        (await localClient.readResource({ uri: "chronicle://sessions/local-only-1/inbox" })).contents[0] as {
          text: string;
        }
      ).text;
      assert.strictEqual(JSON.parse(inboxText).pendingCount, 7);

      const artText = (
        (await localClient.readResource({ uri: "chronicle://sessions/local-only-1/artifacts/notes.md" }))
          .contents[0] as {
          text: string;
        }
      ).text;
      assert.ok(artText.includes("Local adapter artifact body."));

      assert.strictEqual(closeStoreCalls, 0);
    } finally {
      await localClient.close();
      await autoSyncServer.close();
      localStore.close();
    }
  });

  it("matches dynamic package.json version on both chronicle://guide/{topic} and opt-in chronicle_guide tool", async () => {
    const expectedVersion = readPackageVersion();
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const guideServer = createChronicleServer(loadConfig(["--guide-tool"], {}), {
      store,
      adapters: [stubAdapter],
      embeddingClient: new MockEmbeddingClient(),
      closeStore: () => {},
    });
    const guideClient = new Client({ name: "guide-version-client", version: "1.0.0" });
    await guideServer.connect(sTrans);
    await guideClient.connect(cTrans);
    try {
      const resourceRes = await guideClient.readResource({ uri: "chronicle://guide/general" });
      const resourceText = (resourceRes.contents[0] as { text: string }).text;
      assert.ok(resourceText.includes(`### chronicle-mcp (v${expectedVersion})`));

      const toolRes = await guideClient.callTool({ name: "chronicle_guide", arguments: { topic: "general" } });
      assert.ok(!toolRes.isError);
      const parsed = JSON.parse(extractFirstText(toolRes)) as { version: string; content: string };
      assert.strictEqual(parsed.version, expectedVersion);
      assert.ok(parsed.content.includes(`### chronicle-mcp (v${expectedVersion})`));
    } finally {
      await guideClient.close();
      await guideServer.close();
    }
  });

  it("rejects legacy aliases, invalid cross-field flags, and unknown keys end-to-end", async () => {
    const rejectedCalls: Array<{ name: string; args: Record<string, unknown>; label: string }> = [
      { name: "list_sessions", args: { order: ["id"] }, label: "order alias on list_sessions" },
      {
        name: "search_history",
        args: { query: "storage", order: ["sessionId"] },
        label: "order alias on search_history",
      },
      {
        name: "query_transcript",
        args: { sessionId: "contract-root-1", order: ["turnIndex"] },
        label: "array order alias on query_transcript",
      },
      {
        name: "query_transcript",
        args: { sessionId: "contract-root-1", dialogueDetailLevel: "full" },
        label: "dialogueDetailLevel alias",
      },
      {
        name: "get_session_benchmarks",
        args: { sessionIds: ["contract-root-1"], linechart_output: "out.html" },
        label: "linechart_output alias",
      },
      {
        name: "search_history",
        args: { query: "storage", filter: { hasErrors: true } },
        label: "nested filter on search_history",
      },
      {
        name: "query_transcript",
        args: { sessionId: "contract-root-1", toolFilter: { status: "ERROR" } },
        label: "nested toolFilter on query_transcript",
      },
      {
        name: "search_history",
        args: { query: "storage", mode: "hybrid", onlyUserPrompts: true },
        label: "onlyUserPrompts in hybrid mode",
      },
      {
        name: "search_history",
        args: { query: "storage", mode: "semantic", onlyUserPrompts: true },
        label: "onlyUserPrompts in semantic mode",
      },
      {
        name: "search_history",
        args: { query: "storage", onlyRoot: true, onlySubagents: true },
        label: "conflicting onlyRoot + onlySubagents",
      },
      { name: "list_sessions", args: { unknownFlag: true }, label: "unknown key on list_sessions" },
      { name: "list_sessions", args: { offset: 1e20 }, label: "unsafe integer offset (>MAX_SAFE_INTEGER)" },
      { name: "query_steps", args: { unknownFlag: true }, label: "unknown key on query_steps" },
      {
        name: "inspect_session",
        args: { sessionId: "contract-root-1", unknownFlag: true },
        label: "unknown key on inspect_session",
      },
      { name: "get_tool_usage_stats", args: { unknownFlag: true }, label: "unknown key on get_tool_usage_stats" },
    ];

    for (const tc of rejectedCalls) {
      const res = await client.callTool({ name: tc.name, arguments: tc.args });
      assert.strictEqual(res.isError, true, `Expected rejection for ${tc.label}`);
    }
  });

  it("enforces pure-retriever end-to-end contracts across all 8 tools", async () => {
    // Seed ambiguous prefix sessions, long prompt (>500 chars), multi-line >512 KB artifact, and thrashing loop
    const longPrompt = `LONGPROMPT_START_${"P".repeat(620)}_LONGPROMPT_END`;
    const longResponse = `LONGRESP_START_${"R".repeat(320)}_LONGRESP_END`;
    store.saveSession(
      {
        id: "ambig01-alpha",
        adapter: "antigravity",
        title: "Ambiguous Alpha",
        projectPath: "d:/projects/pure-v3",
        createdAt: 10000,
        lastActiveAt: 12000,
        firstPrompt: longPrompt,
      },
      [
        {
          turnIndex: 1,
          userPrompt: longPrompt,
          assistantResponse: longResponse,
          turnText: `${longPrompt} ${longResponse}`,
          inputTokens: 300,
          outputTokens: 150,
          toolCount: 3,
          errorCount: 3,
          createdAt: 11000,
        },
      ],
      [
        {
          stepIndex: 0,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          kind: "mcp",
          toolName: "flaky_tool",
          serverName: "srv_a",
          toolArgs: '{"attempt":1}',
          status: "ERROR",
          errorMessage: "NEEDLE_ERR_1 first failure",
          toolDurationMs: 20,
          createdAt: 11100,
        },
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          kind: "mcp",
          toolName: "flaky_tool",
          serverName: "srv_a",
          toolArgs: '{"attempt":2}',
          status: "ERROR",
          errorMessage: "NEEDLE_ERR_2 second failure",
          toolDurationMs: 25,
          createdAt: 11200,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 3,
          category: "execution",
          kind: "mcp",
          toolName: "flaky_tool",
          serverName: "srv_a",
          toolArgs: '{"attempt":3}',
          status: "ERROR",
          errorMessage: "NEEDLE_ERR_3 latest failure",
          toolDurationMs: 30,
          createdAt: 11300,
        },
      ],
    );
    store.saveSession(
      {
        id: "ambig01-beta",
        adapter: "antigravity",
        title: "Ambiguous Beta",
        projectPath: "d:/projects/pure-v3",
        createdAt: 10001,
        lastActiveAt: 12001,
        firstPrompt: "Beta prompt",
      },
      [
        {
          turnIndex: 1,
          userPrompt: "Beta prompt",
          assistantResponse: "Beta response",
          turnText: "Beta prompt Beta response",
          createdAt: 11001,
        },
      ],
      [],
    );

    // Write >512 KB line-delimited markdown artifact for contract-root-1
    const bigLines: string[] = [];
    for (let i = 1; i <= 6000; i++) {
      bigLines.push(`Line ${i}: ${"x".repeat(90)}`);
    }
    fs.writeFileSync(path.join(brainDir, "contract-root-1", "big_lines.md"), bigLines.join("\n"), "utf-8");

    // 1. AMBIGUOUS_SESSION_ID & SESSION_NOT_FOUND
    const ambigErr = parseErrorEnvelope(
      await client.callTool({ name: "inspect_session", arguments: { sessionId: "ambig01" } }),
    );
    assert.strictEqual(ambigErr.code, "AMBIGUOUS_SESSION_ID");
    assert.ok(ambigErr.message.includes("ambig01-alpha"));
    assert.ok(ambigErr.message.includes("ambig01-beta"));

    const notFoundErr = parseErrorEnvelope(
      await client.callTool({ name: "inspect_session", arguments: { sessionId: "does-not-exist-999" } }),
    );
    assert.strictEqual(notFoundErr.code, "SESSION_NOT_FOUND");

    // 2. maxFieldChars=0 unlimited retrieval in search_history & query_transcript
    const searchUnlimited = await client.callTool({
      name: "search_history",
      arguments: {
        query: "LONGPROMPT_START",
        mode: "keyword",
        maxFieldChars: 0,
        format: "json",
        detailLevel: "full",
      },
    });
    assert.ok(!searchUnlimited.isError);
    const searchHits = JSON.parse(extractFirstText(searchUnlimited)) as {
      results: Array<{ matchedUserPrompt: string; matchedAssistantSnippet: string }>;
    };
    assert.strictEqual(searchHits.results.length, 1);
    assert.ok(searchHits.results[0].matchedUserPrompt.includes("_LONGPROMPT_END"));
    assert.ok(searchHits.results[0].matchedAssistantSnippet.includes("_LONGRESP_END"));

    const trUnlimited = await client.callTool({
      name: "query_transcript",
      arguments: {
        sessionId: "ambig01-alpha",
        turnIndex: 1,
        detailLevel: { dialogue: "both", executions: "error", thinking: false, system: false },
        maxFieldChars: 0,
      },
    });
    const trUnlimitedText = extractFirstText(trUnlimited);
    assert.ok(trUnlimitedText.includes("_LONGPROMPT_END"));
    assert.ok(trUnlimitedText.includes("_LONGRESP_END"));

    // 3. maxTotalChars continuation hint
    const budgetedList = await client.callTool({
      name: "list_sessions",
      arguments: { limit: 10, maxTotalChars: 80 },
    });
    const budgetedText = extractFirstText(budgetedList);
    assert.ok(budgetedText.includes("truncated") || budgetedText.includes("omitted"));

    // 4. query_steps + groupBy
    const groupedSteps = await client.callTool({
      name: "query_steps",
      arguments: { sessionIds: ["ambig01-alpha"], groupBy: "tool", format: "json" },
    });
    const groupedPayload = JSON.parse(extractFirstText(groupedSteps)) as {
      groups?: Array<{ key: string; count: number }>;
    };
    assert.ok(Array.isArray(groupedPayload.groups));
    assert.ok(groupedPayload.groups.some((g) => g.key === "srv_a::flaky_tool" && g.count === 3));

    // 5. inspect_session all 4 views including >512 KB artifact line slicing
    for (const view of ["overview", "relationship", "artifacts", "delivery"] as const) {
      const viewRes = await client.callTool({
        name: "inspect_session",
        arguments: {
          sessionId: "contract-root-1",
          view,
          ...(view === "artifacts" ? { artifactName: "big_lines.md", startLine: 5, endLine: 7 } : {}),
        },
      });
      assert.ok(!viewRes.isError, `inspect_session view=${view} should succeed`);
      const text = extractFirstText(viewRes);
      if (view === "artifacts") {
        assert.ok(text.includes("Line 5:"));
        assert.ok(text.includes("Line 7:"));
        assert.strictEqual(text.includes("Line 20:"), false);
      }
    }

    // 6. query_transcript dialogue/executions/startStep/endStep/matchText
    const slicedTr = await client.callTool({
      name: "query_transcript",
      arguments: {
        sessionId: "ambig01-alpha",
        turnIndex: 1,
        startStep: 1,
        endStep: 2,
        matchText: "needle_err_2",
        detailLevel: { dialogue: "off", executions: "error", thinking: false, system: false },
      },
    });
    assert.ok(!slicedTr.isError);
    const slicedText = extractFirstText(slicedTr);
    assert.ok(slicedText.includes("NEEDLE_ERR_2"));
    assert.strictEqual(slicedText.includes("NEEDLE_ERR_1"), false);
    assert.strictEqual(slicedText.includes("LONGPROMPT_START"), false);

    // 7. get_tool_usage_stats markdown ## Thrashing Loops + topN
    const statsRes = await client.callTool({
      name: "get_tool_usage_stats",
      arguments: { sessionIds: ["ambig01-alpha"], thrashThreshold: 3, topN: 1, format: "markdown" },
    });
    assert.ok(!statsRes.isError);
    const statsText = extractFirstText(statsRes);
    assert.ok(statsText.includes("## Thrashing Loops"));
    assert.ok(statsText.includes("flaky_tool"));
    assert.ok(statsText.includes("NEEDLE_ERR_3"));

    // 8. get_session_benchmarks JSON / includeSubtree / tokenSource / chartOutput failure
    const benchJsonRes = await client.callTool({
      name: "get_session_benchmarks",
      arguments: {
        sessionIds: ["contract-root-1", "missing-bench-id"],
        includeSubtree: true,
        format: "json",
      },
    });
    assert.ok(!benchJsonRes.isError);
    const benchPayload = JSON.parse(extractFirstText(benchJsonRes)) as {
      metrics: Array<{ sessionId: string; tokenSource?: string }>;
      missingSessionIds: string[];
      warnings: Array<{ code: string }>;
    };
    assert.ok(benchPayload.metrics.length >= 1);
    assert.ok("tokenSource" in benchPayload.metrics[0]);
    assert.deepStrictEqual(benchPayload.missingSessionIds, ["missing-bench-id"]);
    assert.ok(benchPayload.warnings.some((w) => w.code === "MISSING_SESSIONS_SKIPPED"));

    const blockedChartPath =
      process.platform === "win32" ? "Z:\\unauthorized\\chart.html" : "/etc/chronicle-unauthorized/chart.html";
    const chartErr = parseErrorEnvelope(
      await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: ["contract-root-1"],
          chartOutput: blockedChartPath,
        },
      }),
    );
    assert.strictEqual(chartErr.code, "PATH_BLOCKED");
  });
});
