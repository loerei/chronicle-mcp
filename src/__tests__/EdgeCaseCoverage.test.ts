import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SessionData, type StepData, ToolDomainError, type TurnData } from "../adapters/types.js";
import { loadConfig } from "../config.js";
import { SqliteHistoryStore, setStore } from "../db.js";
import { EMBEDDING_DIMENSION, type EmbeddingClient, getEmbeddingClient, setEmbeddingClient } from "../embeddings.js";
import { createChronicleServer } from "../index.js";
import { queryTranscript, searchHistory } from "../search.js";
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
            category: undefined,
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
        detailLevel: { dialogue: "off", executions: "off", thinking: true, system: true },
        toolFilter: { server: "github", kind: "mcp" },
        output: tmpDir,
      });

      expect(filtered.text).toContain("Exported to [");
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

      const prevClient = getEmbeddingClient();
      const stderrLines: string[] = [];
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrLines.push(String(chunk));
        return true;
      });
      try {
        const homeModelPath = path.join(os.homedir(), "models", "onnx.bin");
        setEmbeddingClient({
          embed: async () => {
            throw new Error(`Simulated ONNX failure at ${homeModelPath}`);
          },
        });
        const fallbackRes = await searchHistory({
          query: "alpha unique keyword",
          mode: "hybrid",
          limit: 5,
        });
        expect(fallbackRes.results.length).toBeGreaterThan(0);
        expect(fallbackRes.requestedMode).toBe("hybrid");
        expect(fallbackRes.effectiveMode).toBe("keyword");
        expect(fallbackRes.warnings.some((w) => w.code === "EMBEDDING_FALLBACK_TO_KEYWORD")).toBe(true);

        const warnRecord = stderrLines
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .find((r) => r.event === "search.embedding_fallback");
        expect(warnRecord).toBeDefined();
        expect(warnRecord?.code).toBe("EMBEDDING_FALLBACK_TO_KEYWORD");
        expect(warnRecord?.cause).toBeDefined();
        expect(JSON.stringify(warnRecord)).not.toContain(os.homedir());
        expect(JSON.stringify(warnRecord)).toContain("onnx.bin");

        await expect(
          searchHistory({
            query: "alpha unique keyword",
            mode: "semantic",
            limit: 5,
          }),
        ).rejects.toMatchObject({
          name: ToolDomainError.name,
          code: "EMBEDDING_UNAVAILABLE",
          cause: expect.any(Error),
        });
      } finally {
        setEmbeddingClient(prevClient);
        stderrSpy.mockRestore();
      }
    } finally {
      sqlite.close();
    }
  });

  it("exports chartOutput via get_session_benchmarks over InMemoryTransport and rejects legacy linechart_output", async () => {
    const sqlite = new SqliteHistoryStore(":memory:");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-chart-out-"));
    const chartPath = path.join(tmpDir, "context-chart.html");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createChronicleServer(loadConfig([], {}), {
      store: sqlite,
      adapters: [],
      embeddingClient: new MockEmbeddingClient(),
      closeStore: () => {},
    });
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

      await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

      const res = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: ["bench-edge-1"],
          chartOutput: chartPath,
        },
      });

      expect(res.isError).not.toBe(true);
      expect(fs.existsSync(chartPath)).toBe(true);

      const legacyRes = await client.callTool({
        name: "get_session_benchmarks",
        arguments: {
          sessionIds: ["bench-edge-1"],
          linechart_output: chartPath,
        },
      });
      expect(legacyRes.isError).toBe(true);
    } finally {
      await client.close();
      await mcpServer.close();
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
