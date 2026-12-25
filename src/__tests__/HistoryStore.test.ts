import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { PerToolStat, SessionData, StepData, TurnData } from "../adapters/types.js";
import { loadConfig } from "../config.js";
import { type HistoryStore, initDatabaseSchema, SqliteHistoryStore, setStore } from "../db.js";
import { EMBEDDING_DIMENSION } from "../embeddings.js";
import { createChronicleServer } from "../index.js";
import { logger } from "../logger.js";
import {
  buildNormalizedPathLikeClause,
  buildStepFilterClauses,
  type NormalizedPathColumn,
  parseTimeRange,
  resolveTimeRange,
} from "../storage/filters.js";
import {
  buildThrashStatsSql,
  SESSION_ANCESTORS_CTE_SQL,
  SESSION_CHILDREN_CTE_SQL,
} from "../storage/SqliteHistoryStore.js";

function createDenseVector(fillValue: number): Float32Array {
  const vec = new Float32Array(EMBEDDING_DIMENSION);
  vec.fill(fillValue);
  // Normalize vector to have unit length for predictable cosine math
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
      vec[i] /= norm;
    }
  }
  return vec;
}

function runTestSuite(name: string, storeFactory: () => HistoryStore) {
  describe(`2-Layer HistoryStore - ${name}`, () => {
    it("should save and retrieve a session with 2-layer turns and execution steps", () => {
      const store = storeFactory();

      const session: SessionData = {
        id: "session-1",
        adapter: "antigravity",
        title: "Test Session 1",
        role: "Codebase Architect",
        projectPath: "d:/projects/test-project",
        createdAt: 1700000000000,
        lastActiveAt: 1700000005000,
        firstPrompt: "Implement feature X",
        artifacts: ["brain/test/plan.md"],
        filesTouched: ["src/index.ts", "src/db.ts"],
        metadata: { agentModel: "gemini-pro" },
      };

      const vec1 = createDenseVector(1.0);
      const vec2 = createDenseVector(0.5);

      const turns: TurnData[] = [
        {
          turnIndex: 1,
          userPrompt: "Implement feature X",
          assistantResponse: "I will implement feature X now.",
          turnSummary: "Feature X initiation",
          turnText: "Implement feature X I will implement feature X now.",
          turnVector: vec1,
          inputTokens: 100,
          outputTokens: 50,
          thinkingTokens: 20,
          toolCount: 1,
          errorCount: 0,
          durationMs: 1500,
          isUndone: false,
          createdAt: 1700000001000,
        },
        {
          turnIndex: 2,
          userPrompt: "Run test suite",
          assistantResponse: "Tests failed with syntax error.",
          turnSummary: "Test run with error",
          turnText: "Run test suite Tests failed with syntax error.",
          turnVector: vec2,
          inputTokens: 150,
          outputTokens: 80,
          thinkingTokens: 30,
          toolCount: 1,
          errorCount: 1,
          durationMs: 2000,
          isUndone: false,
          createdAt: 1700000004000,
        },
      ];

      const steps: StepData[] = [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "user",
          status: "DONE",
          content: "Implement feature X",
          createdAt: 1700000001000,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          kind: "mcp",
          status: "DONE",
          toolName: "write_file",
          serverName: "patchitright",
          filePath: "src/index.ts",
          toolArgs: JSON.stringify({ target_file: "src/index.ts" }),
          toolResult: JSON.stringify({ success: true }),
          toolDurationMs: 350,
          createdAt: 1700000002000,
        },
        {
          stepIndex: 3,
          turnIndex: 2,
          stepOrder: 1,
          category: "execution",
          kind: "command",
          status: "ERROR",
          toolName: "run_command",
          exitCode: 1,
          errorMessage: "Process exited with code 1",
          toolDurationMs: 1200,
          createdAt: 1700000004000,
        },
      ];

      store.saveSession(session, turns, steps);

      // Verify getSession
      const fetched = store.getSession("session-1");
      assert.ok(fetched);
      assert.strictEqual(fetched?.id, "session-1");
      assert.strictEqual(fetched?.title, "Test Session 1");
      assert.strictEqual(fetched?.role, "Codebase Architect");
      assert.strictEqual(fetched?.firstPrompt, "Implement feature X");
      assert.deepStrictEqual(fetched?.artifacts, ["brain/test/plan.md"]);
      assert.deepStrictEqual(fetched?.filesTouched, ["src/index.ts", "src/db.ts"]);
      assert.strictEqual(fetched?.metadata?.agentModel, "gemini-pro");

      // Verify turns
      const fetchedTurns = store.getTurns("session-1");
      assert.strictEqual(fetchedTurns.length, 2);
      assert.strictEqual(fetchedTurns[0].turnIndex, 1);
      assert.strictEqual(fetchedTurns[0].userPrompt, "Implement feature X");
      assert.strictEqual(fetchedTurns[0].inputTokens, 100);
      assert.strictEqual(fetchedTurns[0].toolCount, 1);
      assert.strictEqual(fetchedTurns[1].turnIndex, 2);
      assert.strictEqual(fetchedTurns[1].errorCount, 1);

      // Verify steps
      const fetchedSteps = store.getSteps("session-1");
      assert.strictEqual(fetchedSteps.length, 3);
      const step1 = fetchedSteps[1];
      assert.strictEqual(step1.category, "execution");
      assert.strictEqual(step1.toolName, "write_file");
      assert.strictEqual(step1.serverName, "patchitright");
      assert.strictEqual(step1.filePath, "src/index.ts");
      const step2 = fetchedSteps[2];
      assert.strictEqual(step2.category, "execution");
      assert.strictEqual(step2.kind, "command");
      assert.strictEqual(step2.status, "ERROR");
      assert.strictEqual(step2.exitCode, 1);

      store.close();
    });

    it("should resolve negative turn indices, lastTurns, and filter active timeline", () => {
      const store = storeFactory();

      const session: SessionData = {
        id: "session-offsets",
        adapter: "antigravity",
        title: "Offset Test",
        createdAt: 1000,
        firstPrompt: "init",
      };

      const turns: TurnData[] = [
        {
          turnIndex: 1,
          userPrompt: "Prompt 1",
          assistantResponse: "Resp 1",
          turnText: "T1",
          isUndone: false,
          createdAt: 1000,
        },
        {
          turnIndex: 2,
          userPrompt: "Prompt 2 (undone)",
          assistantResponse: "Resp 2",
          turnText: "T2",
          isUndone: true,
          createdAt: 2000,
        },
        {
          turnIndex: 2,
          userPrompt: "Prompt 2 (active)",
          assistantResponse: "Resp 2",
          turnText: "T2",
          isUndone: false,
          createdAt: 3000,
        },
        {
          turnIndex: 3,
          userPrompt: "Prompt 3",
          assistantResponse: "Resp 3",
          turnText: "T3",
          isUndone: false,
          createdAt: 4000,
        },
        {
          turnIndex: 4,
          userPrompt: "Prompt 4",
          assistantResponse: "Resp 4",
          turnText: "T4",
          isUndone: false,
          createdAt: 5000,
        },
      ];

      store.saveSession(session, turns);

      // 1. Negative index: turnIndex = -1 should resolve to latest active turn (4)
      const lastTurn = store.getTurns("session-offsets", { turnIndex: -1 });
      assert.strictEqual(lastTurn.length, 1);
      assert.strictEqual(lastTurn[0].turnIndex, 4);
      assert.strictEqual(lastTurn[0].userPrompt, "Prompt 4");

      // 2. Negative index: turnIndex = -2 should resolve to turn 3
      const secondLastTurn = store.getTurns("session-offsets", { turnIndex: -2 });
      assert.strictEqual(secondLastTurn.length, 1);
      assert.strictEqual(secondLastTurn[0].turnIndex, 3);

      // 3. lastTurns: 2 should return turns 3 and 4 in chronological order
      const last2 = store.getTurns("session-offsets", { lastTurns: 2 });
      assert.strictEqual(last2.length, 2);
      assert.strictEqual(last2[0].turnIndex, 3);
      assert.strictEqual(last2[1].turnIndex, 4);

      // 4. Undone filtering: default should exclude undone turns
      const allActive = store.getTurns("session-offsets");
      assert.strictEqual(allActive.length, 4); // 1, 2(active), 3, 4

      // 5. includeUndone: true should include the undone turn
      const withUndone = store.getTurns("session-offsets", { includeUndone: true });
      assert.ok(withUndone.some((t) => t.isUndone));

      store.close();
    });

    it("should perform zero-copy Float32Array BLOB vector search with cosine ranking", () => {
      const store = storeFactory();

      const vecTarget = createDenseVector(1.0);
      const vecSimilar = createDenseVector(0.9);
      const vecOpposite = createDenseVector(-1.0);

      const session1: SessionData = {
        id: "sess-v1",
        adapter: "antigravity",
        title: "Vector Session 1",
        projectPath: "d:/projects/app-a",
        createdAt: 1000,
        firstPrompt: "Target topic",
      };

      const session2: SessionData = {
        id: "sess-v2",
        adapter: "antigravity",
        title: "Vector Session 2",
        projectPath: "d:/projects/app-b",
        createdAt: 2000,
        firstPrompt: "Opposite topic",
      };

      const turns1: TurnData[] = [
        {
          turnIndex: 1,
          userPrompt: "Find database configuration",
          assistantResponse: "Here is the SQLite config.",
          turnText: "Find database configuration SQLite config",
          turnVector: vecSimilar,
          createdAt: 1000,
        },
      ];

      const turns2: TurnData[] = [
        {
          turnIndex: 1,
          userPrompt: "Completely unrelated graphics topic",
          assistantResponse: "Render shaders on GPU.",
          turnText: "Completely unrelated graphics topic shaders GPU",
          turnVector: vecOpposite,
          createdAt: 2000,
        },
      ];

      store.saveSession(session1, turns1);
      store.saveSession(session2, turns2);

      // Query vector with vecTarget
      const results = store.searchTurnsVector(vecTarget, 5);
      assert.strictEqual(results.length, 2);
      assert.strictEqual(results[0].sessionId, "sess-v1");
      assert.strictEqual(results[0].turnIndex, 1);
      assert.ok(results[0].similarity > 0.95);

      assert.strictEqual(results[1].sessionId, "sess-v2");
      assert.ok(results[1].similarity < -0.9);

      // Search with projectPath constraint
      const scopedResults = store.searchTurnsVector(vecTarget, 5, {
        projectPath: "app-a",
      });
      assert.strictEqual(scopedResults.length, 1);
      assert.strictEqual(scopedResults[0].sessionId, "sess-v1");

      store.close();
    });

    it("should filter sessions by role, projectPath, hasErrors, and timeRange", () => {
      const store = storeFactory();

      const sessionA: SessionData = {
        id: "sess-a",
        adapter: "antigravity",
        title: "Architect Session",
        role: "Codebase Architect",
        projectPath: "d:/projects/project-alpha",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "Architect prompt",
      };

      const sessionB: SessionData = {
        id: "sess-b",
        adapter: "antigravity",
        title: "Debugger Session",
        role: "Database Debugger",
        projectPath: "d:/projects/project-beta",
        createdAt: 3000,
        lastActiveAt: 4000,
        firstPrompt: "Debugger prompt",
      };

      const turnsA: TurnData[] = [
        { turnIndex: 1, userPrompt: "A1", assistantResponse: "R1", turnText: "T1", errorCount: 0, createdAt: 1000 },
      ];

      const turnsB: TurnData[] = [
        { turnIndex: 1, userPrompt: "B1", assistantResponse: "R2", turnText: "T2", errorCount: 2, createdAt: 3000 },
      ];

      store.saveSession(sessionA, turnsA);
      store.saveSession(sessionB, turnsB);

      // Filter by role
      const resRole = store.listSessions({ role: "Database Debugger" });
      assert.strictEqual(resRole.length, 1);
      assert.strictEqual(resRole[0].id, "sess-b");

      // Filter by projectPath
      const resProj = store.listSessions({ projectPath: "alpha" });
      assert.strictEqual(resProj.length, 1);
      assert.strictEqual(resProj[0].id, "sess-a");

      // Filter by hasErrors
      const resErrors = store.listSessions({ hasErrors: true });
      assert.strictEqual(resErrors.length, 1);
      assert.strictEqual(resErrors[0].id, "sess-b");

      // Filter by timeRange "2500:5000"
      const resTime = store.listSessions({ timeRange: "2500:5000" });
      assert.strictEqual(resTime.length, 1);
      assert.strictEqual(resTime[0].id, "sess-b");

      store.close();
    });

    it("should resolve recursive subagent relationships and ancestor/descendant hierarchies", () => {
      const store = storeFactory();

      const root: SessionData = {
        id: "root-sess",
        adapter: "antigravity",
        title: "Root Orchestrator",
        role: "Lead Orchestrator",
        createdAt: 1000,
        firstPrompt: "Coordinate tickets 1 to 6",
      };

      const child1: SessionData = {
        id: "child-1",
        adapter: "antigravity",
        title: "Ticket 1 Worker",
        role: "Domain Engineer",
        parentId: "root-sess",
        rootId: "root-sess",
        depth: 1,
        createdAt: 2000,
        firstPrompt: "Implement types and binary vectors",
      };

      const child2: SessionData = {
        id: "child-2",
        adapter: "antigravity",
        title: "Ticket 2 Worker",
        role: "Database Engineer",
        parentId: "root-sess",
        rootId: "root-sess",
        depth: 1,
        createdAt: 2500,
        firstPrompt: "Implement SQLite 2-layer DDL",
        lifecycle: {
          status: "interrupted_mid_turn",
          hasTurnCompletion: false,
          lastStepIndex: 12,
          lastToolExecuted: "run_command",
        },
      };

      const grandchild: SessionData = {
        id: "grandchild-1",
        adapter: "antigravity",
        title: "FTS5 Subagent",
        role: "FTS Specialist",
        parentId: "child-2",
        rootId: "root-sess",
        depth: 2,
        createdAt: 3000,
        firstPrompt: "Setup FTS5 triggers and ranking",
      };

      store.saveSession(root);
      store.saveSession(child1);
      store.saveSession(child2);
      store.saveSession(grandchild);

      // Query relationship for child2
      const relChild2 = store.getSessionRelationship("child-2");
      assert.ok(relChild2);
      assert.strictEqual(relChild2?.sessionId, "child-2");
      assert.strictEqual(relChild2?.parent?.id, "root-sess");
      assert.strictEqual(relChild2?.siblings.length, 1);
      assert.strictEqual(relChild2?.siblings[0].id, "child-1");
      assert.strictEqual(relChild2?.children.length, 1);
      assert.strictEqual(relChild2?.children[0].id, "grandchild-1");
      // Verify mandate is omitted by default and current.children is not duplicated
      assert.strictEqual(relChild2?.current.mandate, undefined);
      assert.strictEqual(relChild2?.children[0].mandate, undefined);
      assert.strictEqual(relChild2?.current.children, undefined);
      assert.deepStrictEqual(relChild2?.current.lifecycle, {
        status: "interrupted_mid_turn",
        hasTurnCompletion: false,
        lastStepIndex: 12,
        lastToolExecuted: "run_command",
      });

      // Verify includeMandate: true restores mandate
      const relChild2WithMandate = store.getSessionRelationship("child-2", {
        maxDepth: 3,
        includeAncestors: true,
        includeMandate: true,
      });
      assert.strictEqual(relChild2WithMandate?.current.mandate, "Implement SQLite 2-layer DDL");
      assert.strictEqual(relChild2WithMandate?.children[0].mandate, "Setup FTS5 triggers and ranking");
      assert.strictEqual(relChild2WithMandate?.parent?.mandate, "Coordinate tickets 1 to 6");
      assert.strictEqual(relChild2WithMandate?.current.children, undefined);

      // Query relationship for grandchild
      const relGrand = store.getSessionRelationship("grandchild-1");
      assert.ok(relGrand);
      assert.strictEqual(relGrand?.parent?.id, "child-2");
      assert.strictEqual(relGrand?.ancestors.length, 2);
      assert.strictEqual(relGrand?.ancestors[0].id, "root-sess");
      assert.strictEqual(relGrand?.ancestors[1].id, "child-2");

      // Verify includeAncestors: false does NOT leak turns/steps and preserves rootSessionId
      const relWithoutAncestors = store.getSessionRelationship("grandchild-1", {
        maxDepth: 3,
        includeAncestors: false,
        includeMandate: false,
      });
      assert.ok(relWithoutAncestors);
      assert.strictEqual(relWithoutAncestors?.ancestors.length, 0);
      assert.strictEqual(relWithoutAncestors?.rootSessionId, "root-sess");
      assert.strictEqual(relWithoutAncestors?.parent?.id, "child-2");
      assert.strictEqual((relWithoutAncestors?.parent as any)?.turns, undefined);
      assert.strictEqual((relWithoutAncestors?.parent as any)?.steps, undefined);
      assert.strictEqual((relWithoutAncestors?.parent as any)?.filesTouched, undefined);
      assert.strictEqual((relWithoutAncestors?.parent as any)?.turnVector, undefined);

      store.close();
    });

    it("should perform full-text BM25 search across user_prompt, assistant_response, and turn_text", () => {
      const store = storeFactory();

      const session: SessionData = {
        id: "sess-fts-1",
        adapter: "antigravity",
        title: "FTS Test Session",
        projectPath: "d:/projects/fts-app",
        createdAt: 1000,
        firstPrompt: "init",
      };

      const turns: TurnData[] = [
        {
          turnIndex: 1,
          userPrompt: "How to configure PostgreSQL connection pooling with pgbouncer?",
          assistantResponse: "Use transaction pooling mode with max_client_conn set appropriately.",
          turnText: "PostgreSQL connection pooling pgbouncer transaction pooling",
          createdAt: 1000,
        },
        {
          turnIndex: 2,
          userPrompt: "Now explain Redis cluster failover mechanics.",
          assistantResponse: "Redis Sentinel monitors nodes and promotes replicas via quorum voting.",
          turnText: "Redis cluster failover Sentinel quorum voting",
          createdAt: 2000,
        },
      ];

      store.saveSession(session, turns);

      // Search by keyword in user prompt: "pgbouncer"
      const resPgbouncer = store.searchTurnsFTS("pgbouncer", 5);
      assert.strictEqual(resPgbouncer.length, 1);
      assert.strictEqual(resPgbouncer[0].sessionId, "sess-fts-1");
      assert.strictEqual(resPgbouncer[0].turnIndex, 1);

      // Search by keyword in assistant response: "Sentinel"
      const resSentinel = store.searchTurnsFTS("Sentinel", 5);
      assert.strictEqual(resSentinel.length, 1);
      assert.strictEqual(resSentinel[0].sessionId, "sess-fts-1");
      assert.strictEqual(resSentinel[0].turnIndex, 2);

      // Search with projectPath constraint
      const resScoped = store.searchTurnsFTS("PostgreSQL", 5, { projectPath: "fts-app" });
      assert.strictEqual(resScoped.length, 1);

      const resMismatched = store.searchTurnsFTS("PostgreSQL", 5, { projectPath: "other-dir" });
      assert.strictEqual(resMismatched.length, 0);

      store.close();
    });

    it("should retrieve artifacts with and without recursive subtree aggregation", () => {
      const store = storeFactory();

      const root: SessionData = {
        id: "sess-root-art",
        adapter: "antigravity",
        title: "Root",
        createdAt: 1000,
        firstPrompt: "root prompt",
        artifacts: ["brain/root/prd.md"],
      };

      const child: SessionData = {
        id: "sess-child-art",
        adapter: "antigravity",
        title: "Child",
        parentId: "sess-root-art",
        createdAt: 2000,
        firstPrompt: "child prompt",
        artifacts: ["brain/child/plan.md", "brain/shared/notes.md"],
      };

      const grandchild: SessionData = {
        id: "sess-gc-art",
        adapter: "antigravity",
        title: "Grandchild",
        parentId: "sess-child-art",
        createdAt: 3000,
        firstPrompt: "grandchild prompt",
        artifacts: ["brain/grandchild/report.md", "brain/shared/notes.md"], // Contains duplicate
      };

      store.saveSession(root);
      store.saveSession(child);
      store.saveSession(grandchild);

      // 1. Direct artifacts only
      const rootDirect = store.getArtifactDescriptors("sess-root-art", false).map((d) => d.filename);
      assert.deepStrictEqual(rootDirect, ["brain/root/prd.md"]);

      // 2. Subtree artifacts (recursive, deduplicated)
      const rootSubtree = Array.from(
        new Set(store.getArtifactDescriptors("sess-root-art", true).map((d) => d.filename)),
      );
      assert.strictEqual(rootSubtree.length, 4);
      assert.ok(rootSubtree.includes("brain/root/prd.md"));
      assert.ok(rootSubtree.includes("brain/child/plan.md"));
      assert.ok(rootSubtree.includes("brain/grandchild/report.md"));
      assert.ok(rootSubtree.includes("brain/shared/notes.md"));

      // 3. Artifact descriptors with session attribution and substring filtering
      const descriptors = store.getArtifactDescriptors("sess-root-art", true, "plan");
      assert.strictEqual(descriptors.length, 1);
      assert.strictEqual(descriptors[0].sessionId, "sess-child-art");
      assert.strictEqual(descriptors[0].filename, "brain/child/plan.md");

      store.close();
    });

    it("should compute per-tool execution statistics and detect thrash loops", () => {
      const store = storeFactory();

      const session: SessionData = {
        id: "sess-tool-stats",
        adapter: "antigravity",
        title: "Stats Session",
        projectPath: "d:/projects/stats",
        createdAt: 1700000000000,
        lastActiveAt: 1700000010000,
        firstPrompt: "fix bug",
      };

      const turns: TurnData[] = [
        {
          turnIndex: 1,
          userPrompt: "fix bug",
          assistantResponse: "fixing bug",
          turnText: "fix bug",
          toolCount: 4,
          errorCount: 3,
        },
      ];

      const steps: StepData[] = [
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "execution",
          toolName: "patch_file",
          serverName: "patchitright",
          filePath: "src/broken.ts",
          status: "ERROR",
          errorMessage: "Patch target mismatch at line 42",
          toolDurationMs: 120,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          category: "execution",
          toolName: "patch_file",
          serverName: "patchitright",
          filePath: "src/broken.ts",
          status: "ERROR",
          errorMessage: "Patch target mismatch at line 42",
          toolDurationMs: 150,
        },
        {
          stepIndex: 3,
          turnIndex: 1,
          category: "execution",
          toolName: "patch_file",
          serverName: "patchitright",
          filePath: "src/broken.ts",
          status: "ERROR",
          errorMessage: "Patch target mismatch at line 42",
          toolDurationMs: 140,
        },
        {
          stepIndex: 4,
          turnIndex: 1,
          category: "execution",
          toolName: "view_file",
          status: "DONE",
          filePath: "src/broken.ts",
          toolDurationMs: 50,
        },
      ];

      store.saveSession(session, turns, steps);

      const report = store.getToolUsageStats({ projectPath: "d:/projects/stats" });
      assert.strictEqual(report.summary.totalCalls, 4);
      assert.strictEqual(report.summary.totalErrors, 3);

      const patchStat = report.tools.find(
        (s: PerToolStat) => s.toolName === "patch_file" && s.serverName === "patchitright",
      );
      assert.ok(patchStat);
      assert.strictEqual(patchStat.totalCalls, 3);
      assert.strictEqual(patchStat.errorCount, 3);
      assert.strictEqual(patchStat.failureRate, 100);

      // Thrashing detected (>=3 consecutive failures on same tool)
      assert.strictEqual(report.thrashingTools.length, 1);
      assert.strictEqual(report.thrashingTools[0].toolName, "patch_file");
      assert.strictEqual(report.thrashingTools[0].consecutiveFailures, 3);

      store.close();
    });

    it("should save and retrieve session log stats (logMtime and logSize) via getSessionLogStats", () => {
      const store = storeFactory();

      const sessionWithStats: SessionData = {
        id: "sess-stat-1",
        adapter: "antigravity",
        title: "Stat Session 1",
        createdAt: 1700000000000,
        firstPrompt: "init",
        logMtime: 1700000005000,
        logSize: 1024,
      };

      const sessionWithoutStats: SessionData = {
        id: "sess-stat-2",
        adapter: "cursor",
        title: "Stat Session 2",
        createdAt: 1700000000000,
        firstPrompt: "init",
      };

      store.saveSession(sessionWithStats);
      store.saveSession(sessionWithoutStats);

      const statsMap = store.getSessionLogStats();
      assert.strictEqual(statsMap.size, 1);
      assert.ok(statsMap.has("sess-stat-1"));
      assert.strictEqual(statsMap.get("sess-stat-1")?.logMtime, 1700000005000);
      assert.strictEqual(statsMap.get("sess-stat-1")?.logSize, 1024);
      assert.strictEqual(statsMap.has("sess-stat-2"), false);

      const fetched = store.getSession("sess-stat-1");
      assert.strictEqual(fetched?.logMtime, 1700000005000);
      assert.strictEqual(fetched?.logSize, 1024);

      const list = store.listSessions();
      const listed = list.find((s) => s.id === "sess-stat-1");
      assert.strictEqual(listed?.logMtime, 1700000005000);
      assert.strictEqual(listed?.logSize, 1024);

      store.close();
    });

    it("should cascade root_id and depth to multi-level descendant chains (A -> B -> C -> D)", () => {
      const store = storeFactory();

      // Root A
      const sessionA: SessionData = {
        id: "chain-A",
        adapter: "antigravity",
        title: "Root Chain A",
        createdAt: 1700000000000,
        firstPrompt: "Root prompt",
        depth: 0,
        rootId: "chain-A",
      };
      store.saveSession(sessionA);

      // Child B
      const sessionB: SessionData = {
        id: "chain-B",
        adapter: "antigravity",
        title: "Child B",
        parentId: "chain-A",
        createdAt: 1700000001000,
        firstPrompt: "Child B prompt",
      };
      store.saveSession(sessionB);

      // Grandchild C
      const sessionC: SessionData = {
        id: "chain-C",
        adapter: "antigravity",
        title: "Grandchild C",
        parentId: "chain-B",
        createdAt: 1700000002000,
        firstPrompt: "Grandchild C prompt",
      };
      store.saveSession(sessionC);

      // Great-grandchild D
      const sessionD: SessionData = {
        id: "chain-D",
        adapter: "antigravity",
        title: "Great-grandchild D",
        parentId: "chain-C",
        createdAt: 1700000003000,
        firstPrompt: "Great-grandchild D prompt",
      };
      store.saveSession(sessionD);

      const b = store.getSession("chain-B");
      const c = store.getSession("chain-C");
      const d = store.getSession("chain-D");

      assert.strictEqual(b?.rootId, "chain-A");
      assert.strictEqual(b?.depth, 1);
      assert.strictEqual(c?.rootId, "chain-A");
      assert.strictEqual(c?.depth, 2);
      assert.strictEqual(d?.rootId, "chain-A");
      assert.strictEqual(d?.depth, 3);

      store.close();
    });

    it("should protect non-null metadata, non-empty collections, firstPrompt, and titles against empty/generic degradation on incremental upsert", () => {
      const store = storeFactory();

      const initialSession: SessionData = {
        id: "sess-protect",
        adapter: "antigravity",
        title: "Meaningful Feature Implementation",
        role: "Lead Architect",
        projectPath: "d:/projects/test",
        createdAt: 1700000000000,
        firstPrompt: "Detailed original user prompt",
        artifacts: ["implementation_plan.md"],
        filesTouched: ["src/index.ts"],
        metadata: { model: "gemini-ultra", flag: true },
      };
      store.saveSession(initialSession);

      // Incremental upsert with empty/generic fallbacks
      const degradedSession: SessionData = {
        id: "sess-protect",
        adapter: "antigravity",
        title: "Session sess-protect", // Generic title
        role: undefined,
        createdAt: 1700000000000,
        firstPrompt: "", // Empty prompt
        artifacts: [], // Empty collections
        filesTouched: [],
        metadata: {},
      };
      store.saveSession(degradedSession);

      const fetched = store.getSession("sess-protect");
      assert.strictEqual(fetched?.title, "Meaningful Feature Implementation");
      assert.strictEqual(fetched?.role, "Lead Architect");
      assert.strictEqual(fetched?.firstPrompt, "Detailed original user prompt");
      assert.deepStrictEqual(fetched?.artifacts, ["implementation_plan.md"]);
      assert.deepStrictEqual(fetched?.filesTouched, ["src/index.ts"]);
      assert.deepStrictEqual(fetched?.metadata, { model: "gemini-ultra", flag: true });

      store.close();
    });

    it("should preserve existing parentId, rootId, and depth when parent is skipped in incremental sync", () => {
      const store = storeFactory();

      const parentSession: SessionData = {
        id: "parent-sess",
        adapter: "antigravity",
        title: "Parent Session",
        createdAt: 1700000000000,
        firstPrompt: "Parent prompt",
        depth: 0,
        rootId: "parent-sess",
      };
      store.saveSession(parentSession);

      const childSession: SessionData = {
        id: "child-sess",
        adapter: "antigravity",
        title: "Child Session",
        parentId: "parent-sess",
        createdAt: 1700000001000,
        firstPrompt: "Child prompt",
      };
      store.saveSession(childSession);

      // Simulate incremental update on child without parent metadata
      const incrementalChild: SessionData = {
        id: "child-sess",
        adapter: "antigravity",
        title: "Child Session Updated",
        createdAt: 1700000001000,
        firstPrompt: "Child prompt",
      };
      store.saveSession(incrementalChild);

      const fetched = store.getSession("child-sess");
      assert.strictEqual(fetched?.parentId, "parent-sess");
      assert.strictEqual(fetched?.rootId, "parent-sess");
      assert.strictEqual(fetched?.depth, 1);

      store.close();
    });

    it("should safely handle child stubs and backward linkage when child is referenced in subagent steps", () => {
      const store = storeFactory();

      const parentSession: SessionData = {
        id: "caller-parent",
        adapter: "antigravity",
        title: "Caller Parent",
        createdAt: 1700000000000,
        firstPrompt: "Spawning subagent",
        subagentIds: ["subagent-child-1"],
      };

      const steps: StepData[] = [
        {
          stepIndex: 1,
          turnIndex: 1,
          category: "execution",
          kind: "subagent",
          status: "DONE",
          subagentSessionId: "subagent-child-1",
        },
      ];

      store.saveSession(parentSession, undefined, steps);

      const child = store.getSession("subagent-child-1");
      assert.ok(child);
      assert.strictEqual(child?.parentId, "caller-parent");
      assert.strictEqual(child?.rootId, "caller-parent");
      assert.strictEqual(child?.depth, 1);

      store.close();
    });
  });
}

