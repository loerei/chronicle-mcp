import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionData, StepData, TurnData } from "../adapters/types.js";
import { SqliteHistoryStore, setStore } from "../db.js";
import { EMBEDDING_DIMENSION, type EmbeddingClient, getEmbeddingClient, setEmbeddingClient } from "../embeddings.js";
import { handleCallToolRequest, server } from "../index.js";
import { getSessionDetailsFromDb, queryTranscript, searchHistory } from "../search.js";
import { MockEmbeddingClient } from "./doubles/MockEmbeddingClient.js";

function makeSession(id: string, overrides: Partial<SessionData> = {}): SessionData {
  return {
    id,
    title: `Session ${id}`,
    adapter: "antigravity",
    projectPath: "/workspace/demo",
    role: "Researcher",
    firstPrompt: `First prompt for ${id}`,
    createdAt: 1700000000000,
    lastActiveAt: 1700000050000,
    totalTurns: 2,
    totalSteps: 3,
    errorCount: 0,
    ...overrides,
  };
}

function makeTurn(turnIndex: number, overrides: Partial<TurnData> = {}): TurnData {
  const userPrompt = `Prompt ${turnIndex} `.repeat(20);
  const assistantResponse = `Response ${turnIndex} `.repeat(20);
  return {
    turnIndex,
    userPrompt,
    assistantResponse,
    turnText: `${userPrompt} ${assistantResponse}`,
    turnVector: new Float32Array(EMBEDDING_DIMENSION),
    createdAt: 1700000000000 + turnIndex * 1000,
    inputTokens: 100,
    outputTokens: 50,
    thinkingTokens: 10,
    toolCount: 1,
    errorCount: 0,
    ...overrides,
  };
}

