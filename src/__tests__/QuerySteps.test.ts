import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { SessionData, StepData } from "../adapters/types.js";
import { DEFAULT_QUERY_STEPS_LIMIT, SqliteHistoryStore } from "../storage/SqliteHistoryStore.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-query-steps-"));

function makeSession(id: string, overrides: Partial<SessionData> = {}): SessionData {
  return {
    id,
    adapter: "antigravity",
    title: `Session ${id}`,
    projectPath: "C:\\Work\\Alpha",
    createdAt: 1000,
    lastActiveAt: 5000,
    firstPrompt: "test",
    ...overrides,
  };
}

function longText(tag: string): string {
  return `${tag}:${"x".repeat(250)}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {}
});

describe("SqliteHistoryStore.querySteps", () => {
  it("filters across combined step predicates including serverName='native' (NULL + 'native'), exitCode, duration, and subagentSessionId", () => {
    const store = new SqliteHistoryStore(":memory:");
    try {
      store.saveSession(makeSession("qs-sub"), []);
      store.saveSession(
        makeSession("qs-a"),
        [],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "execution",
            kind: "native",
            type: "tool_call",
            status: "ERROR",
            toolName: "run_command",
            // serverName omitted -> SQL NULL
            filePath: "src\\Main.ts",
            exitCode: 2,
            toolDurationMs: 500,
            errorMessage: "plain error from null server",
            toolArgs: longText("args1"),
            toolResult: longText("res1"),
            createdAt: 1000,
          },
          {
            stepIndex: 2,
            turnIndex: 1,
            stepOrder: 2,
            category: "execution",
            kind: "native",
            type: "tool_call",
            status: "ERROR",
            toolName: "run_command",
            serverName: "native",
            filePath: "src/main.ts",
            exitCode: 1,
            toolDurationMs: 250,
            errorMessage: "plain error from literal native",
            toolArgs: longText("args2"),
            toolResult: longText("res2"),
            createdAt: 2000,
          },
          {
            stepIndex: 3,
            turnIndex: 1,
            stepOrder: 3,
            category: "execution",
            kind: "mcp",
            type: "tool_call",
            status: "ERROR",
            toolName: "run_command",
            serverName: "mcp_other",
            filePath: "src/main.ts",
            exitCode: 1,
            toolDurationMs: 800,
            errorMessage: "plain error from mcp_other",
            createdAt: 3000,
          },
          {
            stepIndex: 4,
            turnIndex: 1,
            stepOrder: 4,
            category: "execution",
            kind: "subagent",
            status: "DONE",
            toolName: "invoke_subagent",
            serverName: "native",
            subagentSessionId: "qs-sub",
            exitCode: 0,
            toolDurationMs: 1200,
            createdAt: 4000,
          },
        ],
      );

      // serverName: "native" returns both NULL and literal 'native', excludes 'mcp_other'
      const nativeErrs = store.querySteps({
        sessionIds: ["qs-a"],
        filePath: "SRC/MAIN.TS",
        status: "ERROR",
        toolName: "run_command",
        serverName: "native",
        kind: "native",
        category: "execution",
        type: "tool_call",
        includePayloads: false,
      });
      expect(nativeErrs.totalCount).toBe(2);
      expect(nativeErrs.hasMore).toBe(false);
      expect(nativeErrs.steps.map((s) => s.stepIndex)).toEqual([2, 1]);
      for (const s of nativeErrs.steps) {
        expect(s.sessionId).toBe("qs-a");
        if (s.category === "execution") {
          expect(s.errorMessage).toContain("plain error");
          expect(s.toolArgs).toBeUndefined();
          expect(s.toolResult).toBeUndefined();
        }
      }

      // includePayloads: true loads args/result
      const withPayloads = store.querySteps({
        sessionIds: ["qs-a"],
        exitCode: 2,
        includePayloads: true,
      });
      expect(withPayloads.steps).toHaveLength(1);
      expect(withPayloads.steps[0].sessionId).toBe("qs-a");
      expect(withPayloads.steps[0].category === "execution" && withPayloads.steps[0].toolArgs).toContain("args1:");
      expect(withPayloads.steps[0].category === "execution" && withPayloads.steps[0].toolResult).toContain("res1:");

      // nonZeroExitOnly, minDurationMs, subagentSessionId
      expect(store.querySteps({ sessionIds: ["qs-a"], nonZeroExitOnly: true }).totalCount).toBe(3);
      expect(store.querySteps({ sessionIds: ["qs-a"], minDurationMs: 600 }).steps.map((s) => s.stepIndex)).toEqual([
        4, 3,
      ]);
      expect(
        store.querySteps({ sessionIds: ["qs-a"], subagentSessionId: "qs-sub" }).steps.map((s) => s.stepIndex),
      ).toEqual([4]);
    } finally {
      store.close();
    }
  });

  it("supports groupBy for file, tool, session, and status without joining step_payloads", () => {
    const store = new SqliteHistoryStore(":memory:");
    try {
      store.saveSession(
        makeSession("gb-1"),
        [],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "execution",
            status: "ERROR",
            toolName: "t1",
            filePath: "a.ts",
            createdAt: 1000,
          },
          {
            stepIndex: 2,
            turnIndex: 1,
            stepOrder: 2,
            category: "execution",
            status: "DONE",
            toolName: "t1",
            filePath: "a.ts",
            createdAt: 2000,
          },
        ],
      );
      store.saveSession(
        makeSession("gb-2"),
        [],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "execution",
            status: "DONE",
            toolName: "t2",
            serverName: "srv",
            filePath: "b.ts",
            createdAt: 3000,
          },
        ],
      );

      const byFile = store.querySteps({ sessionIds: ["gb-1", "gb-2"], groupBy: "file" });
      expect(byFile.steps).toEqual([]);
      expect(byFile.totalCount).toBe(3);
      expect(byFile.groups).toEqual([
        { key: "a.ts", count: 2, errorCount: 1 },
        { key: "b.ts", count: 1, errorCount: 0 },
      ]);

      const byTool = store.querySteps({ sessionIds: ["gb-1", "gb-2"], groupBy: "tool" });
      expect(byTool.groups).toEqual([
        { key: "native::t1", count: 2, errorCount: 1 },
        { key: "srv::t2", count: 1, errorCount: 0 },
      ]);

      const bySession = store.querySteps({ sessionIds: ["gb-1", "gb-2"], groupBy: "session" });
      expect(bySession.groups).toEqual([
        { key: "gb-1", count: 2, errorCount: 1 },
        { key: "gb-2", count: 1, errorCount: 0 },
      ]);

      const byStatus = store.querySteps({ sessionIds: ["gb-1", "gb-2"], groupBy: "status" });
      expect(byStatus.groups).toEqual([
        { key: "DONE", count: 2, errorCount: 0 },
        { key: "ERROR", count: 1, errorCount: 1 },
      ]);
    } finally {
      store.close();
    }
  });

  it("handles >1,000 explicit sessionIds via json_each without SQLITE_MAX_VARIABLE_NUMBER errors", () => {
    const store = new SqliteHistoryStore(":memory:");
    try {
      store.saveSession(
        makeSession("big-hit"),
        [],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 1,
            category: "execution",
            status: "DONE",
            toolName: "ping",
            createdAt: 1000,
          },
        ],
      );
      const ids = Array.from({ length: 1200 }, (_, i) => `missing-sess-${i}`);
      ids.push("big-hit");
      const res = store.querySteps({ sessionIds: ids });
      expect(res.totalCount).toBe(1);
      expect(res.steps[0].sessionId).toBe("big-hit");
      expect(res.missingSessionIds).toHaveLength(1200);
    } finally {
      store.close();
    }
  });

  it("enforces DEFAULT_QUERY_STEPS_LIMIT, limit/offset normalization, selective payloadColumns decompression, and offset-past-end fallback", () => {
    const store = new SqliteHistoryStore(":memory:");
    try {
      const steps: StepData[] = Array.from({ length: 65 }, (_, i) => ({
        stepIndex: i + 1,
        turnIndex: 1,
        stepOrder: i + 1,
        category: "execution",
        status: "DONE",
        toolName: "read_file",
        toolArgs: longText(`args-${i}`),
        toolResult: longText(`result-${i}`),
        createdAt: 1000 + i * 10,
      }));
      store.saveSession(makeSession("page-sess"), [], steps);

      const decompressSpy = vi.spyOn(zlib, "zstdDecompressSync");

      // Default limit (50) with offset 10 over 65 rows
      const page = store.querySteps({
        sessionIds: ["page-sess"],
        offset: 10,
        includePayloads: true,
        payloadColumns: ["toolArgs"],
      });
      expect(page.steps).toHaveLength(DEFAULT_QUERY_STEPS_LIMIT);
      expect(page.totalCount).toBe(65);
      expect(page.hasMore).toBe(true);
      // Only 1 compressed column (toolArgs) per 50 returned rows -> exactly 50 decompressions
      expect(decompressSpy).toHaveBeenCalledTimes(50);
      expect(page.steps[0].category === "execution" && page.steps[0].toolArgs).toBeDefined();
      expect(page.steps[0].category === "execution" && page.steps[0].toolResult).toBeUndefined();

      // limit: 0 and limit: -1 short-circuit with zero decompressions
      decompressSpy.mockClear();
      const zero = store.querySteps({ sessionIds: ["page-sess"], limit: 0, includePayloads: true });
      expect(zero).toEqual({ steps: [], totalCount: 65, hasMore: true });
      const neg = store.querySteps({ sessionIds: ["page-sess"], limit: -1, includePayloads: true });
      expect(neg).toEqual({ steps: [], totalCount: 65, hasMore: true });
      expect(decompressSpy).not.toHaveBeenCalled();

      // limit: NaN falls back to DEFAULT_QUERY_STEPS_LIMIT
      const nanLimit = store.querySteps({ sessionIds: ["page-sess"], limit: Number.NaN, includePayloads: false });
      expect(nanLimit.steps).toHaveLength(DEFAULT_QUERY_STEPS_LIMIT);
      expect(nanLimit.totalCount).toBe(65);

      // offset normalization (-1, NaN, 1.9)
      expect(
        store.querySteps({ sessionIds: ["page-sess"], sortBy: "timeAsc", limit: 1, offset: -1, includePayloads: false })
          .steps[0].stepIndex,
      ).toBe(1);
      expect(
        store.querySteps({
          sessionIds: ["page-sess"],
          sortBy: "timeAsc",
          limit: 1,
          offset: Number.NaN,
          includePayloads: false,
        }).steps[0].stepIndex,
      ).toBe(1);
      expect(
        store.querySteps({
          sessionIds: ["page-sess"],
          sortBy: "timeAsc",
          limit: 1,
          offset: 1.9,
          includePayloads: false,
        }).steps[0].stepIndex,
      ).toBe(2);

      // offset past end triggers standalone COUNT fallback with exact totalCount and hasMore: false
      const pastEnd = store.querySteps({
        sessionIds: ["page-sess"],
        limit: 10,
        offset: 500,
        includePayloads: false,
      });
      expect(pastEnd).toEqual({ steps: [], totalCount: 65, hasMore: false });

      // includePayloads: false overrides payloadColumns; invalid payloadColumn throws RangeError
      decompressSpy.mockClear();
      const override = store.querySteps({
        sessionIds: ["page-sess"],
        limit: 2,
        includePayloads: false,
        payloadColumns: ["toolArgs", "toolResult"],
      });
      expect(override.steps).toHaveLength(2);
      expect(decompressSpy).not.toHaveBeenCalled();
      expect(() => store.querySteps({ sessionIds: ["page-sess"], payloadColumns: ["bogus" as never] })).toThrow(
        RangeError,
      );
    } finally {
      store.close();
    }
  });

  it("verifies EXPLAIN QUERY PLAN (pre- and post-ANALYZE) and single-statement execution for normal groupBy='none' pages", () => {
    const dbPath = path.join(tempDir, `eqp-${Date.now()}.db`);
    const store = new SqliteHistoryStore(dbPath);
    const rawDb = new DatabaseSync(dbPath);
    try {
      const steps: StepData[] = Array.from({ length: 40 }, (_, i) => ({
        stepIndex: i + 1,
        turnIndex: 1,
        stepOrder: i + 1,
        category: "execution",
        status: i % 5 === 0 ? "ERROR" : "DONE",
        toolName: "edit_file",
        errorMessage: i % 5 === 0 ? "err" : undefined,
        toolArgs: longText(`a-${i}`),
        createdAt: 1000 + i * 10,
      }));
      store.saveSession(makeSession("eqp-s"), [], steps);

      // Count prepared statements during normal non-empty groupBy='none' page
      const dbRef = (store as unknown as { db: DatabaseSync }).db;
      const prepareSpy = vi.spyOn(dbRef, "prepare");
      const page = store.querySteps({ sessionIds: ["eqp-s"], limit: 5, offset: 0, includePayloads: true });
      expect(page.steps).toHaveLength(5);
      expect(page.totalCount).toBe(40);
      expect(page.hasMore).toBe(true);
      const stepQueries = prepareSpy.mock.calls.filter(([sql]) => sql.includes("filtered_ids"));
      expect(stepQueries).toHaveLength(1);
      const countFallbacks = prepareSpy.mock.calls.filter(
        ([sql]) => sql.includes("SELECT COUNT(*) AS cnt") && sql.includes("transcript_steps"),
      );
      expect(countFallbacks).toHaveLength(0);

      const pageSql = stepQueries[0][0];
      const params = [JSON.stringify(["eqp-s"]), 5, 0];

      const assertPagePlan = () => {
        const rows = rawDb.prepare(`EXPLAIN QUERY PLAN ${pageSql}`).all(...params) as Array<{ detail: string }>;
        const details = rows.map((r) => r.detail);
        const pagedIdx = details.findIndex((d) => d.includes("SCAN pid"));
        const stPkIdx = details.findIndex((d) => d.includes("SEARCH st USING INTEGER PRIMARY KEY"));
        const spPkIdx = details.findIndex((d) => d.includes("SEARCH sp USING INTEGER PRIMARY KEY"));
        expect(pagedIdx).toBeGreaterThanOrEqual(0);
        expect(stPkIdx).toBeGreaterThan(pagedIdx);
        expect(spPkIdx).toBeGreaterThan(stPkIdx);
      };

      const groupSql = `
        WITH target_sessions AS MATERIALIZED (
          SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(?) WHERE type = 'text')
        )
        SELECT st.status AS group_key, COUNT(*) AS cnt, SUM(CASE WHEN st.status = 'ERROR' THEN 1 ELSE 0 END) AS err_cnt
        FROM transcript_steps st
        WHERE st.session_id IN (SELECT id FROM target_sessions) AND st.is_undone = 0
        GROUP BY group_key
        ORDER BY cnt DESC, group_key ASC
      `;
      const assertGroupPlan = () => {
        const rows = rawDb.prepare(`EXPLAIN QUERY PLAN ${groupSql}`).all(JSON.stringify(["eqp-s"])) as Array<{
          detail: string;
        }>;
        const details = rows.map((r) => r.detail);
        expect(details.some((d) => d.includes("step_payloads") || /\bsp\b/.test(d))).toBe(false);
      };

      assertPagePlan();
      assertGroupPlan();
      rawDb.exec("ANALYZE;");
      assertPagePlan();
      assertGroupPlan();
    } finally {
      rawDb.close();
      store.close();
    }
  });
});