// Run test suite against SqliteHistoryStore
const tempDbDir = path.join(os.tmpdir(), "chronicle-mcp-tests-" + Date.now());
if (!fs.existsSync(tempDbDir)) {
  fs.mkdirSync(tempDbDir, { recursive: true });
}

let dbCount = 0;
runTestSuite("SqliteHistoryStore", () => {
  const dbFile = path.join(tempDbDir, `test-${++dbCount}.db`);
  return new SqliteHistoryStore(dbFile);
});

describe("SqliteHistoryStore Auto-Migration & Schema Introspection", () => {
  it("should auto-migrate legacy sessions table missing log_mtime and log_size columns", () => {
    const legacyDbFile = path.join(tempDbDir, `legacy-${++dbCount}.db`);
    const db = new DatabaseSync(legacyDbFile);

    // Create legacy table missing log_mtime and log_size
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        adapter TEXT NOT NULL,
        title TEXT NOT NULL,
        role TEXT,
        project_path TEXT,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        parent_id TEXT,
        depth INTEGER DEFAULT 0,
        total_turns INTEGER DEFAULT 0,
        total_steps INTEGER DEFAULT 0,
        total_tokens INTEGER DEFAULT 0,
        artifacts TEXT,
        files_touched TEXT,
        first_prompt TEXT,
        metadata TEXT
      );
    `);

    // Run initDatabaseSchema
    initDatabaseSchema(db);

    // Inspect columns
    const columns = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    const columnSet = new Set(columns.map((c) => c.name));

    assert.ok(columnSet.has("log_mtime"), "Should have migrated log_mtime");
    assert.ok(columnSet.has("log_size"), "Should have migrated log_size");
    assert.ok(columnSet.has("root_id"), "Should have migrated root_id");

    db.close();
  });
});

describe("SqliteHistoryStore Regression Tests & EXPLAIN QUERY PLAN", () => {
  const openStores: SqliteHistoryStore[] = [];

  function createMemoryStore(): SqliteHistoryStore {
    const store = new SqliteHistoryStore(":memory:");
    openStores.push(store);
    return store;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    setStore(null as unknown as SqliteHistoryStore);
    while (openStores.length > 0) {
      const store = openStores.pop();
      try {
        store?.close();
      } catch {}
    }
  });

  it("resolves negative turnIndex/startTurn/endTurn over active turns only when includeUndone is false", () => {
    const store = createMemoryStore();
    store.saveSession(
      {
        id: "neg-turn-sess",
        adapter: "antigravity",
        title: "Negative Turn Indexing",
        createdAt: 1000,
        lastActiveAt: 4000,
        firstPrompt: "t1",
      },
      [
        { turnIndex: 1, userPrompt: "turn 1", assistantResponse: "resp 1", isUndone: false, createdAt: 1000 },
        { turnIndex: 2, userPrompt: "turn 2", assistantResponse: "resp 2", isUndone: false, createdAt: 2000 },
        { turnIndex: 3, userPrompt: "turn 3 undone", assistantResponse: "resp 3", isUndone: true, createdAt: 3000 },
      ],
      [
        { stepIndex: 1, turnIndex: 1, stepOrder: 1, category: "agent", status: "DONE", content: "s1", createdAt: 1000 },
        { stepIndex: 2, turnIndex: 2, stepOrder: 1, category: "agent", status: "DONE", content: "s2", createdAt: 2000 },
        {
          stepIndex: 3,
          turnIndex: 3,
          stepOrder: 1,
          category: "agent",
          status: "DONE",
          content: "s3 undone",
          isUndone: true,
          createdAt: 3000,
        },
      ],
    );

    const lastActiveTurn = store.getTurns("neg-turn-sess", { turnIndex: -1 });
    expect(lastActiveTurn.map((t) => t.turnIndex)).toEqual([2]);

    const startNeg = store.getTurns("neg-turn-sess", { startTurn: -1 });
    expect(startNeg.map((t) => t.turnIndex)).toEqual([2]);

    const endNeg = store.getTurns("neg-turn-sess", { endTurn: -2 });
    expect(endNeg.map((t) => t.turnIndex)).toEqual([1]);

    const lastActiveSteps = store.getSteps("neg-turn-sess", { turnIndex: -1 });
    expect(lastActiveSteps.map((s) => s.turnIndex)).toEqual([2]);
    expect(lastActiveSteps[0]?.category !== "execution" ? lastActiveSteps[0]?.content : undefined).toBe("s2");

    const lastIncludingUndone = store.getTurns("neg-turn-sess", { turnIndex: -1, includeUndone: true });
    expect(lastIncludingUndone.map((t) => t.turnIndex)).toEqual([3]);

    const stepsIncludingUndone = store.getSteps("neg-turn-sess", { turnIndex: -1, includeUndone: true });
    expect(stepsIncludingUndone.map((s) => s.turnIndex)).toEqual([3]);
  });

  it("preserves order, startTurn, endTurn, and limit when lastTurns is set", () => {
    const store = createMemoryStore();
    store.saveSession(
      {
        id: "last-turns-sess",
        adapter: "antigravity",
        title: "Last Turns Ordering",
        createdAt: 1000,
        lastActiveAt: 5000,
        firstPrompt: "p1",
      },
      [1, 2, 3, 4, 5].map((idx) => ({
        turnIndex: idx,
        userPrompt: `prompt ${idx}`,
        assistantResponse: `reply ${idx}`,
        isUndone: false,
        createdAt: idx * 1000,
      })),
    );

    const revLast2 = store.getTurns("last-turns-sess", { lastTurns: 2, order: "reverse_chronological" });
    expect(revLast2.map((t) => t.turnIndex)).toEqual([5, 4]);

    const chronLast2 = store.getTurns("last-turns-sess", { lastTurns: 2, order: "chronological" });
    expect(chronLast2.map((t) => t.turnIndex)).toEqual([4, 5]);

    const boundedRevLimited = store.getTurns("last-turns-sess", {
      startTurn: 1,
      endTurn: 4,
      lastTurns: 2,
      order: "reverse_chronological",
      limit: 1,
    });
    expect(boundedRevLimited.map((t) => t.turnIndex)).toEqual([4]);

    const boundedChron = store.getTurns("last-turns-sess", {
      startTurn: 2,
      endTurn: 4,
      lastTurns: 2,
    });
    expect(boundedChron.map((t) => t.turnIndex)).toEqual([3, 4]);
  });

  it("resolves mixed-case, whitespace, prefix, wildcard, and \\uffff boundaries via resolveSessionId across all callers", () => {
    const store = createMemoryStore();
    store.saveSession(
      {
        id: "Session-ABC123-Mixed",
        adapter: "antigravity",
        title: "Mixed Case Session",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "mixed",
        artifacts: ["plan.md"],
      },
      [{ turnIndex: 1, userPrompt: "hello mixed", assistantResponse: "world", isUndone: false, createdAt: 1000 }],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "agent",
          status: "DONE",
          content: "step-1",
          createdAt: 1000,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "agent",
          status: "DONE",
          content: "step-2-undone",
          isUndone: true,
          createdAt: 1500,
        },
      ],
    );
    store.saveSession({
      id: "SessionX12345",
      adapter: "antigravity",
      title: "Wildcard Decoy Session",
      createdAt: 1000,
      lastActiveAt: 3000,
      firstPrompt: "decoy",
    });
    store.saveSession({
      id: "Session-Child-01",
      adapter: "antigravity",
      title: "Child of Mixed",
      parentId: "Session-ABC123-Mixed",
      createdAt: 2500,
      lastActiveAt: 2600,
      firstPrompt: "child",
      artifacts: ["child-report.md"],
    });

    expect(store.getSession("session-abc123")?.id).toBe("Session-ABC123-Mixed");
    expect(store.getSession("  session-abc123  ")?.id).toBe("Session-ABC123-Mixed");
    expect(store.getTurns("SESSION-ABC123").map((t) => t.turnIndex)).toEqual([1]);
    expect(store.getSteps("session-abc123").map((s) => s.stepIndex)).toEqual([1]);

    // Prefix lookup + duplicate turnIndices deduplication in getStepsForTurns
    const stepsMap = store.getStepsForTurns("session-abc123", [1, 1], { includeUndone: true });
    expect(stepsMap.get(1)?.map((s) => s.stepIndex)).toEqual([1, 2]);

    // Prefix lookup in getArtifactDescriptors (single & subtree) and getSubtreeSessionIds
    expect(store.getArtifactDescriptors("session-abc123")).toEqual([
      { sessionId: "Session-ABC123-Mixed", filename: "plan.md" },
    ]);
    const subtreeArtifacts = store.getArtifactDescriptors("session-abc123", true);
    expect(subtreeArtifacts).toEqual(
      expect.arrayContaining([
        { sessionId: "Session-ABC123-Mixed", filename: "plan.md" },
        { sessionId: "Session-Child-01", filename: "child-report.md" },
      ]),
    );
    expect(new Set(store.getSubtreeSessionIds("session-abc123"))).toEqual(
      new Set(["Session-ABC123-Mixed", "Session-Child-01"]),
    );

    // Negative-control LIKE wildcard escaping
    expect(store.getSession("session_123")).toBeNull();
    expect(store.getSession("%%%%%%")).toBeNull();

    // Whitespace and \uffff boundary inputs
    expect(store.getSession("   ")).toBeNull();
    expect(store.getSession("prefix\uffff")).toBeNull();
    expect(store.getStepsForTurns("   ", [1])).toEqual(new Map([[1, []]]));
  });

  it("ignores NULL tool_duration_ms when computing avgDurationMs in getToolUsageStats", () => {
    const store = createMemoryStore();
    store.saveSession(
      {
        id: "dur-sess",
        adapter: "antigravity",
        title: "Duration Stats",
        createdAt: 1000,
        lastActiveAt: 5000,
        firstPrompt: "dur",
      },
      [{ turnIndex: 1, userPrompt: "run", assistantResponse: "done", isUndone: false, createdAt: 1000 }],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_alpha",
          toolDurationMs: 100,
          createdAt: 1000,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_alpha",
          toolDurationMs: 200,
          createdAt: 2000,
        },
        {
          stepIndex: 3,
          turnIndex: 1,
          stepOrder: 3,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_alpha",
          createdAt: 3000,
        },
        {
          stepIndex: 4,
          turnIndex: 1,
          stepOrder: 4,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_null_only",
          createdAt: 4000,
        },
      ],
    );

    const report = store.getToolUsageStats();
    const alpha = report.tools.find((t) => t.toolName === "tool_alpha");
    const nullOnly = report.tools.find((t) => t.toolName === "tool_null_only");
    expect(alpha?.avgDurationMs).toBe(150);
    expect(nullOnly?.avgDurationMs).toBe(0);
    expect(nullOnly?.maxDurationMs).toBeNull();
  });

  it("clears prior turns/steps on empty array update and tracks active error_count/total_turns/total_steps invariants", () => {
    const store = createMemoryStore();
    const baseSession: SessionData = {
      id: "err-counter-sess",
      adapter: "antigravity",
      title: "Error Counter Session",
      createdAt: 1000,
      lastActiveAt: 3000,
      firstPrompt: "check counters",
    };

    // (a) 1 active turn (errorCount: 2) + 1 undone turn (errorCount: 5), 1 active step + 1 undone step
    store.saveSession(
      baseSession,
      [
        {
          turnIndex: 1,
          userPrompt: "active",
          assistantResponse: "err",
          errorCount: 2,
          isUndone: false,
          createdAt: 1000,
        },
        {
          turnIndex: 2,
          userPrompt: "undone",
          assistantResponse: "err5",
          errorCount: 5,
          isUndone: true,
          createdAt: 2000,
        },
      ],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "agent",
          status: "DONE",
          content: "active step",
          isUndone: false,
          createdAt: 1000,
        },
        {
          stepIndex: 2,
          turnIndex: 2,
          stepOrder: 1,
          category: "agent",
          status: "DONE",
          content: "undone step",
          isUndone: true,
          createdAt: 2000,
        },
      ],
    );

    const fetchedA = store.getSession("err-counter-sess");
    expect(fetchedA?.errorCount).toBe(2);
    expect(fetchedA?.totalTurns).toBe(1);
    expect(fetchedA?.totalSteps).toBe(1);
    expect(store.listSessions({ hasErrors: true }).map((s) => s.id)).toEqual(["err-counter-sess"]);
    expect(store.listSessions({ hasErrors: false })).toEqual([]);

    // (b) Metadata-only saveSession (turns === undefined, steps === undefined) preserves errorCount, totalTurns, totalSteps
    store.saveSession({
      ...baseSession,
      title: "Error Counter Session Renamed",
      lastActiveAt: 4000,
    });
    const fetchedB = store.getSession("err-counter-sess");
    expect(fetchedB?.title).toBe("Error Counter Session Renamed");
    expect(fetchedB?.errorCount).toBe(2);
    expect(fetchedB?.totalTurns).toBe(1);
    expect(fetchedB?.totalSteps).toBe(1);

    // (c) Updating with turns: [] and steps: [] clears rows and resets counters to 0
    store.saveSession(baseSession, [], []);
    const fetchedC = store.getSession("err-counter-sess");
    expect(fetchedC?.errorCount).toBe(0);
    expect(fetchedC?.totalTurns).toBe(0);
    expect(fetchedC?.totalSteps).toBe(0);
    expect(store.getTurns("err-counter-sess", { includeUndone: true })).toEqual([]);
    expect(store.getSteps("err-counter-sess", { includeUndone: true })).toEqual([]);
    expect(store.listSessions({ hasErrors: false }).map((s) => s.id)).toEqual(["err-counter-sess"]);
    expect(store.listSessions({ hasErrors: true })).toEqual([]);
  });

  it("handles 2-node parent cycles safely across cascadeDescendantsStmt, getSessionRelationship, and getSubtreeSessionIds", () => {
    const store = createMemoryStore();
    const sessionB: SessionData = {
      id: "B",
      adapter: "antigravity",
      title: "Node B",
      parentId: "A",
      depth: 1,
      createdAt: 1000,
      lastActiveAt: 2000,
      firstPrompt: "node b",
    };
    const sessionA: SessionData = {
      id: "A",
      adapter: "antigravity",
      title: "Node A",
      parentId: "B",
      depth: 1,
      createdAt: 1000,
      lastActiveAt: 2000,
      firstPrompt: "node a",
    };

    store.saveSession(sessionB);
    store.saveSession({ ...sessionA, parentId: "B", depth: 1 });

    // cascadeDescendantsStmt must not overwrite A's depth via A -> B -> A loop
    expect(store.getSession("A")?.depth).toBe(1);
    expect(store.getSession("B")?.depth).toBe(2);

    // getSessionRelationship must terminate and deduplicate nodes
    const rel = store.getSessionRelationship("A", { maxDepth: 5, includeAncestors: true });
    expect(rel).not.toBeNull();
    expect(rel?.ancestors.map((a) => a.id)).toEqual(["B"]);
    expect(rel?.children.map((c) => c.id)).toEqual(["B"]);
    expect(rel?.children[0]?.children).toBeUndefined();

    // getSubtreeSessionIds must return deduplicated ["A", "B"] order-independently
    const subtreeIds = store.getSubtreeSessionIds("A");
    expect(subtreeIds.length).toBe(2);
    expect(new Set(subtreeIds)).toEqual(new Set(["A", "B"]));
  });

  it("prevents unrelated sessions from hijacking existing parent links via updateChildLinkStmt", () => {
    const store = createMemoryStore();
    store.saveSession({
      id: "parent-1",
      adapter: "antigravity",
      title: "Original Parent",
      createdAt: 1000,
      lastActiveAt: 2000,
      firstPrompt: "p1",
    });
    store.saveSession({
      id: "child-1",
      adapter: "antigravity",
      title: "Original Child",
      parentId: "parent-1",
      rootId: "parent-1",
      depth: 1,
      createdAt: 2000,
      lastActiveAt: 2500,
      firstPrompt: "c1",
    });

    store.saveSession(
      {
        id: "hijacker",
        adapter: "antigravity",
        title: "Unrelated Hijacker",
        createdAt: 1500,
        lastActiveAt: 3000,
        firstPrompt: "hijack",
        subagentIds: ["child-1"],
      },
      undefined,
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          kind: "subagent",
          status: "DONE",
          subagentSessionId: "child-1",
          createdAt: 1600,
        },
      ],
    );

    const child = store.getSession("child-1");
    expect(child?.parentId).toBe("parent-1");
    expect(child?.rootId).toBe("parent-1");
    expect(child?.depth).toBe(1);
  });

  it("parses valid ISO-8601/numeric timeRange formats and rejects calendar rollovers, overflow, and malformed ranges", () => {
    // Unambiguous .. delimiter
    expect(parseTimeRange("2026-06-20T00:00:00Z..2026-06-22T23:59:59Z")).toEqual({
      start: Date.parse("2026-06-20T00:00:00Z"),
      end: Date.parse("2026-06-22T23:59:59Z"),
    });

    // Colon-separated ISO-8601 timestamps & explicit timezone offsets
    expect(parseTimeRange("2026-06-20T00:00:00Z:2026-06-22T23:59:59Z")).toEqual({
      start: Date.parse("2026-06-20T00:00:00Z"),
      end: Date.parse("2026-06-22T23:59:59Z"),
    });
    expect(parseTimeRange("2026-06-20T00:00:00+05:30:2026-06-22T23:59:59-04:00")).toEqual({
      start: Date.parse("2026-06-20T00:00:00+05:30"),
      end: Date.parse("2026-06-22T23:59:59-04:00"),
    });

    // Date-only end-of-day expansion
    expect(parseTimeRange("2026-06-20:2026-06-22")).toEqual({
      start: Date.parse("2026-06-20T00:00:00.000Z"),
      end: Date.parse("2026-06-22T23:59:59.999Z"),
    });
    expect(parseTimeRange("2026-06-20..2026-06-22")).toEqual({
      start: Date.parse("2026-06-20T00:00:00.000Z"),
      end: Date.parse("2026-06-22T23:59:59.999Z"),
    });

    // Open-ended ISO bounds
    expect(parseTimeRange("2026-06-20T00:00:00Z:")).toEqual({
      start: Date.parse("2026-06-20T00:00:00Z"),
      end: null,
    });
    expect(parseTimeRange(":2026-06-22T23:59:59Z")).toEqual({
      start: null,
      end: Date.parse("2026-06-22T23:59:59Z"),
    });
    expect(parseTimeRange("2026-06-20T00:00:00+05:30:")).toEqual({
      start: Date.parse("2026-06-20T00:00:00+05:30"),
      end: null,
    });

    // Numeric epoch milliseconds & 10-digit Unix seconds * 1000
    expect(parseTimeRange("2500:5000")).toEqual({ start: 2500, end: 5000 });
    expect(parseTimeRange("2500..5000")).toEqual({ start: 2500, end: 5000 });
    expect(parseTimeRange("1781298371:1781308371")).toEqual({
      start: 1781298371000,
      end: 1781308371000,
    });
    expect(parseTimeRange("1781298371..1781308371")).toEqual({
      start: 1781298371000,
      end: 1781308371000,
    });

    // Rejections: unsafe integer overflow, calendar rollovers (date-only & full ISO-8601), malformed, empty-both-sides, inverted
    expect(() => parseTimeRange("99999999999999999999:99999999999999999999")).toThrow(Error);
    expect(() => parseTimeRange("2026-02-30..2026-03-01")).toThrow(Error);
    expect(() => parseTimeRange("2026-02-30T10:00:00Z..2026-03-01T00:00:00Z")).toThrow(Error);
    expect(() => parseTimeRange("not-a-range")).toThrow(Error);
    expect(() => parseTimeRange("2026-06-20T00:00:00Z")).toThrow(Error);
    expect(() => parseTimeRange(":")).toThrow(Error);
    expect(() => parseTimeRange("..")).toThrow(Error);
    expect(() => parseTimeRange("2026-06-22..2026-06-20")).toThrow(Error);
    expect(() => parseTimeRange("5000:2500")).toThrow(Error);
  });

  it("returns direct table snippets with column-weighted BM25 ranking in searchTurnsFTS", () => {
    const store = createMemoryStore();
    const longPrompt = `chronicle_signal ${"p".repeat(600)}`;
    const longAssistant = `${"a".repeat(300)}`;
    store.saveSession(
      {
        id: "fts-rank-sess",
        adapter: "antigravity",
        title: "FTS Ranking",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "fts",
      },
      [
        {
          turnIndex: 1,
          userPrompt: "generic question",
          assistantResponse: "chronicle_signal appears only in assistant response",
          isUndone: false,
          createdAt: 1000,
        },
        {
          turnIndex: 2,
          userPrompt: longPrompt,
          assistantResponse: longAssistant,
          isUndone: false,
          createdAt: 2000,
        },
      ],
    );

    const hits = store.searchTurnsFTS("chronicle_signal", 10);
    expect(hits.length).toBe(2);
    expect(hits[0]?.turnIndex).toBe(2);
    expect(hits[0]?.userPrompt.length).toBe(longPrompt.length);
    expect(hits[0]?.assistantSnippet.length).toBe(longAssistant.length);
    expect(hits[0]?.rank).toBeLessThan(hits[1]?.rank ?? 0);

    const rankingHits = store.searchTurnsFTS("chronicle_signal", 10, { hydrateFullText: false });
    expect(rankingHits.length).toBe(2);
    expect(rankingHits[0]?.turnIndex).toBe(2);
    expect(rankingHits[0]?.userPrompt.length).toBe(500);
    expect(rankingHits[0]?.assistantSnippet.length).toBe(200);
  });

  it("normalizes invalid, fractional, and large finite LIMIT/OFFSET/lastTurns bounds across SQLite and MCP ingress", async () => {
    const store = createMemoryStore();
    store.saveSession(
      {
        id: "bounds-sess-1",
        adapter: "antigravity",
        title: "Bounds Session 1",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "bounds_token alpha",
      },
      [
        { turnIndex: 1, userPrompt: "bounds_token one", assistantResponse: "r1", isUndone: false, createdAt: 1000 },
        { turnIndex: 2, userPrompt: "bounds_token two", assistantResponse: "r2", isUndone: false, createdAt: 2000 },
      ],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "bounds_tool",
          toolDurationMs: 10,
          createdAt: 1000,
        },
        {
          stepIndex: 2,
          turnIndex: 2,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "bounds_tool",
          toolDurationMs: 20,
          createdAt: 2000,
        },
      ],
    );
    store.saveSession({
      id: "bounds-sess-2",
      adapter: "antigravity",
      title: "Bounds Session 2",
      createdAt: 1500,
      lastActiveAt: 2500,
      firstPrompt: "bounds_token beta",
    });

    // Invalid searchTurnsFTS limits short-circuit without hitting catch fallback / console.error
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const badLimit of [-5, 0, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(store.searchTurnsFTS("bounds_token", badLimit)).toEqual([]);
    }
    expect(errorSpy).not.toHaveBeenCalled();

    // Non-positive / NaN limits on getTurns & getSteps return []
    expect(store.getTurns("bounds-sess-1", { limit: -5 })).toEqual([]);
    expect(store.getTurns("bounds-sess-1", { limit: 0.5 })).toEqual([]);
    expect(store.getTurns("bounds-sess-1", { lastTurns: -1 })).toEqual([]);
    expect(store.getTurns("bounds-sess-1", { lastTurns: 0.5 })).toEqual([]);
    expect(store.getSteps("bounds-sess-1", { limit: -5 })).toEqual([]);
    expect(store.getSteps("bounds-sess-1", { limit: Number.NaN })).toEqual([]);

    // Positive fractional limits truncate cleanly to 1 (non-vacuous against 2 seeded rows)
    expect(store.searchTurnsFTS("bounds_token", 1.9)).toHaveLength(1);
    expect(store.getTurns("bounds-sess-1", { limit: 1.9 })).toHaveLength(1);
    expect(store.getTurns("bounds-sess-1", { lastTurns: 1.9 })).toHaveLength(1);
    expect(store.getSteps("bounds-sess-1", { limit: 1.9 })).toHaveLength(1);

    // Large finite limits & offsets clamp cleanly without SQLite datatype mismatch
    expect(store.searchTurnsFTS("bounds_token", 1e20)).toHaveLength(2);
    expect(store.getTurns("bounds-sess-1", { limit: 1e20 })).toHaveLength(2);
    expect(store.getSteps("bounds-sess-1", { limit: 1e20 })).toHaveLength(2);
    expect(store.listSessions({ limit: 1e20 })).toHaveLength(2);
    expect(store.listSessions({ offset: 1e20 })).toEqual([]);
    expect(store.listSessions({ offset: Number.POSITIVE_INFINITY })).toHaveLength(2);
    expect(store.getToolUsageStats({ limit: 1e20 }).tools.map((t) => t.toolName)).toEqual(["bounds_tool"]);

    // MCP list_sessions ingress offset handling via v3 strict schema
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpServer = createChronicleServer(loadConfig([], {}), {
      store,
      adapters: [],
      closeStore: () => {},
    });
    const client = new Client({ name: "hs-bounds-client", version: "1.0.0" });
    await Promise.all([mcpServer.connect(sTrans), client.connect(cTrans)]);
    try {
      const resMaxSafe = await client.callTool({
        name: "list_sessions",
        arguments: { offset: Number.MAX_SAFE_INTEGER, format: "json" },
      });
      expect(resMaxSafe.isError).not.toBe(true);
      const parsedMaxSafe = JSON.parse((resMaxSafe.content as Array<{ text: string }>)[0].text) as {
        sessions: unknown[];
        totalCount: number;
        hasMore: boolean;
      };
      expect(parsedMaxSafe.sessions).toEqual([]);
      expect(parsedMaxSafe.hasMore).toBe(false);
      expect(parsedMaxSafe.totalCount).toBeGreaterThanOrEqual(2);

      // Zod v4 z.number().int() enforces safe integer range (<= MAX_SAFE_INTEGER) and rejects 1e20 / Infinity.
      const res1e20 = await client.callTool({
        name: "list_sessions",
        arguments: { offset: 1e20, format: "json" },
      });
      expect(res1e20.isError).toBe(true);

      const resInf = await client.callTool({
        name: "list_sessions",
        arguments: { offset: Number.POSITIVE_INFINITY, format: "json" },
      });
      expect(resInf.isError).toBe(true);
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });

  it("detects true consecutive ERROR runs in thrashingTools across interleaved agent steps and ignores runs broken by DONE", () => {
    const store = createMemoryStore();
    store.saveSession(
      {
        id: "thrash-sess",
        adapter: "antigravity",
        title: "Thrash Detection",
        createdAt: 1000,
        lastActiveAt: 10000,
        firstPrompt: "thrash",
      },
      [
        { turnIndex: 1, userPrompt: "t1", assistantResponse: "r1", isUndone: false, createdAt: 1000 },
        { turnIndex: 2, userPrompt: "t2", assistantResponse: "r2", isUndone: false, createdAt: 5000 },
      ],
      [
        // Turn 1: consecutive ERRORs separated by non-execution agent steps -> thrashing (3 consecutive)
        { stepIndex: 1, turnIndex: 1, stepOrder: 1, category: "user", status: "DONE", content: "u", createdAt: 1000 },
        { stepIndex: 2, turnIndex: 1, stepOrder: 2, category: "agent", status: "DONE", content: "a1", createdAt: 1100 },
        {
          stepIndex: 3,
          turnIndex: 1,
          stepOrder: 3,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky_tool",
          errorMessage: "err-alpha-1",
          createdAt: 1200,
        },
        { stepIndex: 4, turnIndex: 1, stepOrder: 4, category: "agent", status: "DONE", content: "a2", createdAt: 1300 },
        {
          stepIndex: 5,
          turnIndex: 1,
          stepOrder: 5,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky_tool",
          errorMessage: "err-alpha-2",
          createdAt: 1400,
        },
        { stepIndex: 6, turnIndex: 1, stepOrder: 6, category: "agent", status: "DONE", content: "a3", createdAt: 1500 },
        {
          stepIndex: 7,
          turnIndex: 1,
          stepOrder: 7,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky_tool",
          errorMessage: "err-alpha-3",
          createdAt: 1600,
        },
        // Turn 2: ERROR, ERROR, DONE, ERROR -> NOT thrashing
        {
          stepIndex: 8,
          turnIndex: 2,
          stepOrder: 1,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "interleaved_tool",
          errorMessage: "broken-1",
          createdAt: 5100,
        },
        {
          stepIndex: 9,
          turnIndex: 2,
          stepOrder: 2,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "interleaved_tool",
          errorMessage: "broken-2",
          createdAt: 5200,
        },
        {
          stepIndex: 10,
          turnIndex: 2,
          stepOrder: 3,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "interleaved_tool",
          createdAt: 5300,
        },
        {
          stepIndex: 11,
          turnIndex: 2,
          stepOrder: 4,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "interleaved_tool",
          errorMessage: "broken-3",
          createdAt: 5400,
        },
      ],
    );

    const report = store.getToolUsageStats();
    expect(report.thrashingTools).toHaveLength(1);
    expect(report.thrashingTools[0]).toMatchObject({
      sessionId: "thrash-sess",
      turnIndex: 1,
      serverName: "native",
      toolName: "flaky_tool",
      consecutiveFailures: 3,
      sampleError: "err-alpha-3",
    });
  });

  it("normalizes Windows backslashes and escapes LIKE wildcards across all 5 filter sites and enforces column allowlist", () => {
    const store = createMemoryStore();

    // Literal underscore match vs decoy
    store.saveSession(
      {
        id: "like-underscore-match",
        adapter: "antigravity",
        title: "Underscore Match",
        role: "qa_agent",
        projectPath: "C:/work/my_proj",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "wildcard_test_token",
      },
      [
        {
          turnIndex: 1,
          userPrompt: "wildcard_test_token underscore",
          assistantResponse: "ok",
          isUndone: false,
          createdAt: 1000,
        },
      ],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_match",
          filePath: "src/my_file.ts",
          createdAt: 1000,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_match",
          filePath: "src/myXfile.ts",
          createdAt: 1100,
        },
      ],
    );
    store.saveSession(
      {
        id: "like-underscore-decoy",
        adapter: "antigravity",
        title: "Underscore Decoy",
        role: "qa_agent",
        projectPath: "C:/work/myXproj",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "wildcard_test_token",
      },
      [
        {
          turnIndex: 1,
          userPrompt: "wildcard_test_token decoy path",
          assistantResponse: "ok",
          isUndone: false,
          createdAt: 1000,
        },
      ],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_decoy",
          createdAt: 1000,
        },
      ],
    );
    store.saveSession(
      {
        id: "like-role-decoy",
        adapter: "antigravity",
        title: "Role Decoy",
        role: "qaXagent",
        projectPath: "C:/work/my_proj",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "wildcard_test_token",
      },
      [
        {
          turnIndex: 1,
          userPrompt: "wildcard_test_token decoy role",
          assistantResponse: "ok",
          isUndone: false,
          createdAt: 1000,
        },
      ],
    );

    // Literal percent match vs decoy
    store.saveSession(
      {
        id: "like-percent-match",
        adapter: "antigravity",
        title: "Percent Match",
        projectPath: "C:/work/100%proj",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "pct",
      },
      [{ turnIndex: 1, userPrompt: "pct match", assistantResponse: "ok", isUndone: false, createdAt: 1000 }],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_match",
          createdAt: 1000,
        },
      ],
    );
    store.saveSession(
      {
        id: "like-percent-decoy",
        adapter: "antigravity",
        title: "Percent Decoy",
        projectPath: "C:/work/100Xproj",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "pct",
      },
      [{ turnIndex: 1, userPrompt: "pct decoy", assistantResponse: "ok", isUndone: false, createdAt: 1000 }],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "tool_decoy",
          createdAt: 1000,
        },
      ],
    );

    // 1. listSessions({ projectPath })
    expect(store.listSessions({ projectPath: "C:\\work\\my_proj" }).map((s) => s.id)).toEqual(
      expect.arrayContaining(["like-underscore-match", "like-role-decoy"]),
    );
    expect(store.listSessions({ projectPath: "C:\\work\\my_proj" }).map((s) => s.id)).not.toContain(
      "like-underscore-decoy",
    );
    expect(store.listSessions({ projectPath: "C:\\work\\100%proj" }).map((s) => s.id)).toEqual(["like-percent-match"]);

    // 2. getToolUsageStats({ projectPath })
    const statsUnder = store.getToolUsageStats({ projectPath: "C:\\work\\my_proj" });
    expect(statsUnder.tools.map((t) => t.toolName)).toEqual(["tool_match"]);
    const statsPct = store.getToolUsageStats({ projectPath: "C:\\work\\100%proj" });
    expect(statsPct.tools.map((t) => t.toolName)).toEqual(["tool_match"]);

    // 3. getSteps({ filePath })
    const matchedSteps = store.getSteps("like-underscore-match", { filePath: "src\\my_file.ts" });
    expect(
      matchedSteps.map((s) => (s.category === "execution" || s.category === undefined ? s.filePath : undefined)),
    ).toEqual(["src/my_file.ts"]);

    // 4 & 5. searchTurnsFTS({ role, projectPath })
    const ftsHits = store.searchTurnsFTS("wildcard_test_token", 10, {
      projectPath: "C:\\Work\\My_Proj",
      filter: { role: "qa_agent" },
    });
    expect(ftsHits.map((h) => h.sessionId)).toEqual(["like-underscore-match"]);

    // Allowlist guard on buildNormalizedPathLikeClause
    expect(() => buildNormalizedPathLikeClause("invalid" as unknown as NormalizedPathColumn, "x")).toThrow(RangeError);
    expect(() => buildNormalizedPathLikeClause("toString" as unknown as NormalizedPathColumn, "x")).toThrow(RangeError);
  });

  it("verifies EXPLAIN QUERY PLAN for SESSION_CHILDREN_CTE_SQL, SESSION_ANCESTORS_CTE_SQL, and idx_sessions_id_lower before and after ANALYZE", () => {
    const db = new DatabaseSync(":memory:");
    try {
      initDatabaseSchema(db);
      const insertSess = db.prepare(`
        INSERT INTO sessions (id, adapter, title, parent_id, root_id, depth, created_at, last_active_at)
        VALUES (?, 'antigravity', ?, ?, ?, ?, ?, ?)
      `);
      insertSess.run("sess-root", "Root", null, "sess-root", 0, 1000, 1000);
      insertSess.run("sess-child", "Child", "sess-root", "sess-root", 1, 2000, 2000);
      insertSess.run("sess-grandchild", "Grandchild", "sess-child", "sess-root", 2, 3000, 3000);
      for (let i = 0; i < 20; i++) {
        insertSess.run(`sess-other-${i}`, `Other ${i}`, null, null, 0, 4000 + i, 4000 + i);
      }

      const readPlanDetails = (sql: string, ...params: Array<string | number>): string[] => {
        const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
        return rows.map((r) => r.detail);
      };

      const assertPlans = () => {
        const childrenPlan = readPlanDetails(SESSION_CHILDREN_CTE_SQL, "sess-root", 3);
        expect(childrenPlan.some((d) => d.includes("SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)"))).toBe(
          true,
        );
        expect(childrenPlan.some((d) => /\bSCAN s\b/.test(d))).toBe(false);
        expect(childrenPlan.some((d) => d.includes("AUTOMATIC"))).toBe(false);

        const ancestorsPlan = readPlanDetails(SESSION_ANCESTORS_CTE_SQL, "sess-child", "sess-grandchild");
        expect(ancestorsPlan.some((d) => d.includes("SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)"))).toBe(
          true,
        );
        expect(ancestorsPlan.some((d) => /\bSCAN s\b/.test(d))).toBe(false);
        expect(ancestorsPlan.some((d) => d.includes("AUTOMATIC"))).toBe(false);

        const ciExactPlan = readPlanDetails(
          "SELECT id FROM sessions WHERE LOWER(id) = ? ORDER BY last_active_at DESC LIMIT 1",
          "sess-root",
        );
        expect(ciExactPlan.some((d) => d.includes("SEARCH sessions USING INDEX idx_sessions_id_lower"))).toBe(true);
        expect(ciExactPlan.some((d) => /\bSCAN sessions\b/.test(d))).toBe(false);

        const prefixRangePlan = readPlanDetails(
          "SELECT id FROM sessions WHERE LOWER(id) >= ? AND LOWER(id) < ? ORDER BY last_active_at DESC, created_at DESC LIMIT 1",
          "sess-r",
          "sess-s",
        );
        expect(prefixRangePlan.some((d) => d.includes("SEARCH sessions USING INDEX idx_sessions_id_lower"))).toBe(true);
        expect(prefixRangePlan.some((d) => /\bSCAN sessions\b/.test(d))).toBe(false);
      };

      assertPlans();
      db.exec("ANALYZE;");
      assertPlans();
    } finally {
      db.close();
    }
  });

  it("verifies EXPLAIN QUERY PLAN for buildThrashStatsSql before and after ANALYZE under DONE skew", () => {
    const db = new DatabaseSync(":memory:");
    try {
      initDatabaseSchema(db);
      db.prepare(`
        INSERT INTO sessions (id, adapter, title, created_at, last_active_at)
        VALUES ('thrash-eqp-1', 'antigravity', 'Thrash EQP', 1000, 10000)
      `).run();

      const insertStep = db.prepare(`
        INSERT INTO transcript_steps (
          session_id, turn_index, step_index, step_order, category, status,
          tool_name, server_name, created_at, is_undone
        ) VALUES ('thrash-eqp-1', 1, ?, ?, 'execution', ?, ?, 'native', ?, 0)
      `);
      for (let i = 1; i <= 60; i++) {
        insertStep.run(i, i, "DONE", "healthy_tool", 1000 + i);
      }
      for (let i = 61; i <= 63; i++) {
        insertStep.run(i, i, "ERROR", "broken_tool", 1000 + i);
      }

      const thrashSql = buildThrashStatsSql("SELECT id FROM sessions ORDER BY last_active_at DESC LIMIT ?");

      const assertThrashPlan = () => {
        const rows = db.prepare(`EXPLAIN QUERY PLAN ${thrashSql}`).all(30, 3, 3) as Array<{ detail: string }>;
        const details = rows.map((r) => r.detail);
        expect(details.some((d) => d.includes("USING INDEX idx_steps_exec_err"))).toBe(true);
        expect(details.some((d) => d.includes("SEARCH st USING INDEX idx_steps_session_turn"))).toBe(true);
        expect(details.some((d) => d.includes("SEARCH sp USING INTEGER PRIMARY KEY"))).toBe(true);
        expect(details.some((d) => /\bSCAN st\b/.test(d))).toBe(false);
        expect(details.some((d) => /\b(st|sp|sessions|transcript_steps|step_payloads)\b.*AUTOMATIC/.test(d))).toBe(
          false,
        );
      };

      assertThrashPlan();
      db.exec("ANALYZE;");
      assertThrashPlan();
    } finally {
      db.close();
    }
  });

  it("resolveSessionIdDetailed enforces exact ordered resolution, ambiguity candidates, and safe getter behavior", () => {
    const store = createMemoryStore();
    const save = (id: string, title: string, adapter: string, createdAt: number, lastActiveAt: number) =>
      store.saveSession(
        {
          id,
          adapter,
          title,
          createdAt,
          lastActiveAt,
          firstPrompt: "test",
          artifacts: ["plan.md"],
        },
        [{ turnIndex: 1, userPrompt: "hello", assistantResponse: "world", createdAt }],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "user",
            status: "DONE",
            content: "hi",
            createdAt: lastActiveAt,
          },
        ],
      );

    // 6 sessions sharing prefix "sharedpx" (verify LIMIT 5 & ordering last_active_at DESC, created_at DESC)
    save("sharedpx-1", "Oldest", "antigravity", 1000, 1000);
    save("sharedpx-2", "Tie Older Created", "cursor", 2000, 5000);
    save("sharedpx-3", "Tie Newer Created", "antigravity", 3000, 5000);
    save("sharedpx-4", "Mid", "cursor", 4000, 4000);
    save("sharedpx-5", "High", "antigravity", 5000, 6000);
    save("sharedpx-6", "Highest", "cursor", 6000, 7000);

    const amb = store.resolveSessionIdDetailed("sharedpx");
    expect(amb.status).toBe("ambiguous");
    expect(amb.id).toBeUndefined();
    expect(amb.candidates).toHaveLength(5);
    expect(amb.candidates).toEqual([
      { id: "sharedpx-6", title: "Highest", adapter: "cursor", lastActiveAt: 7000 },
      { id: "sharedpx-5", title: "High", adapter: "antigravity", lastActiveAt: 6000 },
      { id: "sharedpx-3", title: "Tie Newer Created", adapter: "antigravity", lastActiveAt: 5000 },
      { id: "sharedpx-2", title: "Tie Older Created", adapter: "cursor", lastActiveAt: 5000 },
      { id: "sharedpx-4", title: "Mid", adapter: "cursor", lastActiveAt: 4000 },
    ]);

    // Dependent getters return null / empty on ambiguous prefix
    expect(store.getSession("sharedpx")).toBeNull();
    expect(store.getTurns("sharedpx")).toEqual([]);
    expect(store.getSteps("sharedpx")).toEqual([]);
    expect(store.getStepsForTurns("sharedpx", [1]).get(1)).toEqual([]);
    expect(store.getSubtreeSessionIds("sharedpx")).toEqual([]);
    expect(store.getArtifactDescriptors("sharedpx")).toEqual([]);

    // Case-collision: two sessions differing only in ID casing
    save("AbcDef1", "Upper Case", "antigravity", 1000, 2000);
    save("abcdef1", "Lower Case", "cursor", 1000, 3000);
    expect(store.resolveSessionIdDetailed("AbcDef1")).toEqual({ status: "exact", id: "AbcDef1" });
    expect(store.resolveSessionIdDetailed("abcdef1")).toEqual({ status: "exact", id: "abcdef1" });
    const caseAmb = store.resolveSessionIdDetailed("ABCDEF1");
    expect(caseAmb.status).toBe("ambiguous");
    expect(caseAmb.candidates?.map((c) => c.id)).toEqual(["abcdef1", "AbcDef1"]);
    expect(store.getSession("ABCDEF1")).toBeNull();

    // Unique >=6-char prefix and case-insensitive single exact match
    save("UniqueId99", "Unique", "antigravity", 1000, 1000);
    expect(store.resolveSessionIdDetailed("uniqueid")).toEqual({ status: "prefix", id: "UniqueId99" });
    expect(store.resolveSessionIdDetailed("uniqueid99")).toEqual({ status: "exact", id: "UniqueId99" });

    // Boundary cases: invalid_prefix vs not_found vs short exact
    save("s1", "Short", "antigravity", 1000, 1000);
    expect(store.resolveSessionIdDetailed("")).toEqual({ status: "invalid_prefix" });
    expect(store.resolveSessionIdDetailed("   ")).toEqual({ status: "invalid_prefix" });
    expect(store.resolveSessionIdDetailed("abcde")).toEqual({ status: "invalid_prefix" });
    expect(store.resolveSessionIdDetailed("a".repeat(129))).toEqual({ status: "invalid_prefix" });
    expect(store.resolveSessionIdDetailed("bad/id!")).toEqual({ status: "invalid_prefix" });
    expect(store.resolveSessionIdDetailed("deadbeef")).toEqual({ status: "not_found" });
    expect(store.resolveSessionIdDetailed("s1")).toEqual({ status: "exact", id: "s1" });
  });

  it("parseJsonColumn guards malformed and wrong-shape JSON across all session mapping sites", () => {
    const dbPath = path.join(tempDbDir, `json-guard-${Date.now()}.db`);
    const store = new SqliteHistoryStore(dbPath);
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const rawDb = new DatabaseSync(dbPath);
    try {
      store.saveSession({
        id: "jg-root",
        adapter: "antigravity",
        title: "Root",
        createdAt: 1000,
        lastActiveAt: 2000,
        firstPrompt: "root",
        artifacts: ["root.md"],
        filesTouched: ["src/root.ts"],
        metadata: { ok: true },
      });
      store.saveSession({
        id: "jg-bad-child",
        adapter: "cursor",
        title: "Bad Child",
        parentId: "jg-root",
        rootId: "jg-root",
        depth: 1,
        createdAt: 2000,
        lastActiveAt: 3000,
        firstPrompt: "bad",
      });
      store.saveSession({
        id: "jg-good-child",
        adapter: "cursor",
        title: "Good Child",
        parentId: "jg-root",
        rootId: "jg-root",
        depth: 1,
        createdAt: 3000,
        lastActiveAt: 4000,
        firstPrompt: "good",
        artifacts: ["valid.md"],
      });

      // Seed malformed JSON and wrong-shape JSON directly via raw SQLite handle
      rawDb
        .prepare(
          "UPDATE sessions SET artifacts = '{not-json', files_touched = '{\"obj\":1}', metadata = '[1,2]' WHERE id = ?",
        )
        .run("jg-bad-child");

      // 1. getSession
      const bad = store.getSession("jg-bad-child");
      expect(bad?.artifacts).toEqual([]);
      expect(bad?.filesTouched).toEqual([]);
      expect(bad?.metadata).toEqual({});
      expect(warnSpy).toHaveBeenCalledWith(
        "storage.artifacts_json_invalid",
        expect.any(String),
        expect.objectContaining({ entityId: "jg-bad-child" }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "storage.files_touched_json_invalid",
        expect.any(String),
        expect.objectContaining({ entityId: "jg-bad-child" }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "storage.metadata_json_invalid",
        expect.any(String),
        expect.objectContaining({ entityId: "jg-bad-child" }),
      );

      // 2. listSessionsWithCount (without filePath filter)
      warnSpy.mockClear();
      const listed = store.listSessionsWithCount();
      const listedBad = listed.sessions.find((s) => s.id === "jg-bad-child");
      expect(listedBad?.artifacts).toEqual([]);
      expect(listedBad?.filesTouched).toEqual([]);
      expect(listedBad?.metadata).toEqual({});
      expect(warnSpy).toHaveBeenCalledWith(
        "storage.artifacts_json_invalid",
        expect.any(String),
        expect.objectContaining({ entityId: "jg-bad-child" }),
      );

      // 3. getSessionRelationship (non-current child node)
      warnSpy.mockClear();
      const rel = store.getSessionRelationship("jg-root");
      const relBad = rel?.children.find((c) => c.id === "jg-bad-child");
      const relGood = rel?.children.find((c) => c.id === "jg-good-child");
      expect(relBad?.artifacts).toEqual([]);
      expect(relGood?.artifacts).toEqual(["valid.md"]);
      expect(warnSpy).toHaveBeenCalledWith(
        "storage.artifacts_json_invalid",
        expect.any(String),
        expect.objectContaining({ entityId: "jg-bad-child" }),
      );

      // 4. getArtifactDescriptors (bad row alongside valid sibling)
      warnSpy.mockClear();
      const descs = store.getArtifactDescriptors("jg-root", true);
      expect(descs).toHaveLength(2);
      expect(descs).toEqual(
        expect.arrayContaining([
          { sessionId: "jg-root", filename: "root.md" },
          { sessionId: "jg-good-child", filename: "valid.md" },
        ]),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "storage.artifacts_json_invalid",
        expect.any(String),
        expect.objectContaining({ entityId: "jg-bad-child" }),
      );
    } finally {
      warnSpy.mockRestore();
      rawDb.close();
      store.close();
    }
  });

  it("listSessionsWithCount supports extended filters, sorting, json_each filePath matching, and missingSessionIds", () => {
    const dbPath = path.join(tempDbDir, `list-ext-${Date.now()}.db`);
    const store = new SqliteHistoryStore(dbPath);
    const rawDb = new DatabaseSync(dbPath);
    try {
      store.saveSession(
        {
          id: "ls-root",
          adapter: "antigravity",
          title: "Root",
          projectPath: "C:\\Repo\\One",
          createdAt: 1000,
          lastActiveAt: 5000,
          totalTokens: 100,
          totalTurns: 2,
          totalSteps: 5,
          errorCount: 0,
          firstPrompt: "r",
          filesTouched: ["src\\Alpha\\File.ts"],
          lifecycle: { status: "completed", hasTurnCompletion: true },
        },
        [{ turnIndex: 1, userPrompt: "u", assistantResponse: "a", errorCount: 0, createdAt: 1000 }],
      );
      store.saveSession(
        {
          id: "ls-sub",
          adapter: "cursor",
          title: "Sub",
          projectPath: "C:\\Repo\\One",
          parentId: "ls-root",
          rootId: "ls-root",
          depth: 1,
          createdAt: 2000,
          lastActiveAt: 9000,
          totalTokens: 500,
          totalTurns: 4,
          totalSteps: 12,
          errorCount: 3,
          firstPrompt: "s",
          lifecycle: { status: "in_flight", hasTurnCompletion: false },
        },
        [{ turnIndex: 1, userPrompt: "u", assistantResponse: "a", errorCount: 3, createdAt: 2000 }],
      );
      store.saveSession(
        {
          id: "ls-bad-json",
          adapter: "antigravity",
          title: "Malformed files_touched",
          createdAt: 3000,
          lastActiveAt: 4000,
          firstPrompt: "b",
        },
        [],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "execution",
            status: "DONE",
            toolName: "read_file",
            filePath: "C:/Other/Path.ts",
            createdAt: 4000,
          },
        ],
      );
      rawDb.prepare("UPDATE sessions SET files_touched = '{broken' WHERE id = 'ls-bad-json'").run();

      // rootId, onlySubagents, lifecycleStatus
      expect(store.listSessionsWithCount({ rootId: "ls-root" }).sessions.map((s) => s.id)).toEqual(["ls-sub"]);
      expect(store.listSessionsWithCount({ onlySubagents: true }).sessions.map((s) => s.id)).toEqual(["ls-sub"]);
      expect(store.listSessionsWithCount({ lifecycleStatus: "in_flight" }).sessions.map((s) => s.id)).toEqual([
        "ls-sub",
      ]);

      // Sorting
      expect(store.listSessionsWithCount({ sortBy: "tokens" }).sessions[0].id).toBe("ls-sub");
      expect(store.listSessionsWithCount({ sortBy: "turns" }).sessions[0].id).toBe("ls-sub");
      expect(store.listSessionsWithCount({ sortBy: "steps" }).sessions[0].id).toBe("ls-sub");
      expect(store.listSessionsWithCount({ sortBy: "errors" }).sessions[0].id).toBe("ls-sub");

      // timeField: "created"
      expect(
        store
          .listSessionsWithCount({ timeField: "created", timeRange: { start: 1500, end: 2500 } })
          .sessions.map((s) => s.id),
      ).toEqual(["ls-sub"]);

      // filePath matching: bidirectional slashes, mixed case, files_touched-only, negative control, malformed JSON safe
      expect(store.listSessionsWithCount({ filePath: "src/alpha/file.ts" }).sessions.map((s) => s.id)).toEqual([
        "ls-root",
      ]);
      expect(store.listSessionsWithCount({ filePath: "c:\\other\\path.ts" }).sessions.map((s) => s.id)).toEqual([
        "ls-bad-json",
      ]);
      expect(store.listSessionsWithCount({ filePath: "no/such/file.ts" }).sessions).toEqual([]);

      // Pagination + totalCount + hasMore + missingSessionIds
      const page = store.listSessionsWithCount({ limit: 1, offset: 0 });
      expect(page.sessions).toHaveLength(1);
      expect(page.totalCount).toBe(3);
      expect(page.hasMore).toBe(true);

      const withMissing = store.listSessionsWithCount({ sessionIds: ["ls-root", "missing-id", "ls-root"] });
      expect(withMissing.sessions.map((s) => s.id)).toEqual(["ls-root"]);
      expect(withMissing.totalCount).toBe(1);
      expect(withMissing.missingSessionIds).toEqual(["missing-id"]);

      // Empty sessionIds short-circuit
      expect(store.listSessionsWithCount({ sessionIds: [] })).toEqual({ sessions: [], totalCount: 0, hasMore: false });

      // >1,000 sessionIds via json_each(?)
      const manyIds = Array.from({ length: 1200 }, (_, i) => `missing-${i}`);
      manyIds.push("ls-root");
      const manyRes = store.listSessionsWithCount({ sessionIds: manyIds });
      expect(manyRes.sessions.map((s) => s.id)).toEqual(["ls-root"]);
      expect(manyRes.missingSessionIds).toHaveLength(1200);
    } finally {
      rawDb.close();
      store.close();
    }
  });

  it("listProjects and getIndexHealth aggregate session, turn, and embedding metadata", () => {
    const store = createMemoryStore();
    const vec = createDenseVector(1);
    store.saveSession(
      {
        id: "proj-a-1",
        adapter: "antigravity",
        title: "A1",
        projectPath: "/repo/alpha",
        createdAt: 1000,
        lastActiveAt: 2000,
        totalTokens: 100,
        firstPrompt: "a1",
        lifecycle: { status: "completed", hasTurnCompletion: true },
      },
      [
        {
          turnIndex: 1,
          userPrompt: "u1",
          assistantResponse: "a1",
          errorCount: 1,
          turnVector: vec,
          embeddingModel: "m1",
          createdAt: 1000,
        },
        { turnIndex: 2, userPrompt: "u2", assistantResponse: "a2", errorCount: 0, createdAt: 2000 },
        {
          turnIndex: 3,
          userPrompt: "undone",
          assistantResponse: "x",
          isUndone: true,
          turnVector: vec,
          createdAt: 2500,
        },
      ],
    );
    store.saveSession(
      {
        id: "proj-a-2",
        adapter: "cursor",
        title: "A2",
        projectPath: "/repo/alpha",
        createdAt: 2000,
        lastActiveAt: 5000,
        totalTokens: 200,
        firstPrompt: "a2",
        lifecycle: { status: "in_flight", hasTurnCompletion: false },
      },
      [
        {
          turnIndex: 1,
          userPrompt: "u3",
          assistantResponse: "a3",
          errorCount: 0,
          turnVector: vec,
          embeddingModel: "m2",
          createdAt: 5000,
        },
      ],
    );
    store.saveSession(
      {
        id: "proj-b-1",
        adapter: "cursor",
        title: "B1",
        projectPath: "/repo/beta",
        createdAt: 3000,
        lastActiveAt: 3000,
        totalTokens: 50,
        firstPrompt: "b1",
        lifecycle: { status: "completed", hasTurnCompletion: true },
      },
      [{ turnIndex: 1, userPrompt: "u4", assistantResponse: "a4", errorCount: 0, createdAt: 3000 }],
    );

    const projects = store.listProjects();
    expect(projects).toEqual([
      {
        projectPath: "/repo/alpha",
        isActiveProject: true,
        sessionCount: 2,
        errorSessionCount: 1,
        totalTurns: 3,
        totalTokens: 300,
        lastActiveAt: 5000,
        adapters: ["antigravity", "cursor"],
      },
      {
        projectPath: "/repo/beta",
        isActiveProject: false,
        sessionCount: 1,
        errorSessionCount: 0,
        totalTurns: 1,
        totalTokens: 50,
        lastActiveAt: 3000,
        adapters: ["cursor"],
      },
    ]);

    expect(store.listProjects({ sortBy: "path" }).map((p) => p.projectPath)).toEqual(["/repo/alpha", "/repo/beta"]);
    expect(store.listProjects({ adapter: "antigravity" }).map((p) => p.projectPath)).toEqual(["/repo/alpha"]);

    const health = store.getIndexHealth();
    expect(health).toEqual({
      activeProjectPath: "/repo/alpha",
      totalSessions: 3,
      sessionsByAdapter: { antigravity: 1, cursor: 2 },
      sessionsByLifecycle: { completed: 2, in_flight: 1 },
      activeTurns: 4,
      embeddedTurns: 2,
      embeddingCoveragePct: 50,
      embeddingModels: { m1: 1, m2: 1 },
      vectorIndexMode: "empty",
    });
  });

  it("resolveTimeRange validates object bounds and preserves string parity", () => {
    expect(resolveTimeRange(undefined)).toBeNull();
    expect(resolveTimeRange({ start: 1000, end: 2000 })).toEqual({ start: 1000, end: 2000 });
    expect(resolveTimeRange({ start: 1000, end: null })).toEqual({ start: 1000, end: null });
    expect(resolveTimeRange({ start: null, end: 2000 })).toEqual({ start: null, end: 2000 });
    expect(resolveTimeRange("1000..2000")).toEqual(resolveTimeRange({ start: 1000, end: 2000 }));
    expect(() => resolveTimeRange({ start: null, end: null })).toThrow(/provide start, end, or both/);
    expect(() => resolveTimeRange({ start: Number.NaN, end: null })).toThrow(/start bound/);
    expect(() => resolveTimeRange({ start: null, end: 1.5 })).toThrow(/end bound/);
    expect(() => resolveTimeRange({ start: 3000, end: 1000 })).toThrow(/less than or equal/);
  });

  it("supports two-phase full-text search, hydrateFullText toggle, getTurnsByIds, and FTS5 error propagation", () => {
    const dbPath = path.join(tempDbDir, `two-phase-${Date.now()}.db`);
    const store = new SqliteHistoryStore(dbPath);
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rawDb = new DatabaseSync(dbPath);
    try {
      const longPrompt = `twophasetoken ${"P".repeat(1100)}`;
      const longResponse = `answerbody ${"R".repeat(1100)}`;
      const vec = createDenseVector(1);
      store.saveSession(
        {
          id: "tp-sess",
          adapter: "antigravity",
          title: "Two Phase",
          parentId: null,
          rootId: "tp-sess",
          createdAt: 1000,
          lastActiveAt: 2000,
          firstPrompt: "tp",
          lifecycle: { status: "completed", hasTurnCompletion: true },
        },
        [
          {
            turnIndex: 1,
            userPrompt: longPrompt,
            assistantResponse: longResponse,
            toolCount: 4,
            errorCount: 1,
            durationMs: 250,
            inputTokens: 100,
            outputTokens: 50,
            thinkingTokens: 10,
            turnVector: vec,
            isUndone: false,
            createdAt: 1000,
          },
          {
            turnIndex: 2,
            userPrompt: "twophasetoken undone",
            assistantResponse: "undone response",
            isUndone: true,
            createdAt: 2000,
          },
        ],
      );

      // FTS default (hydrateFullText omitted -> true) returns full untruncated text + turnId
      const ftsFull = store.searchTurnsFTS("twophasetoken", 5);
      expect(ftsFull).toHaveLength(1);
      expect(typeof ftsFull[0].turnId).toBe("number");
      expect(ftsFull[0].userPrompt.length).toBe(longPrompt.length);
      expect(ftsFull[0].assistantSnippet.length).toBe(longResponse.length);

      // FTS ranking-only (hydrateFullText: false) retains bounded SUBSTR
      const ftsCompact = store.searchTurnsFTS("twophasetoken", 5, { hydrateFullText: false });
      expect(ftsCompact).toHaveLength(1);
      expect(ftsCompact[0].turnId).toBe(ftsFull[0].turnId);
      expect(ftsCompact[0].userPrompt.length).toBe(500);
      expect(ftsCompact[0].assistantSnippet.length).toBe(200);

      // Vector default vs hydrateFullText: false
      const vecFull = store.searchTurnsVector(vec, 5);
      expect(vecFull).toHaveLength(1);
      expect(vecFull[0].turnId).toBe(ftsFull[0].turnId);
      expect(vecFull[0].userPrompt.length).toBe(longPrompt.length);
      expect(vecFull[0].assistantSnippet.length).toBe(longResponse.length);

      const vecCompact = store.searchTurnsVector(vec, 5, { hydrateFullText: false });
      expect(vecCompact).toHaveLength(1);
      expect(vecCompact[0].turnId).toBe(ftsFull[0].turnId);
      expect(vecCompact[0].userPrompt.length).toBe(500);
      expect(vecCompact[0].assistantSnippet.length).toBe(200);

      // getTurnsByIds excludes is_undone = 1 and returns exact camelCase fields
      const undoneRow = rawDb
        .prepare("SELECT id FROM transcript_turns WHERE session_id = 'tp-sess' AND is_undone = 1")
        .get() as { id: number };
      const hydrated = store.getTurnsByIds([ftsFull[0].turnId, Number(undoneRow.id)]);
      expect(hydrated.size).toBe(1);
      expect(hydrated.has(Number(undoneRow.id))).toBe(false);
      expect(hydrated.get(ftsFull[0].turnId)).toEqual({
        turnId: ftsFull[0].turnId,
        sessionId: "tp-sess",
        turnIndex: 1,
        userPrompt: longPrompt,
        assistantResponse: longResponse,
        toolCount: 4,
        errorCount: 1,
        durationMs: 250,
        inputTokens: 100,
        outputTokens: 50,
        thinkingTokens: 10,
        adapter: "antigravity",
        parentId: null,
        rootId: "tp-sess",
        lifecycle: "completed",
      });
      expect(store.getTurnsByIds([]).size).toBe(0);

      // FTS5 query error propagates with zero console.error calls
      rawDb.exec("DROP TABLE transcript_turns_fts;");
      expect(() => store.searchTurnsFTS("twophasetoken", 5)).toThrow();
      expect(consoleErrSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrSpy.mockRestore();
      rawDb.close();
      store.close();
    }
  });

  it("validates buildStepFilterClauses alias allowlist and getSteps/getStepsForTurns startStep/endStep ranges", () => {
    const params: unknown[] = [];
    const sql = buildStepFilterClauses({ serverName: "native", status: "ERROR" }, "1=1", params, "st");
    expect(sql).toContain("st.is_undone = 0");
    expect(sql).toContain("(st.server_name IS NULL OR st.server_name = 'native')");
    expect(() => buildStepFilterClauses({}, "1=1", [], "evil" as unknown as "" | "st")).toThrow(RangeError);
    expect(() => buildStepFilterClauses({}, "1=1", [], "toString" as unknown as "" | "st")).toThrow(RangeError);

    const store = createMemoryStore();
    store.saveSession(
      {
        id: "step-range-sess",
        adapter: "antigravity",
        title: "Step Range",
        createdAt: 1000,
        lastActiveAt: 4000,
        firstPrompt: "range",
      },
      [],
      [0, 1, 2, 3].map((idx) => ({
        stepIndex: idx,
        turnIndex: 1,
        stepOrder: idx,
        category: "execution" as const,
        status: "DONE",
        toolName: "read_file",
        createdAt: 1000 + idx * 100,
      })),
    );

    // Inclusive [1, 2], single-sided, and exact match
    expect(store.getSteps("step-range-sess", { startStep: 1, endStep: 2 }).map((s) => s.stepIndex)).toEqual([1, 2]);
    expect(store.getSteps("step-range-sess", { startStep: 2 }).map((s) => s.stepIndex)).toEqual([2, 3]);
    expect(store.getSteps("step-range-sess", { endStep: 1 }).map((s) => s.stepIndex)).toEqual([0, 1]);
    expect(store.getSteps("step-range-sess", { startStep: 2, endStep: 2 }).map((s) => s.stepIndex)).toEqual([2]);

    const byTurn = store.getStepsForTurns("step-range-sess", [1], { startStep: 1, endStep: 2 });
    expect(byTurn.get(1)?.map((s) => s.stepIndex)).toEqual([1, 2]);

    // Boundary RangeError rejections on stepIndex/startStep/endStep
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => store.getSteps("step-range-sess", { stepIndex: bad })).toThrow(RangeError);
      expect(() => store.getSteps("step-range-sess", { startStep: bad })).toThrow(RangeError);
      expect(() => store.getSteps("step-range-sess", { endStep: bad })).toThrow(RangeError);
      expect(() => store.getStepsForTurns("step-range-sess", [1], { startStep: bad })).toThrow(RangeError);
      expect(() => store.getStepsForTurns("step-range-sess", [1], { endStep: bad })).toThrow(RangeError);
    }
    expect(() => store.getSteps("step-range-sess", { startStep: 3, endStep: 1 })).toThrow(RangeError);
    expect(() => store.getStepsForTurns("step-range-sess", [1], { startStep: 3, endStep: 1 })).toThrow(RangeError);
  });

  it("getToolUsageStats expands PerToolStat, coalesces NULL/'native', validates bounds, scales past 30/1000 sessions, and guarantees deterministic latest errors", () => {
    const store = createMemoryStore();

    // Validation boundaries
    expect(store.getToolUsageStats({ sessionIds: [] })).toEqual({
      summary: { totalTools: 0, totalCalls: 0, totalErrors: 0, overallFailureRate: 0 },
      tools: [],
      thrashingTools: [],
    });
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => store.getToolUsageStats({ minCalls: bad })).toThrow(RangeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => store.getToolUsageStats({ thrashThreshold: bad })).toThrow(RangeError);
    }

    // Coalescing NULL + 'native' + discriminating mcp_other + other tool + pending/duration/distinctSessions
    store.saveSession(
      { id: "tus-1", adapter: "antigravity", title: "T1", createdAt: 1000, lastActiveAt: 2000, firstPrompt: "t1" },
      [],
      [
        // NULL serverName + 'boom' (2 errors + 1 pending)
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "ERROR",
          toolName: "boom",
          errorMessage: "e1",
          toolDurationMs: 100,
          createdAt: 1000,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          status: "ERROR",
          toolName: "boom",
          errorMessage: "e2",
          toolDurationMs: 300,
          createdAt: 1100,
        },
        // literal 'native' + 'boom' (1 error -> makes 3 consecutive errors with NULL!)
        {
          stepIndex: 3,
          turnIndex: 1,
          stepOrder: 3,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "boom",
          errorMessage: "e3",
          toolDurationMs: 200,
          createdAt: 1200,
        },
        {
          stepIndex: 4,
          turnIndex: 1,
          stepOrder: 4,
          category: "execution",
          status: "PENDING",
          serverName: "native",
          toolName: "boom",
          createdAt: 1300,
        },
        // Distractors that must be excluded by serverName: 'native' + toolName: 'boom'
        {
          stepIndex: 5,
          turnIndex: 1,
          stepOrder: 5,
          category: "execution",
          status: "ERROR",
          serverName: "mcp_other",
          toolName: "boom",
          errorMessage: "other",
          createdAt: 1400,
        },
        {
          stepIndex: 6,
          turnIndex: 1,
          stepOrder: 6,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "other",
          createdAt: 1500,
        },
      ],
    );
    store.saveSession(
      { id: "tus-2", adapter: "antigravity", title: "T2", createdAt: 2000, lastActiveAt: 3000, firstPrompt: "t2" },
      [],
      [
        // Small thrashing tool (2 consecutive errors, 2 calls total) to verify minCalls drops it from thrashingTools too
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "tiny_thrash",
          errorMessage: "tiny1",
          createdAt: 2000,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "tiny_thrash",
          errorMessage: "tiny2",
          createdAt: 2100,
        },
      ],
    );

    const nativeBoom = store.getToolUsageStats({
      sessionIds: ["tus-1"],
      serverName: "native",
      toolName: "boom",
      minCalls: 0,
      thrashThreshold: 3,
    });
    expect(nativeBoom.summary.totalTools).toBe(1);
    expect(nativeBoom.tools).toHaveLength(1);
    expect(nativeBoom.tools[0]).toMatchObject({
      serverName: "native",
      toolName: "boom",
      totalCalls: 4,
      errorCount: 3,
      successCount: 0,
      pendingCount: 1,
      maxDurationMs: 300,
      distinctSessions: 1,
    });
    expect(nativeBoom.thrashingTools).toHaveLength(1);
    expect(nativeBoom.thrashingTools[0]).toMatchObject({
      sessionId: "tus-1",
      serverName: "native",
      toolName: "boom",
      consecutiveFailures: 3,
      sampleError: "e3",
    });

    // minCalls + onlyThrashing keep summary and thrashingTools aligned
    const filteredThrash = store.getToolUsageStats({
      sessionIds: ["tus-1", "tus-2"],
      thrashThreshold: 2,
      minCalls: 3,
      onlyThrashing: true,
    });
    expect(filteredThrash.tools.map((t) => t.toolName)).toEqual(["boom"]);
    expect(filteredThrash.summary).toEqual({
      totalTools: 1,
      totalCalls: 4,
      totalErrors: 3,
      overallFailureRate: 75,
    });
    expect(filteredThrash.thrashingTools.every((t) => t.toolName === "boom")).toBe(true);

    // thrashThreshold: 1 positive case
    const t1 = store.getToolUsageStats({ sessionIds: ["tus-2"], thrashThreshold: 1 });
    expect(t1.thrashingTools).toHaveLength(1);
    expect(t1.thrashingTools[0].consecutiveFailures).toBe(2);

    // >30 subtree sessions with limit omitted vs explicit limit
    store.saveSession(
      {
        id: "sub-root",
        adapter: "antigravity",
        title: "Sub Root",
        createdAt: 1000,
        lastActiveAt: 1000,
        firstPrompt: "r",
      },
      [],
      [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "DONE",
          serverName: "srv",
          toolName: "ping",
          createdAt: 1000,
        },
      ],
    );
    for (let i = 1; i <= 35; i++) {
      store.saveSession(
        {
          id: `sub-child-${i}`,
          adapter: "antigravity",
          title: `Child ${i}`,
          parentId: "sub-root",
          rootId: "sub-root",
          depth: 1,
          createdAt: 1000 + i,
          lastActiveAt: 2000 + i,
          firstPrompt: "c",
        },
        [],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "execution",
            status: "DONE",
            serverName: "srv",
            toolName: "ping",
            createdAt: 2000 + i,
          },
        ],
      );
    }
    const subtreeStats = store.getToolUsageStats({ sessionIds: ["sub-root"], includeSubtree: true });
    expect(subtreeStats.tools[0].distinctSessions).toBe(36);
    expect(subtreeStats.tools[0].totalCalls).toBe(36);

    const cappedSubtree = store.getToolUsageStats({ sessionIds: ["sub-root"], includeSubtree: true, limit: 5 });
    expect(cappedSubtree.tools[0].distinctSessions).toBe(5);
    expect(cappedSubtree.tools[0].totalCalls).toBe(5);

    // >1,000 explicit sessionIds via json_each(?)
    const hugeIds = Array.from({ length: 1200 }, (_, i) => `absent-${i}`);
    hugeIds.push("tus-1");
    const hugeRes = store.getToolUsageStats({ sessionIds: hugeIds, serverName: "native", toolName: "boom" });
    expect(hugeRes.summary.totalTools).toBe(1);
    expect(hugeRes.tools[0].totalCalls).toBe(4);

    // Multi-run latest-error determinism (>500 chars untruncated), NULL/empty error run, and non-ERROR grp isolation
    const longLatestError = `A_latest_error:${"L".repeat(600)}`;
    store.saveSession(
      { id: "det-sess", adapter: "antigravity", title: "Det", createdAt: 1000, lastActiveAt: 5000, firstPrompt: "d" },
      [],
      [
        // Run 1: earlier qualifying run with lexicographically larger error "Z_old_error"
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky",
          errorMessage: "Z_old_error",
          createdAt: 1000,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky",
          errorMessage: "Z_old_error",
          createdAt: 1100,
        },
        {
          stepIndex: 3,
          turnIndex: 1,
          stepOrder: 3,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky",
          errorMessage: "Z_old_error",
          createdAt: 1200,
        },
        // Breaker DONE step
        {
          stepIndex: 4,
          turnIndex: 1,
          stepOrder: 4,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "flaky",
          errorMessage: "DO_NOT_LEAK",
          createdAt: 1300,
        },
        // Run 2: later qualifying run with lexicographically smaller >500 char error
        {
          stepIndex: 5,
          turnIndex: 1,
          stepOrder: 5,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky",
          errorMessage: "mid_err",
          createdAt: 1400,
        },
        {
          stepIndex: 6,
          turnIndex: 1,
          stepOrder: 6,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky",
          errorMessage: longLatestError,
          createdAt: 1500,
        },
        {
          stepIndex: 7,
          turnIndex: 1,
          stepOrder: 7,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "flaky",
          errorMessage: "",
          createdAt: 1600,
        },

        // Tool with all NULL/empty ERROR messages + DONE step carrying errorMessage (must NOT leak!)
        {
          stepIndex: 10,
          turnIndex: 1,
          stepOrder: 10,
          category: "execution",
          status: "DONE",
          serverName: "native",
          toolName: "silent_fail",
          errorMessage: "NON_ERROR_LEAK_1",
          createdAt: 2000,
        },
        {
          stepIndex: 11,
          turnIndex: 1,
          stepOrder: 11,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "silent_fail",
          createdAt: 2100,
        },
        {
          stepIndex: 12,
          turnIndex: 1,
          stepOrder: 12,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "silent_fail",
          errorMessage: "",
          createdAt: 2200,
        },
        {
          stepIndex: 13,
          turnIndex: 1,
          stepOrder: 13,
          category: "execution",
          status: "ERROR",
          serverName: "native",
          toolName: "silent_fail",
          createdAt: 2300,
        },
        {
          stepIndex: 14,
          turnIndex: 1,
          stepOrder: 14,
          category: "execution",
          status: "PENDING",
          serverName: "native",
          toolName: "silent_fail",
          errorMessage: "NON_ERROR_LEAK_2",
          createdAt: 2400,
        },
      ],
    );

    const det = store.getToolUsageStats({ sessionIds: ["det-sess"] });
    const flaky = det.thrashingTools.find((t) => t.toolName === "flaky");
    const silent = det.thrashingTools.find((t) => t.toolName === "silent_fail");
    expect(flaky?.sampleError).toBe(longLatestError);
    expect(flaky?.sampleError?.length).toBeGreaterThan(500);
    expect(silent).toBeDefined();
    expect(silent?.consecutiveFailures).toBe(3);
    expect(silent?.sampleError).toBeUndefined();
  });
});

afterAll(() => {
  try {
    fs.rmSync(tempDbDir, { recursive: true, force: true });
  } catch {}
});