describe("Edge-Case Coverage Contracts", () => {
  let originalEmbeddingClient: EmbeddingClient;
  let originalAutoSync: string | undefined;

  beforeEach(() => {
    originalEmbeddingClient = getEmbeddingClient();
    setEmbeddingClient(new MockEmbeddingClient());
    originalAutoSync = process.env.CHRONICLE_AUTO_SYNC;
    delete process.env.CHRONICLE_AUTO_SYNC;
  });

  afterEach(() => {
    setEmbeddingClient(originalEmbeddingClient);
    setStore(null as unknown as SqliteHistoryStore);
    if (originalAutoSync !== undefined) {
      process.env.CHRONICLE_AUTO_SYNC = originalAutoSync;
    } else {
      delete process.env.CHRONICLE_AUTO_SYNC;
    }
  });

  it("filters SqliteHistoryStore sessions by role/hasErrors and queries steps with tool/server filters and negative turnIndex", () => {
    const sqlite = new SqliteHistoryStore(":memory:");
    try {
      const s1 = makeSession("sql-sess-1", { role: "Reviewer", errorCount: 2 });
      const s2 = makeSession("sql-sess-2", { role: "Builder", errorCount: 0 });
      const qVec = new Float32Array(EMBEDDING_DIMENSION).fill(0.1);
      const turns = [
        makeTurn(1, { errorCount: 1, turnVector: qVec }),
        makeTurn(2, { errorCount: 0, turnVector: qVec }),
      ];
      const steps: StepData[] = [
        {
          stepIndex: 0,
          turnIndex: 1,
          category: "execution",
          type: "MCP_TOOL",
          kind: "mcp",
          toolName: "github/list_issues",
          serverName: "github",
          status: "DONE",
        },
        {
          stepIndex: 1,
          turnIndex: 2,
          category: "execution",
          type: "MCP_TOOL",
          kind: "mcp",
          toolName: "chronicle/search_history",
          serverName: "chronicle",
          status: "ERROR",
        },
      ];
      sqlite.saveSession(s1, turns, steps);
      sqlite.saveSession(s2, [makeTurn(1, { errorCount: 0, turnVector: qVec })], []);

      expect(sqlite.searchTurnsVector(qVec, 10, { filter: { role: "review" } }).length).toBeGreaterThan(0);
      expect(sqlite.searchTurnsVector(qVec, 10, { filter: { hasErrors: true } }).map((r) => r.sessionId)).toEqual([
        "sql-sess-1",
      ]);
      expect(sqlite.searchTurnsVector(qVec, 10, { filter: { hasErrors: false } }).length).toBeGreaterThan(0);

      expect(sqlite.getSteps("sql-sess-1", { serverName: "github", toolName: ["github/list_issues"] })).toHaveLength(1);
      expect(sqlite.getSteps("sql-sess-1", { serverName: "chronicle", status: "ERROR" })).toHaveLength(1);

      const latestSqlSteps = sqlite.getSteps("sql-sess-1", { turnIndex: -1 });
      expect(latestSqlSteps.map((s) => s.turnIndex)).toEqual([2]);
    } finally {
      sqlite.close();
    }
  });

  it("serves getSessionDetailsFromDb and handleCallToolRequest('get_session_details') from SqliteHistoryStore without getDb()", async () => {
    const sqlite = new SqliteHistoryStore(":memory:");
    try {
      sqlite.saveSession(makeSession("parent-det", { title: "Parent Session" }), [makeTurn(1)], []);
      sqlite.saveSession(
        makeSession("target-det", {
          title: "Target Detail Session",
          parentId: "parent-det",
          rootId: "parent-det",
          depth: 1,
        }),
        [makeTurn(1)],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "user",
            type: "USER_INPUT",
            status: "DONE",
            content: "Inspect target detail session",
            createdAt: 1700000001000,
          },
          {
            stepIndex: 2,
            turnIndex: 1,
            stepOrder: 2,
            category: "execution",
            type: "MCP_TOOL",
            kind: "mcp",
            toolName: "list_sessions",
            serverName: "chronicle",
            status: "DONE",
            content: "Executed list_sessions",
            createdAt: 1700000002000,
          },
        ],
      );
      sqlite.saveSession(
        makeSession("child-det", {
          title: "Child Subagent",
          parentId: "target-det",
          rootId: "parent-det",
          depth: 2,
        }),
        [makeTurn(1)],
        [],
      );
      setStore(sqlite);

      const details = await getSessionDetailsFromDb("target-det", { includeToolCalls: true });
      expect(details).not.toBeNull();
      expect(details.id).toBe("target-det");
      expect(details.parent_id).toBe("parent-det");
      expect(details.steps.length).toBeGreaterThan(0);
      const convStep = details.steps.find((s: any) => s.step_index === 1);
      expect(convStep?.conversation_step_index).toBe(1);

      const toolRes = await handleCallToolRequest("get_session_details", {
        sessionId: "target-det",
        includeToolCalls: true,
      });
      expect(toolRes.isError).not.toBe(true);
      const mdText: string = toolRes.content[0].text;
      expect(mdText).toContain("Parent Session");
      expect(mdText).toContain("Subagents Spawned");
      expect(mdText).toContain("Child Subagent");
      expect(mdText).toContain("Inspect target detail session");
    } finally {
      sqlite.close();
    }
  });

  it("handles queryTranscript server/kind filters, summary+thinking rendering, and directory output export", async () => {
    const sqlite = new SqliteHistoryStore(":memory:");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-edge-out-"));
    try {
      sqlite.saveSession(
        makeSession("qt-edge-1"),
        [makeTurn(1)],
        [
          {
            stepIndex: 0,
            turnIndex: 1,
            category: "execution",
            type: "MCP_TOOL",
            kind: "mcp",
            toolName: "list_issues",
            serverName: "github",
            status: "DONE",
            thinking: "Need to inspect issues first",
            toolArgs: '{"state":"open"}',
          },
          {
            stepIndex: 1,
            turnIndex: 1,
            category: "execution",
            type: "COMMAND",
            kind: "command",
            toolName: "run_command",
            serverName: "local",
            status: "DONE",
            toolArgs: JSON.stringify({ cmd: "git status" }),
          },
        ],
      );
      setStore(sqlite);

      const filtered = await queryTranscript({
        sessionId: "qt-edge-1",
        detailLevel: { dialogue: "summary", executions: "summary", thinking: "full" },
        include: ["dialogue", "thinking", "executions", "system_events"],
        toolFilter: { server: "github", kind: "mcp" },
        output: tmpDir,
      });

      expect(filtered.text).toContain("Transcript successfully exported to:");
      const files = fs.readdirSync(tmpDir);
      expect(files.length).toBe(1);
      const written = fs.readFileSync(path.join(tmpDir, files[0]), "utf8");
      expect(written).toContain("Need to inspect issues first");
    } finally {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports legacy Float32Array vector searchHistory overload and falls back to keyword-only on embedding errors", async () => {
    const sqlite = new SqliteHistoryStore(":memory:");
    try {
      const vec = new Float32Array(EMBEDDING_DIMENSION).fill(0.1);
      sqlite.saveSession(
        makeSession("search-edge-1"),
        [
          makeTurn(1, {
            userPrompt: "alpha unique keyword query",
            turnText: "alpha unique keyword query",
            turnVector: vec,
          }),
        ],
        [],
      );
      setStore(sqlite);

      const legacyRes = await searchHistory(vec, 5);
      expect(Array.isArray(legacyRes)).toBe(true);
      expect(legacyRes.length).toBe(1);
      expect(legacyRes[0]).toMatchObject({ sessionId: "search-edge-1", stepIndex: 1 });

      setEmbeddingClient({
        embed: async () => {
          throw new Error("Simulated ONNX failure");
        },
      });
      const fallbackRes = await searchHistory({
        query: "alpha unique keyword",
        mode: "hybrid",
        limit: 5,
      });
      expect(fallbackRes.length).toBeGreaterThan(0);
    } finally {
      sqlite.close();
    }
  });

  it("exports linechart_output via get_session_benchmarks over InMemoryTransport", async () => {
    const sqlite = new SqliteHistoryStore(":memory:");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-chart-out-"));
    const chartPath = path.join(tmpDir, "context-chart.html");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "edge-test-client", version: "1.0.0" });

    try {
      sqlite.saveSession(
        makeSession("bench-edge-1", { totalTurns: 1, totalSteps: 1 }),
        [makeTurn(1)],
        [
          {
            stepIndex: 0,
            turnIndex: 1,
            category: "agent",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "done",
          },
        ],
      );
      setStore(sqlite);

      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const res = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: ["bench-edge-1"],
          linechart_output: chartPath,
        },
      });

      expect(res.isError).not.toBe(true);
      expect(fs.existsSync(chartPath)).toBe(true);
    } finally {
      await client.close();
      await server.close();
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
