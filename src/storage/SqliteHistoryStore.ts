import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import {
  type ArtifactDescriptor,
  type PerToolStat,
  SAFE_SESSION_ID_RE,
  type SessionData,
  type SessionLifecycle,
  type SessionRelationshipNode,
  type SessionRelationshipResult,
  type StepData,
  type ThrashingTool,
  type ToolUsageReport,
  type TurnData,
} from "../adapters/types.js";
import { logger } from "../logger.js";
import {
  applySqliteTurnFilters,
  buildNormalizedPathLikeClause,
  buildStepFilterClauses,
  escapeLikePattern,
  hasTurnSqlFilters,
  resolveTimeRange,
  sanitizeFts5Query,
} from "./filters.js";
import { computeTurnTextHash, initDatabaseSchema } from "./migrations.js";
import { decodePayload, encodePayload } from "./payload-codec.js";
import { closeDatabase, openDatabase } from "./pragmas.js";
import {
  type FTSSearchResult,
  type GetSessionRelationshipOptions,
  type GetStepsOptions,
  type GetTurnsOptions,
  type HistoryStore,
  type HydratedTurnRow,
  type IndexHealth,
  type ListProjectsOptions,
  type ListSessionsOptions,
  type ListSessionsResult,
  type ProjectSummary,
  type QueryStepRow,
  type QueryStepsGroup,
  type QueryStepsOptions,
  type QueryStepsResult,
  type SearchHistoryFilter,
  type SessionIdCandidate,
  type SessionIdResolution,
  type SessionSaveBatchItem,
  type SqliteHistoryStoreOptions,
  type StepPayloadColumn,
  type ToolUsageStatsOptions,
  type TurnEmbeddingMeta,
  turnEmbeddingKey,
  type VectorInput,
  type VectorSearchResult,
} from "./types.js";
import {
  DEFAULT_EMBEDDING_DIMENSION,
  decodeVectorBlob,
  encodeVectorBlob,
  VectorIndex,
  type VectorIndexMode,
} from "./vector-index.js";

export const DEFAULT_QUERY_STEPS_LIMIT = 50;

const STEP_PAYLOAD_COLUMN_SQL: Record<StepPayloadColumn, string> = {
  content: "sp.content_z",
  thinking: "sp.thinking_z",
  toolArgs: "sp.tool_args_z",
  toolResult: "sp.tool_result_z",
};

const QUERY_STEPS_SORT_SQL: Record<
  "timeDesc" | "timeAsc" | "durationDesc",
  { sortExpr: string; direction: "ASC" | "DESC" }
> = {
  timeDesc: { sortExpr: "st.created_at", direction: "DESC" },
  timeAsc: { sortExpr: "st.created_at", direction: "ASC" },
  durationDesc: { sortExpr: "COALESCE(st.tool_duration_ms, -1)", direction: "DESC" },
};

const QUERY_STEPS_GROUP_SQL: Record<"file" | "tool" | "session" | "status", string> = {
  file: "COALESCE(st.file_path, '(none)')",
  tool: "COALESCE(st.server_name, 'native') || '::' || COALESCE(st.tool_name, 'unknown')",
  session: "st.session_id",
  status: "st.status",
};

function buildStepPayloadSelectSql(includePayloads?: boolean, payloadColumns?: readonly StepPayloadColumn[]): string {
  if (includePayloads === false) {
    return "SELECT st.*, sp.error_message";
  }
  if (payloadColumns !== undefined) {
    const seen = new Set<string>();
    const cols: string[] = [];
    for (const col of payloadColumns) {
      if (!Object.hasOwn(STEP_PAYLOAD_COLUMN_SQL, col)) {
        throw new RangeError(`Unsupported payloadColumn: ${String(col)}`);
      }
      if (!seen.has(col)) {
        seen.add(col);
        cols.push(STEP_PAYLOAD_COLUMN_SQL[col]);
      }
    }
    return cols.length > 0 ? `SELECT st.*, sp.error_message, ${cols.join(", ")}` : "SELECT st.*, sp.error_message";
  }
  return "SELECT st.*, sp.error_message, sp.content_z, sp.thinking_z, sp.tool_args_z, sp.tool_result_z";
}

function validateStepRangeOptions(options: { stepIndex?: number; startStep?: number; endStep?: number }): void {
  for (const [name, value] of [
    ["stepIndex", options.stepIndex],
    ["startStep", options.startStep],
    ["endStep", options.endStep],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError(`Invalid ${name}: expected non-negative safe integer, got ${String(value)}`);
    }
  }
  if (options.startStep !== undefined && options.endStep !== undefined && options.startStep > options.endStep) {
    throw new RangeError(
      `Invalid step range: startStep (${options.startStep}) must be <= endStep (${options.endStep})`,
    );
  }
}

function normalizePositiveLimit(value: number): number {
  return Number.isFinite(value) ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : 0;
}

export function normalizeTurnVector(vector: Float32Array | number[]): Buffer {
  return encodeVectorBlob(vector, DEFAULT_EMBEDDING_DIMENSION);
}

export function normalizeQueryVector(queryVector: Float32Array | Buffer | number[]): Float32Array {
  let floatVec: Float32Array;
  if (queryVector instanceof Float32Array) {
    floatVec = queryVector;
  } else if (Buffer.isBuffer(queryVector)) {
    const decoded = decodeVectorBlob(queryVector, DEFAULT_EMBEDDING_DIMENSION);
    if (!decoded) {
      throw new RangeError(
        `Invalid query vector byte length: expected ${DEFAULT_EMBEDDING_DIMENSION * 4}, received ${queryVector.byteLength}`,
      );
    }
    floatVec = decoded;
  } else {
    floatVec = new Float32Array(queryVector);
  }

  if (floatVec.length > DEFAULT_EMBEDDING_DIMENSION) {
    throw new RangeError(`Vector dimension ${floatVec.length} exceeds expected ${DEFAULT_EMBEDDING_DIMENSION}`);
  }
  if (floatVec.length === DEFAULT_EMBEDDING_DIMENSION) {
    return floatVec;
  }
  const padded = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
  padded.set(floatVec);
  return padded;
}

function decodeStepPayloadColumn(
  row: { session_id: string; turn_index: number; step_order: number },
  column: "content_z" | "thinking_z" | "tool_args_z" | "tool_result_z",
  value: Uint8Array | Buffer | null | undefined,
): string | undefined {
  try {
    return decodePayload(value) ?? undefined;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to decode step_payloads.${column} (session_id=${row.session_id}, turn_index=${row.turn_index}, step_order=${row.step_order}): ${detail}`,
      { cause: err },
    );
  }
}

export function toSessionLifecycle(
  status: string | null | undefined,
  hasTurnCompletion?: number | boolean | null,
  lastStepIndex?: number | null,
  lastToolExecuted?: string | null,
): SessionLifecycle {
  const stepIndex = lastStepIndex ?? undefined;
  const toolExecuted = lastToolExecuted ?? undefined;
  if (status === "interrupted_mid_turn" || status === "in_flight" || status === "orphaned") {
    return { status, hasTurnCompletion: false, lastStepIndex: stepIndex, lastToolExecuted: toolExecuted };
  }
  if (hasTurnCompletion === false || hasTurnCompletion === 0) {
    return {
      status: "interrupted_mid_turn",
      hasTurnCompletion: false,
      lastStepIndex: stepIndex,
      lastToolExecuted: toolExecuted,
    };
  }
  return { status: "completed", hasTurnCompletion: true, lastStepIndex: stepIndex, lastToolExecuted: toolExecuted };
}

export function mapRowToStepData(r: any): StepData {
  const base = {
    stepIndex: r.step_index,
    turnIndex: r.turn_index,
    stepOrder: r.step_order,
    type: r.type ?? undefined,
    status: r.status,
    createdAt: r.created_at,
    isUndone: r.is_undone === 1,
    inputTokens: r.input_tokens ?? undefined,
    cacheReadTokens: r.cache_read_tokens ?? undefined,
    cacheWriteTokens: r.cache_write_tokens ?? undefined,
    contextTokens: r.context_tokens ?? undefined,
    thinkingTokens: r.thinking_tokens ?? undefined,
    outputTokens: r.output_tokens ?? undefined,
    tokenSource: (r.token_source as StepData["tokenSource"]) ?? undefined,
  };
  const content = decodeStepPayloadColumn(r, "content_z", r.content_z);
  const thinking = decodeStepPayloadColumn(r, "thinking_z", r.thinking_z);
  const toolArgs = decodeStepPayloadColumn(r, "tool_args_z", r.tool_args_z);
  const toolResult = decodeStepPayloadColumn(r, "tool_result_z", r.tool_result_z);
  const hasDialogueFields = content !== undefined || thinking !== undefined;
  const hasExecutionFields =
    r.kind != null ||
    r.tool_name != null ||
    r.server_name != null ||
    r.file_path != null ||
    r.exit_code != null ||
    r.error_message != null ||
    toolArgs !== undefined ||
    toolResult !== undefined ||
    r.tool_duration_ms != null ||
    r.subagent_session_id != null;
  if (r.category === "user" || r.category === "system") {
    return { ...base, category: r.category, content };
  }
  if (r.category === "agent" && !hasExecutionFields) {
    return { ...base, category: "agent", content, thinking };
  }
  if (r.category === "execution" && !hasDialogueFields) {
    return {
      ...base,
      category: "execution",
      kind: r.kind ?? undefined,
      toolName: r.tool_name ?? undefined,
      serverName: r.server_name ?? undefined,
      filePath: r.file_path ?? undefined,
      exitCode: r.exit_code ?? undefined,
      errorMessage: r.error_message ?? undefined,
      toolArgs,
      toolResult,
      toolDurationMs: r.tool_duration_ms ?? undefined,
      subagentSessionId: r.subagent_session_id ?? undefined,
    };
  }
  return {
    ...base,
    category: undefined,
    kind: r.kind ?? undefined,
    content,
    thinking,
    toolName: r.tool_name ?? undefined,
    serverName: r.server_name ?? undefined,
    filePath: r.file_path ?? undefined,
    exitCode: r.exit_code ?? undefined,
    errorMessage: r.error_message ?? undefined,
    toolArgs,
    toolResult,
    toolDurationMs: r.tool_duration_ms ?? undefined,
    subagentSessionId: r.subagent_session_id ?? undefined,
  };
}

const LIST_SESSIONS_TIME_FIELD_SQL: Record<"active" | "created", string> = {
  active: "s.last_active_at",
  created: "s.created_at",
};

const LIST_SESSIONS_SORT_SQL: Record<"active" | "created" | "tokens" | "turns" | "steps" | "errors", string> = {
  active: "s.last_active_at DESC",
  created: "s.created_at DESC",
  tokens: "s.total_tokens DESC, s.last_active_at DESC",
  turns: "s.total_turns DESC, s.last_active_at DESC",
  steps: "s.total_steps DESC, s.last_active_at DESC",
  errors: "s.error_count DESC, s.last_active_at DESC",
};

const LIST_PROJECTS_SORT_SQL: Record<"active" | "sessions" | "tokens" | "errors" | "path", string> = {
  active: "last_active_at DESC",
  sessions: "session_count DESC, last_active_at DESC",
  tokens: "total_tokens DESC, last_active_at DESC",
  errors: "error_session_count DESC, last_active_at DESC",
  path: "project_path ASC",
};

function normalizeSessionIds(sessionIds?: readonly string[]): string[] {
  if (!sessionIds) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of sessionIds) {
    if (typeof raw === "string" && raw.length > 0 && !seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function buildListSessionsWhereSql(
  options: ListSessionsOptions = {},
  resolvedProjectPath?: string,
): { whereSql: string; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (options.sessionIds !== undefined) {
    const dedupedIds = normalizeSessionIds(options.sessionIds);
    if (dedupedIds.length === 0) {
      where.push("1 = 0");
    } else {
      where.push("s.id IN (SELECT value FROM json_each(?) WHERE type = 'text')");
      params.push(JSON.stringify(dedupedIds));
    }
  }

  if (options.adapter !== undefined) {
    where.push("s.adapter = ?");
    params.push(options.adapter);
  }

  if (options.parentId !== undefined) {
    if (options.parentId === "root" || options.parentId === "null") {
      where.push("s.parent_id IS NULL");
    } else {
      where.push("s.parent_id = ?");
      params.push(options.parentId);
    }
  }

  if (options.rootId !== undefined) {
    where.push("s.root_id = ?");
    params.push(options.rootId);
  }

  if (options.onlySubagents === true) {
    where.push("s.parent_id IS NOT NULL");
  }

  if (options.lifecycleStatus !== undefined) {
    where.push("s.lifecycle_status = ?");
    params.push(options.lifecycleStatus);
  }

  if (options.role !== undefined) {
    where.push("s.role = ?");
    params.push(options.role);
  }

  if (resolvedProjectPath !== undefined) {
    const { clause, param } = buildNormalizedPathLikeClause("s.project_path", resolvedProjectPath);
    where.push(clause);
    params.push(param);
  }

  if (options.hasErrors === true) {
    where.push("s.error_count > 0");
  } else if (options.hasErrors === false) {
    where.push("s.error_count = 0");
  }

  if (options.filePath !== undefined) {
    const { clause: jeClause, param: jeParam } = buildNormalizedPathLikeClause("je.value", options.filePath);
    const { clause: stClause, param: stParam } = buildNormalizedPathLikeClause("st.file_path", options.filePath);
    where.push(`(
      EXISTS (
        SELECT 1 FROM json_each(
          CASE
            WHEN s.files_touched IS NOT NULL
              AND json_valid(s.files_touched)
              AND json_type(s.files_touched) = 'array'
            THEN s.files_touched
            ELSE '[]'
          END
        ) je
        WHERE je.type = 'text'
          AND ${jeClause}
      )
      OR EXISTS (
        SELECT 1 FROM transcript_steps st
        WHERE st.session_id = s.id
          AND ${stClause}
      )
    )`);
    params.push(jeParam, stParam);
  }

  if (options.timeRange !== undefined) {
    const timeField = options.timeField ?? "active";
    if (!Object.hasOwn(LIST_SESSIONS_TIME_FIELD_SQL, timeField)) {
      throw new RangeError(`Unsupported listSessions timeField: ${String(timeField)}`);
    }
    const timeCol = LIST_SESSIONS_TIME_FIELD_SQL[timeField];
    const range = resolveTimeRange(options.timeRange);
    if (range) {
      if (range.start !== null) {
        where.push(`${timeCol} >= ?`);
        params.push(range.start);
      }
      if (range.end !== null) {
        where.push(`${timeCol} <= ?`);
        params.push(range.end);
      }
    }
  }

  return {
    whereSql: where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "",
    params,
  };
}

export function buildListSessionsSql(
  options: ListSessionsOptions = {},
  resolvedProjectPath?: string,
): { sql: string; params: (string | number)[] } {
  const { whereSql, params } = buildListSessionsWhereSql(options, resolvedProjectPath);
  let sql = `SELECT s.* FROM sessions s${whereSql}`;

  const sortBy = options.sortBy ?? "active";
  if (!Object.hasOwn(LIST_SESSIONS_SORT_SQL, sortBy)) {
    throw new RangeError(`Unsupported listSessions sortBy: ${String(sortBy)}`);
  }
  sql += ` ORDER BY ${LIST_SESSIONS_SORT_SQL[sortBy]}`;

  let limit: number | undefined;
  if (typeof options.limit === "number" && Number.isFinite(options.limit)) {
    limit = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(options.limit)));
  } else if (options.offset !== undefined) {
    limit = 10;
  }

  const offset =
    typeof options.offset === "number" && Number.isFinite(options.offset)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(options.offset)))
      : undefined;

  if (limit !== undefined) {
    sql += " LIMIT ?";
    params.push(limit);
  }

  if (offset !== undefined) {
    sql += " OFFSET ?";
    params.push(offset);
  }

  return { sql, params };
}

const TOOL_USAGE_SORT_MAP: Record<
  "calls" | "errors" | "failureRate" | "avgDuration" | "maxDuration",
  (a: PerToolStat, b: PerToolStat) => number
> = {
  calls: (a, b) => b.totalCalls - a.totalCalls || a.toolName.localeCompare(b.toolName),
  errors: (a, b) => b.errorCount - a.errorCount || b.totalCalls - a.totalCalls,
  failureRate: (a, b) => b.failureRate - a.failureRate || b.totalCalls - a.totalCalls,
  avgDuration: (a, b) => b.avgDurationMs - a.avgDurationMs || b.totalCalls - a.totalCalls,
  maxDuration: (a, b) => (b.maxDurationMs ?? -1) - (a.maxDurationMs ?? -1) || b.totalCalls - a.totalCalls,
};

export function buildToolUsageStatsSql(sessionSubquery: string, toolFilterSql = ""): string {
  return `
      SELECT
        COALESCE(st.server_name, 'native') AS server_name,
        COALESCE(st.tool_name, 'unknown') AS tool_name,
        COUNT(*) AS total_calls,
        SUM(CASE WHEN st.status = 'ERROR' THEN 1 ELSE 0 END) AS error_count,
        SUM(CASE WHEN st.status = 'DONE' THEN 1 ELSE 0 END) AS success_count,
        SUM(CASE WHEN st.status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
        CASE
          WHEN COUNT(*) > 0 THEN ROUND(SUM(CASE WHEN st.status = 'ERROR' THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 1)
          ELSE 0.0
        END AS failure_rate,
        ROUND(COALESCE(AVG(st.tool_duration_ms), 0), 1) AS avg_duration_ms,
        MAX(st.tool_duration_ms) AS max_duration_ms,
        COUNT(DISTINCT st.session_id) AS distinct_sessions
      FROM transcript_steps st INDEXED BY idx_steps_exec_stats
      WHERE st.session_id IN (${sessionSubquery})
        AND st.category = 'execution'
        AND st.is_undone = 0
        AND st.tool_name IS NOT NULL${toolFilterSql}
      GROUP BY COALESCE(st.server_name, 'native'), COALESCE(st.tool_name, 'unknown')
      ORDER BY total_calls DESC
    `;
}

export function buildThrashStatsSql(sessionSubquery: string, toolFilterSql = ""): string {
  return `
    WITH target_sessions AS MATERIALIZED (
      ${sessionSubquery}
    ),
    candidate_err_tools AS MATERIALIZED (
      SELECT
        st.session_id,
        st.turn_index,
        COALESCE(st.server_name, 'native') AS server_name,
        st.tool_name
      FROM transcript_steps st INDEXED BY idx_steps_exec_err
      WHERE st.session_id IN (SELECT id FROM target_sessions)
        AND st.category = 'execution'
        AND st.status = 'ERROR'
        AND st.is_undone = 0
        AND st.tool_name IS NOT NULL${toolFilterSql}
      GROUP BY st.session_id, st.turn_index, COALESCE(st.server_name, 'native'), st.tool_name
      HAVING COUNT(*) >= ?
    ),
    ordered_exec AS (
      SELECT
        st.id,
        st.session_id,
        st.turn_index,
        st.step_order,
        COALESCE(st.server_name, 'native') AS server_name,
        st.tool_name,
        st.status,
        ROW_NUMBER() OVER (
          PARTITION BY st.session_id, st.turn_index, COALESCE(st.server_name, 'native'), st.tool_name
          ORDER BY st.step_order, st.id
        ) - ROW_NUMBER() OVER (
          PARTITION BY st.session_id, st.turn_index, COALESCE(st.server_name, 'native'), st.tool_name, st.status
          ORDER BY st.step_order, st.id
        ) AS grp
      FROM candidate_err_tools c
      CROSS JOIN transcript_steps st INDEXED BY idx_steps_session_turn
      WHERE st.session_id = c.session_id
        AND st.turn_index = c.turn_index
        AND COALESCE(st.server_name, 'native') = c.server_name
        AND st.tool_name = c.tool_name
        AND st.category = 'execution'
        AND st.is_undone = 0
        AND st.tool_name IS NOT NULL
    ),
    qualifying_runs AS (
      SELECT
        o.session_id,
        o.turn_index,
        o.server_name,
        o.tool_name,
        o.grp,
        COUNT(*) AS run_len
      FROM ordered_exec o
      WHERE o.status = 'ERROR'
      GROUP BY o.session_id, o.turn_index, o.server_name, o.tool_name, o.grp
      HAVING COUNT(*) >= ?
    ),
    latest_errors AS (
      SELECT
        o.session_id,
        o.turn_index,
        o.server_name,
        o.tool_name,
        sp.error_message,
        ROW_NUMBER() OVER (
          PARTITION BY o.session_id, o.turn_index, o.server_name, o.tool_name
          ORDER BY o.step_order DESC, o.id DESC
        ) AS rn
      FROM ordered_exec o
      INNER JOIN qualifying_runs q
        ON q.session_id = o.session_id
       AND q.turn_index = o.turn_index
       AND q.server_name = o.server_name
       AND q.tool_name = o.tool_name
       AND q.grp = o.grp
      CROSS JOIN step_payloads sp ON sp.step_id = o.id
      WHERE o.status = 'ERROR'
        AND sp.error_message IS NOT NULL
        AND sp.error_message != ''
    ),
    run_summary AS (
      SELECT
        session_id,
        turn_index,
        server_name,
        tool_name,
        MAX(run_len) AS consecutive_failures
      FROM qualifying_runs
      GROUP BY session_id, turn_index, server_name, tool_name
    )
    SELECT
      r.session_id,
      r.turn_index,
      r.tool_name,
      r.server_name,
      r.consecutive_failures,
      le.error_message AS sample_error
    FROM run_summary r
    LEFT JOIN latest_errors le
      ON le.session_id = r.session_id
     AND le.turn_index = r.turn_index
     AND le.server_name = r.server_name
     AND le.tool_name = r.tool_name
     AND le.rn = 1
    ORDER BY r.consecutive_failures DESC
  `;
}

export const SESSION_CHILDREN_CTE_SQL = `
  WITH RECURSIVE children_cte(id, parent_id, depth, path) AS MATERIALIZED (
    SELECT id, parent_id, 1, ',' || ?1 || ',' || id || ',' FROM sessions WHERE parent_id = ?1 AND id != ?1
    UNION ALL
    SELECT s.id, s.parent_id, c.depth + 1, c.path || s.id || ','
    FROM sessions s
    JOIN children_cte c ON s.parent_id = c.id
    WHERE c.depth < ?2 AND INSTR(c.path, ',' || s.id || ',') = 0
  )
  SELECT s.*, c.depth as tree_depth
  FROM children_cte c
  CROSS JOIN sessions s ON s.id = c.id
  ORDER BY c.depth ASC, s.created_at ASC
`;

export const SESSION_ANCESTORS_CTE_SQL = `
  WITH RECURSIVE ancestors_cte(id, parent_id, depth, path) AS MATERIALIZED (
    SELECT id, parent_id, 1, ',' || ?2 || ',' || id || ',' FROM sessions WHERE id = ?1
    UNION ALL
    SELECT s.id, s.parent_id, a.depth + 1, a.path || s.id || ','
    FROM sessions s
    JOIN ancestors_cte a ON s.id = a.parent_id
    WHERE a.depth < 10 AND INSTR(a.path, ',' || s.id || ',') = 0
  )
  SELECT s.*, a.depth as tree_depth
  FROM ancestors_cte a
  CROSS JOIN sessions s ON s.id = a.id
  WHERE s.id != ?2
  ORDER BY a.depth DESC
`;

export function buildToolUsageReport(
  tools: PerToolStat[],
  thrashingTools: ThrashingTool[],
  totalCalls: number,
  totalErrors: number,
): ToolUsageReport {
  const overallFailureRate = totalCalls > 0 ? Math.round((totalErrors * 1000.0) / totalCalls) / 10.0 : 0.0;

  return {
    summary: {
      totalTools: tools.length,
      totalCalls,
      totalErrors,
      overallFailureRate,
    },
    tools,
    thrashingTools,
  };
}

export class SqliteHistoryStore implements HistoryStore {
  private readonly db: DatabaseSync;
  private readonly vectorIndex: VectorIndex;
  private vectorEpoch = 0;
  private closed = false;
  private readonly stmtSelectExistingSession: StatementSync;
  private readonly stmtSelectSessionCreatedAt: StatementSync;
  private readonly stmtSelectParentSession: StatementSync;
  private readonly stmtInsertParentRootStub: StatementSync;
  private readonly stmtUpsertSession: StatementSync;
  private readonly stmtInsertChildStub: StatementSync;
  private readonly stmtUpdateChildLink: StatementSync;
  private readonly stmtCountDirectChildren: StatementSync;
  private readonly stmtCascadeDescendants: StatementSync;
  private readonly stmtDeleteTurns: StatementSync;
  private readonly stmtInsertTurn: StatementSync;
  private readonly stmtInsertEmbedding: StatementSync;
  private readonly stmtDeleteSteps: StatementSync;
  private readonly stmtInsertStep: StatementSync;
  private readonly stmtInsertStepPayload: StatementSync;
  private readonly stmtGetSessionById: StatementSync;
  private readonly stmtGetTurnEmbeddingsMeta: StatementSync;

  constructor(dbPath: string, options?: SqliteHistoryStoreOptions) {
    this.vectorIndex = new VectorIndex({ sq8Threshold: options?.sq8Threshold });
    const db = openDatabase(dbPath, options);
    try {
      initDatabaseSchema(db);
      this.db = db;
      this.stmtSelectExistingSession = db.prepare(
        "SELECT parent_id, root_id, depth, title, error_count, total_turns, total_steps FROM sessions WHERE id = ?",
      );
      this.stmtSelectSessionCreatedAt = db.prepare("SELECT created_at FROM sessions WHERE id = ?");
      this.stmtSelectParentSession = db.prepare("SELECT id, root_id, depth FROM sessions WHERE id = ?");
      this.stmtInsertParentRootStub = db.prepare(`
        INSERT OR IGNORE INTO sessions (id, adapter, title, created_at, last_active_at, first_prompt)
        VALUES (?, ?, 'Unknown Session', ?, ?, '')
      `);
      this.stmtUpsertSession = db.prepare(`
        INSERT INTO sessions (
          id, adapter, title, role, project_path, created_at, last_active_at,
          parent_id, root_id, depth, total_turns, total_steps, total_tokens, error_count,
          artifacts, files_touched, first_prompt, metadata, log_mtime, log_size,
          lifecycle_status, has_turn_completion, last_step_index, last_tool_executed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          adapter = excluded.adapter,
          title = CASE
            WHEN excluded.title NOT LIKE 'Session %' AND excluded.title NOT LIKE 'Untitled%' AND excluded.title NOT LIKE 'Unknown%' AND excluded.title != ''
            THEN excluded.title
            WHEN title NOT LIKE 'Session %' AND title NOT LIKE 'Untitled%' AND title NOT LIKE 'Unknown%' AND title != ''
            THEN title
            ELSE excluded.title
          END,
          role = COALESCE(excluded.role, role),
          project_path = COALESCE(excluded.project_path, project_path),
          created_at = excluded.created_at,
          last_active_at = excluded.last_active_at,
          parent_id = COALESCE(excluded.parent_id, parent_id),
          root_id = COALESCE(excluded.root_id, root_id),
          depth = excluded.depth,
          total_turns = excluded.total_turns,
          total_steps = excluded.total_steps,
          total_tokens = excluded.total_tokens,
          error_count = excluded.error_count,
          artifacts = CASE
            WHEN excluded.artifacts IS NOT NULL AND excluded.artifacts != '[]'
            THEN excluded.artifacts
            ELSE artifacts
          END,
          files_touched = CASE
            WHEN excluded.files_touched IS NOT NULL AND excluded.files_touched != '[]'
            THEN excluded.files_touched
            ELSE files_touched
          END,
          first_prompt = CASE
            WHEN excluded.first_prompt IS NOT NULL AND excluded.first_prompt != ''
            THEN excluded.first_prompt
            ELSE first_prompt
          END,
          metadata = CASE
            WHEN excluded.metadata IS NOT NULL AND excluded.metadata != '{}'
            THEN excluded.metadata
            ELSE metadata
          END,
          log_mtime = excluded.log_mtime,
          log_size = excluded.log_size,
          lifecycle_status = excluded.lifecycle_status,
          has_turn_completion = excluded.has_turn_completion,
          last_step_index = excluded.last_step_index,
          last_tool_executed = excluded.last_tool_executed;
      `);
      this.stmtInsertChildStub = db.prepare(`
        INSERT OR IGNORE INTO sessions (id, adapter, title, created_at, last_active_at, first_prompt, parent_id, root_id, depth)
        VALUES (?, ?, 'Unknown Subagent', ?, ?, '', ?, ?, ?)
      `);
      this.stmtUpdateChildLink = db.prepare(`
        UPDATE sessions
        SET parent_id = ?,
            root_id = ?,
            depth = CASE WHEN depth = 0 AND ? > 0 THEN ? ELSE depth END
        WHERE id = ? AND parent_id IS NULL AND (created_at >= ? OR created_at IS NULL)
      `);
      this.stmtCountDirectChildren = db.prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE parent_id = ? AND id != ?");
      this.stmtCascadeDescendants = db.prepare(`
        WITH RECURSIVE descendants(id, new_root, new_depth, path) AS (
          SELECT id, ?, ? + 1, ',' || ? || ',' || id || ','
          FROM sessions
          WHERE parent_id = ? AND id != ?
          UNION ALL
          SELECT s.id, d.new_root, d.new_depth + 1, d.path || s.id || ','
          FROM sessions s
          JOIN descendants d ON s.parent_id = d.id
          WHERE d.new_depth < 20 AND INSTR(d.path, ',' || s.id || ',') = 0
        )
        UPDATE sessions
        SET root_id = (SELECT new_root FROM descendants WHERE descendants.id = sessions.id),
            depth = (SELECT new_depth FROM descendants WHERE descendants.id = sessions.id)
        WHERE id IN (SELECT id FROM descendants);
      `);
      this.stmtDeleteTurns = db.prepare("DELETE FROM transcript_turns WHERE session_id = ?");
      this.stmtInsertTurn = db.prepare(`
        INSERT INTO transcript_turns (
          session_id, turn_index, user_prompt, assistant_response,
          input_tokens, output_tokens, thinking_tokens,
          tool_count, error_count, duration_ms, is_undone, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.stmtInsertEmbedding = db.prepare(`
        INSERT INTO turn_embeddings (turn_id, model, dim, text_hash, vector)
        VALUES (?, ?, ?, ?, ?)
      `);
      this.stmtDeleteSteps = db.prepare("DELETE FROM transcript_steps WHERE session_id = ?");
      this.stmtInsertStep = db.prepare(`
        INSERT INTO transcript_steps (
          session_id, turn_index, step_index, step_order, category, type, kind,
          status, tool_name, server_name, file_path,
          exit_code, tool_duration_ms, subagent_session_id, created_at, is_undone,
          input_tokens, cache_read_tokens, cache_write_tokens, context_tokens,
          thinking_tokens, output_tokens, token_source
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.stmtInsertStepPayload = db.prepare(`
        INSERT INTO step_payloads (
          step_id, error_message, content_z, thinking_z, tool_args_z, tool_result_z
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      this.stmtGetSessionById = db.prepare("SELECT * FROM sessions WHERE id = ?");
      this.stmtGetTurnEmbeddingsMeta = db.prepare(`
        SELECT t.turn_index, t.is_undone, te.text_hash, te.model, te.dim, te.vector
        FROM transcript_turns t
        INNER JOIN turn_embeddings te ON te.turn_id = t.id
        WHERE t.session_id = ?
        ORDER BY t.turn_index ASC, t.is_undone ASC
      `);
    } catch (err) {
      try {
        db.close();
      } catch {}
      throw err;
    }
  }

  get vectorIndexMode(): VectorIndexMode {
    return this.vectorIndex.mode;
  }

  saveSession(session: SessionData, turns?: TurnData[], steps?: StepData[]): void {
    this.saveSessions([{ session, turns, steps }]);
  }

  saveSessions(items: readonly SessionSaveBatchItem[]): void {
    if (items.length === 0) {
      return;
    }
    const db = this.db;
    let vectorsModified = false;
    db.exec("BEGIN IMMEDIATE;");
    try {
      for (const item of items) {
        if (this.saveSessionInTx(item.session, item.turns, item.steps)) {
          vectorsModified = true;
        }
      }
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
    if (vectorsModified) {
      this.vectorEpoch += 1;
    }
  }

  private saveSessionInTx(session: SessionData, turns?: TurnData[], steps?: StepData[]): boolean {
    let vectorsModified = false;
    const safeSteps = steps || session.steps || [];
    const artifactsJson = session.artifacts && session.artifacts.length > 0 ? JSON.stringify(session.artifacts) : null;
    const filesTouchedJson =
      session.filesTouched && session.filesTouched.length > 0 ? JSON.stringify(session.filesTouched) : null;
    const metadataJson =
      session.metadata && Object.keys(session.metadata).length > 0 ? JSON.stringify(session.metadata) : null;

    const existing = this.stmtSelectExistingSession.get(session.id) as any;
    let effectiveParentId = session.parentId || null;
    if (!effectiveParentId && existing?.parent_id) {
      const pCheck = this.stmtSelectSessionCreatedAt.get(existing.parent_id) as any;
      if (pCheck && pCheck.created_at <= (session.createdAt ?? Date.now())) {
        effectiveParentId = existing.parent_id;
      }
    }
    if (effectiveParentId === session.id || session.rootId === session.id) {
      effectiveParentId = null;
    }

    let parentRow: any;
    if (effectiveParentId) {
      parentRow = this.stmtSelectParentSession.get(effectiveParentId) as any;
    }

    let resolvedDepth = session.depth && session.depth > 0 ? session.depth : 0;
    if (!resolvedDepth) {
      resolvedDepth = parentRow ? (parentRow.depth ?? 0) + 1 : (existing?.depth ?? 0);
    }
    const resolvedRootId =
      session.rootId || parentRow?.root_id || parentRow?.id || effectiveParentId || existing?.root_id || null;

    // 1. Pre-insert stub records for parent and root before primary upsert
    if (effectiveParentId) {
      this.stmtInsertParentRootStub.run(
        effectiveParentId,
        session.adapter || "unknown",
        session.createdAt || Date.now(),
        session.lastActiveAt || Date.now(),
      );
    }
    if (resolvedRootId && resolvedRootId !== effectiveParentId && resolvedRootId !== session.id) {
      this.stmtInsertParentRootStub.run(
        resolvedRootId,
        session.adapter || "unknown",
        session.createdAt || Date.now(),
        session.lastActiveAt || Date.now(),
      );
    }

    let maxStepTs = -Infinity;
    for (let i = 0; i < safeSteps.length; i++) {
      const ts = safeSteps[i].createdAt;
      if (ts !== undefined && ts > maxStepTs) {
        maxStepTs = ts;
      }
    }
    const lastActiveAt =
      maxStepTs !== -Infinity ? maxStepTs : (session.lastActiveAt ?? session.createdAt ?? Date.now());

    const totalTurns =
      turns !== undefined
        ? turns.filter((t) => !t.isUndone).length
        : (session.totalTurns ?? existing?.total_turns ?? 0);
    const totalSteps =
      steps !== undefined
        ? steps.filter((s) => !s.isUndone).length
        : (session.totalSteps ?? existing?.total_steps ?? safeSteps.filter((s) => !s.isUndone).length);
    const errorCount =
      turns !== undefined
        ? turns.reduce((acc, t) => (!t.isUndone ? acc + (t.errorCount ?? 0) : acc), 0)
        : (session.errorCount ?? existing?.error_count ?? 0);
    const lifecycleStatus = session.lifecycle?.status ?? "completed";
    const hasTurnCompletion = session.lifecycle?.hasTurnCompletion !== false ? 1 : 0;
    const lastStepIndex = session.lifecycle?.lastStepIndex ?? null;
    const lastToolExecuted = session.lifecycle?.lastToolExecuted ?? null;

    // 2. Primary session upsert
    this.stmtUpsertSession.run(
      session.id,
      session.adapter ?? "unknown",
      session.title ?? "Untitled Session",
      session.role ?? null,
      session.projectPath ?? null,
      session.createdAt ?? Date.now(),
      lastActiveAt,
      effectiveParentId,
      resolvedRootId,
      resolvedDepth,
      totalTurns,
      totalSteps,
      session.totalTokens ?? 0,
      errorCount,
      artifactsJson,
      filesTouchedJson,
      session.firstPrompt ?? "",
      metadataJson,
      session.logMtime ?? null,
      session.logSize ?? null,
      lifecycleStatus,
      hasTurnCompletion,
      lastStepIndex,
      lastToolExecuted,
    );

    // 3. Pre-insert child stubs AND resolve backward linkage strictly before transcript_steps
    const referencedChildIds = new Set<string>();
    if (Array.isArray(session.subagentIds)) {
      for (const id of session.subagentIds) {
        if (id) referencedChildIds.add(id);
      }
    }
    for (let i = 0; i < safeSteps.length; i++) {
      const step = safeSteps[i];
      const subId =
        step && (step.category === "execution" || step.category === undefined) ? step.subagentSessionId : undefined;
      if (subId) referencedChildIds.add(subId);
    }
    for (const childId of referencedChildIds) {
      if (childId && childId !== session.id) {
        this.stmtInsertChildStub.run(
          childId,
          session.adapter || "unknown",
          session.createdAt || Date.now(),
          session.lastActiveAt || Date.now(),
          session.id,
          resolvedRootId || session.id,
          resolvedDepth + 1,
        );
        this.stmtUpdateChildLink.run(
          session.id,
          resolvedRootId || session.id,
          resolvedDepth + 1,
          resolvedDepth + 1,
          childId,
          session.createdAt || 0,
        );
      }
    }

    // 4. Depth-bounded recursive multi-level hierarchy descendant cascade (skipped on leaf sessions)
    const childCountRow = this.stmtCountDirectChildren.get(session.id, session.id) as { cnt: number } | undefined;
    if ((childCountRow?.cnt ?? 0) > 0) {
      this.stmtCascadeDescendants.run(resolvedRootId || session.id, resolvedDepth, session.id, session.id, session.id);
    }

    // 5. Insert transcript_turns and sparse turn_embeddings
    if (turns !== undefined) {
      const delInfo = this.stmtDeleteTurns.run(session.id);
      const deleteTurnsChanges = Number(delInfo.changes ?? 0);
      let insertedEmbeddingCount = 0;

      if (turns.length > 0) {
        for (const turn of turns) {
          const userPrompt = turn.userPrompt ?? "";
          const assistantResponse = turn.assistantResponse ?? null;
          const info = this.stmtInsertTurn.run(
            session.id,
            turn.turnIndex,
            userPrompt,
            assistantResponse,
            turn.inputTokens ?? 0,
            turn.outputTokens ?? 0,
            turn.thinkingTokens ?? 0,
            turn.toolCount ?? 0,
            turn.errorCount ?? 0,
            turn.durationMs ?? 0,
            turn.isUndone ? 1 : 0,
            turn.createdAt ?? session.createdAt ?? Date.now(),
          );

          if (turn.turnVector != null && turn.turnVector.length > 0) {
            const vectorBlob = normalizeTurnVector(turn.turnVector);
            const textHash = computeTurnTextHash(userPrompt, assistantResponse);
            this.stmtInsertEmbedding.run(
              Number(info.lastInsertRowid),
              turn.embeddingModel?.trim() || "Xenova/all-MiniLM-L6-v2",
              DEFAULT_EMBEDDING_DIMENSION,
              textHash,
              vectorBlob,
            );
            insertedEmbeddingCount += 1;
          }
        }
      }

      if (deleteTurnsChanges > 0 || insertedEmbeddingCount > 0) {
        vectorsModified = true;
      }
    }

    // 6. Insert transcript_steps and sparse zstd step_payloads
    if (steps !== undefined) {
      this.stmtDeleteSteps.run(session.id);

      if (steps.length > 0) {
        for (const step of steps) {
          const isExecLike = step.category === "execution" || step.category === undefined;
          const storedCategory =
            step.category ??
            (step.toolName != null ||
            step.toolArgs != null ||
            step.toolResult != null ||
            step.errorMessage != null ||
            step.serverName != null ||
            step.filePath != null ||
            step.kind != null
              ? "execution"
              : "agent");
          const info = this.stmtInsertStep.run(
            session.id,
            step.turnIndex ?? 1,
            step.stepIndex,
            step.stepOrder ?? step.stepIndex,
            storedCategory,
            typeof step.type === "string" ? step.type : null,
            isExecLike ? (step.kind ?? null) : null,
            step.status ?? "DONE",
            isExecLike ? (step.toolName ?? null) : null,
            isExecLike ? (step.serverName ?? null) : null,
            isExecLike ? (step.filePath ?? null) : null,
            isExecLike ? (step.exitCode ?? null) : null,
            isExecLike ? (step.toolDurationMs ?? null) : null,
            isExecLike ? (step.subagentSessionId ?? null) : null,
            step.createdAt ?? session.createdAt ?? Date.now(),
            step.isUndone ? 1 : 0,
            step.inputTokens ?? null,
            step.cacheReadTokens ?? null,
            step.cacheWriteTokens ?? null,
            step.contextTokens ?? null,
            step.thinkingTokens ?? null,
            step.outputTokens ?? null,
            step.tokenSource ?? null,
          );

          const rawError = isExecLike ? step.errorMessage : undefined;
          const errorMessage = rawError && rawError.length > 0 ? rawError : null;
          const contentZ = encodePayload(step.category === "execution" ? undefined : step.content);
          const thinkingZ = encodePayload(
            step.category === "agent" || step.category === undefined ? step.thinking : undefined,
          );
          const toolArgsZ = encodePayload(isExecLike ? step.toolArgs : undefined);
          const toolResultZ = encodePayload(isExecLike ? step.toolResult : undefined);

          if (
            errorMessage !== null ||
            contentZ !== null ||
            thinkingZ !== null ||
            toolArgsZ !== null ||
            toolResultZ !== null
          ) {
            this.stmtInsertStepPayload.run(
              Number(info.lastInsertRowid),
              errorMessage,
              contentZ,
              thinkingZ,
              toolArgsZ,
              toolResultZ,
            );
          }
        }
      }
    }

    return vectorsModified;
  }

  getSessionLogStats(): Map<string, { logMtime: number; logSize: number }> {
    const rows = this.db
      .prepare("SELECT id, log_mtime, log_size FROM sessions WHERE log_mtime IS NOT NULL AND log_size IS NOT NULL")
      .all() as Array<{ id: string; log_mtime: number; log_size: number }>;
    const map = new Map<string, { logMtime: number; logSize: number }>();
    for (const row of rows) {
      map.set(row.id, { logMtime: row.log_mtime, logSize: row.log_size });
    }
    return map;
  }

  private parseJsonColumn<T>(
    raw: unknown,
    fallback: T,
    column: "artifacts" | "files_touched" | "metadata",
    entityId: string,
  ): T {
    if (raw === null || raw === undefined || raw === "") {
      return fallback;
    }
    if (typeof raw !== "string") {
      logger.warn(`storage.${column}_json_invalid`, `Invalid JSON in sessions.${column}`, {
        entityId,
        error: new TypeError(`Expected JSON string for sessions.${column}, got ${typeof raw}`),
      });
      return fallback;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const valid = Array.isArray(fallback)
        ? Array.isArray(parsed)
        : typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
      if (!valid) {
        logger.warn(`storage.${column}_json_invalid`, `Invalid JSON in sessions.${column}`, {
          entityId,
          error: new TypeError(`Unexpected JSON shape for sessions.${column}`),
        });
        return fallback;
      }
      return parsed as T;
    } catch (error) {
      logger.warn(`storage.${column}_json_invalid`, `Invalid JSON in sessions.${column}`, {
        entityId,
        error,
      });
      return fallback;
    }
  }

  private mapRowToSessionData(row: any): SessionData {
    return {
      id: row.id,
      adapter: row.adapter,
      title: row.title,
      role: row.role ?? undefined,
      projectPath: row.project_path,
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
      parentId: row.parent_id,
      rootId: row.root_id,
      depth: row.depth,
      totalTurns: row.total_turns,
      totalSteps: row.total_steps,
      totalTokens: row.total_tokens,
      errorCount: Number(row.error_count || 0),
      artifacts: this.parseJsonColumn<string[]>(row.artifacts, [], "artifacts", row.id),
      filesTouched: this.parseJsonColumn<string[]>(row.files_touched, [], "files_touched", row.id),
      firstPrompt: row.first_prompt,
      metadata: this.parseJsonColumn<Record<string, any>>(row.metadata, {}, "metadata", row.id),
      logMtime: row.log_mtime ?? undefined,
      logSize: row.log_size ?? undefined,
      lifecycle: toSessionLifecycle(
        row.lifecycle_status,
        row.has_turn_completion,
        row.last_step_index,
        row.last_tool_executed,
      ),
    };
  }

  getSession(id: string): SessionData | null {
    const resolvedId = this.resolveSessionId(id);
    if (!resolvedId) return null;
    const row = this.stmtGetSessionById.get(resolvedId) as any;
    if (!row) return null;

    return this.mapRowToSessionData(row);
  }

  listSessions(options: ListSessionsOptions = {}): SessionData[] {
    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    const { sql, params } = buildListSessionsSql(options, resolvedProjectPath);
    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map((r) => this.mapRowToSessionData(r));
  }

  listSessionsWithCount(options: ListSessionsOptions = {}): ListSessionsResult {
    let dedupedIds: string[] | undefined;
    if (options.sessionIds !== undefined) {
      dedupedIds = normalizeSessionIds(options.sessionIds);
      if (dedupedIds.length === 0) {
        return { sessions: [], totalCount: 0, hasMore: false };
      }
    }

    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    const normalizedOptions = dedupedIds !== undefined ? { ...options, sessionIds: dedupedIds } : options;
    const { sql, params } = buildListSessionsSql(normalizedOptions, resolvedProjectPath);
    const rows = this.db.prepare(sql).all(...params) as any[];
    const sessions = rows.map((r) => this.mapRowToSessionData(r));

    const effectiveOffset =
      typeof options.offset === "number" && Number.isFinite(options.offset)
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(options.offset)))
        : 0;

    let totalCount: number;
    if (options.limit === undefined && effectiveOffset === 0) {
      totalCount = sessions.length;
    } else {
      const { whereSql, params: countParams } = buildListSessionsWhereSql(normalizedOptions, resolvedProjectPath);
      const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM sessions s${whereSql}`).get(...countParams) as
        | { cnt: number }
        | undefined;
      totalCount = Number(countRow?.cnt ?? 0);
    }

    const hasMore = totalCount > effectiveOffset + sessions.length;

    let missingSessionIds: string[] | undefined;
    if (dedupedIds !== undefined) {
      const existingRows = this.db
        .prepare("SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(?) WHERE type = 'text')")
        .all(JSON.stringify(dedupedIds)) as Array<{ id: string }>;
      const existingSet = new Set(existingRows.map((r) => r.id));
      const missing = dedupedIds.filter((id) => !existingSet.has(id));
      if (missing.length > 0) {
        missingSessionIds = missing;
      }
    }

    return missingSessionIds !== undefined
      ? { sessions, totalCount, hasMore, missingSessionIds }
      : { sessions, totalCount, hasMore };
  }

  listProjects(options: ListProjectsOptions = {}): ProjectSummary[] {
    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    const where: string[] = [];
    const params: (string | number)[] = [];

    if (options.adapter !== undefined) {
      where.push("adapter = ?");
      params.push(options.adapter);
    }
    if (resolvedProjectPath !== undefined) {
      const { clause, param } = buildNormalizedPathLikeClause("project_path", resolvedProjectPath);
      where.push(clause);
      params.push(param);
    }
    if (options.timeRange !== undefined) {
      const range = resolveTimeRange(options.timeRange);
      if (range) {
        if (range.start !== null) {
          where.push("last_active_at >= ?");
          params.push(range.start);
        }
        if (range.end !== null) {
          where.push("last_active_at <= ?");
          params.push(range.end);
        }
      }
    }

    const sortBy = options.sortBy ?? "active";
    if (!Object.hasOwn(LIST_PROJECTS_SORT_SQL, sortBy)) {
      throw new RangeError(`Unsupported listProjects sortBy: ${String(sortBy)}`);
    }

    let sql = `
      SELECT
        project_path,
        COUNT(*) AS session_count,
        SUM(CASE WHEN error_count > 0 THEN 1 ELSE 0 END) AS error_session_count,
        COALESCE(SUM(total_turns), 0) AS total_turns,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        MAX(last_active_at) AS last_active_at,
        json_group_array(DISTINCT adapter) AS adapters_json
      FROM sessions
    `;
    if (where.length > 0) {
      sql += ` WHERE ${where.join(" AND ")}`;
    }
    sql += ` GROUP BY project_path ORDER BY ${LIST_PROJECTS_SORT_SQL[sortBy]}`;

    if (typeof options.limit === "number" && Number.isFinite(options.limit)) {
      const limit = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(options.limit)));
      sql += " LIMIT ?";
      params.push(limit);
    }
    if (typeof options.offset === "number" && Number.isFinite(options.offset)) {
      const offset = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(options.offset)));
      sql += " OFFSET ?";
      params.push(offset);
    }

    const activeProjectPath = this.getActiveProjectPath();
    const rows = this.db.prepare(sql).all(...params) as Array<{
      project_path: string | null;
      session_count: number;
      error_session_count: number;
      total_turns: number;
      total_tokens: number;
      last_active_at: number;
      adapters_json: string;
    }>;

    return rows.map((r) => {
      let adapters: string[] = [];
      try {
        const parsed = JSON.parse(r.adapters_json);
        if (Array.isArray(parsed)) {
          adapters = parsed.filter((a): a is string => typeof a === "string").sort((a, b) => a.localeCompare(b));
        }
      } catch {}
      return {
        projectPath: r.project_path,
        isActiveProject: activeProjectPath !== undefined && r.project_path === activeProjectPath,
        sessionCount: Number(r.session_count ?? 0),
        errorSessionCount: Number(r.error_session_count ?? 0),
        totalTurns: Number(r.total_turns ?? 0),
        totalTokens: Number(r.total_tokens ?? 0),
        lastActiveAt: Number(r.last_active_at ?? 0),
        adapters,
      };
    });
  }

  getIndexHealth(): IndexHealth {
    const activeProjectPath = this.getActiveProjectPath() ?? null;
    const totalSessionsRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM sessions").get() as
      | { cnt: number }
      | undefined;
    const totalSessions = Number(totalSessionsRow?.cnt ?? 0);

    const adapterRows = this.db
      .prepare("SELECT adapter, COUNT(*) AS cnt FROM sessions GROUP BY adapter")
      .all() as Array<{ adapter: string; cnt: number }>;
    const sessionsByAdapter: Record<string, number> = {};
    for (const r of adapterRows) {
      sessionsByAdapter[r.adapter] = Number(r.cnt);
    }

    const lifecycleRows = this.db
      .prepare("SELECT lifecycle_status, COUNT(*) AS cnt FROM sessions GROUP BY lifecycle_status")
      .all() as Array<{ lifecycle_status: string; cnt: number }>;
    const sessionsByLifecycle: Record<string, number> = {};
    for (const r of lifecycleRows) {
      sessionsByLifecycle[r.lifecycle_status] = Number(r.cnt);
    }

    const activeTurnsRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM transcript_turns WHERE is_undone = 0").get() as
      | { cnt: number }
      | undefined;
    const activeTurns = Number(activeTurnsRow?.cnt ?? 0);

    const embeddingModelRows = this.db
      .prepare(
        `SELECT te.model, COUNT(*) AS cnt
         FROM turn_embeddings te
         JOIN transcript_turns t ON t.id = te.turn_id
         WHERE t.is_undone = 0
         GROUP BY te.model`,
      )
      .all() as Array<{ model: string; cnt: number }>;
    const embeddingModels: Record<string, number> = {};
    let embeddedTurns = 0;
    for (const r of embeddingModelRows) {
      const cnt = Number(r.cnt);
      embeddingModels[r.model] = cnt;
      embeddedTurns += cnt;
    }

    const embeddingCoveragePct = activeTurns > 0 ? Math.round(((embeddedTurns * 100) / activeTurns) * 10) / 10 : 0;

    return {
      activeProjectPath,
      totalSessions,
      sessionsByAdapter,
      sessionsByLifecycle,
      activeTurns,
      embeddedTurns,
      embeddingCoveragePct,
      embeddingModels,
      vectorIndexMode: this.vectorIndexMode,
    };
  }

  resolveSessionIdDetailed(id: string): SessionIdResolution {
    if (typeof id !== "string") {
      return { status: "invalid_prefix" };
    }
    const trimmed = id.trim();
    if (!trimmed || !SAFE_SESSION_ID_RE.test(trimmed)) {
      return { status: "invalid_prefix" };
    }
    const lowerId = trimmed.toLowerCase();

    const exact = this.db.prepare("SELECT id FROM sessions WHERE id = ?").get(trimmed) as { id: string } | undefined;
    if (exact?.id) {
      return { status: "exact", id: exact.id };
    }

    const toCandidates = (
      rows: Array<{ id: string; title: string; adapter: string; last_active_at: number }>,
    ): SessionIdCandidate[] =>
      rows.map((r) => ({
        id: r.id,
        title: r.title,
        adapter: r.adapter,
        lastActiveAt: r.last_active_at,
      }));

    const ciRows = this.db
      .prepare(
        "SELECT id, title, adapter, last_active_at FROM sessions WHERE LOWER(id) = ? ORDER BY last_active_at DESC, created_at DESC LIMIT 5",
      )
      .all(lowerId) as Array<{ id: string; title: string; adapter: string; last_active_at: number }>;
    if (ciRows.length >= 2) {
      return { status: "ambiguous", candidates: toCandidates(ciRows) };
    }
    if (ciRows.length === 1) {
      return { status: "exact", id: ciRows[0].id };
    }

    if (trimmed.length < 6) {
      return { status: "invalid_prefix" };
    }

    const lastCode = lowerId.charCodeAt(lowerId.length - 1);
    const prefixRows = (
      lastCode < 0xffff
        ? this.db
            .prepare(
              "SELECT id, title, adapter, last_active_at FROM sessions WHERE LOWER(id) >= ? AND LOWER(id) < ? ORDER BY last_active_at DESC, created_at DESC LIMIT 5",
            )
            .all(lowerId, lowerId.slice(0, -1) + String.fromCharCode(lastCode + 1))
        : this.db
            .prepare(
              "SELECT id, title, adapter, last_active_at FROM sessions WHERE LOWER(id) LIKE ? ESCAPE '\\' ORDER BY last_active_at DESC, created_at DESC LIMIT 5",
            )
            .all(`${escapeLikePattern(lowerId)}%`)
    ) as Array<{ id: string; title: string; adapter: string; last_active_at: number }>;

    if (prefixRows.length >= 2) {
      return { status: "ambiguous", candidates: toCandidates(prefixRows) };
    }
    if (prefixRows.length === 1) {
      return { status: "prefix", id: prefixRows[0].id };
    }

    return { status: "not_found" };
  }

  private resolveSessionId(sessionId: string): string | null {
    const res = this.resolveSessionIdDetailed(sessionId);
    return res.status === "exact" || res.status === "prefix" ? (res.id ?? null) : null;
  }

  getTurns(sessionId: string, options: GetTurnsOptions = {}): TurnData[] {
    const resolvedSessionId = this.resolveSessionId(sessionId);
    if (!resolvedSessionId) return [];

    let lastN: number | undefined;
    if (options.lastTurns !== undefined) {
      lastN = normalizePositiveLimit(options.lastTurns);
      if (lastN <= 0) return [];
    }

    let maxRows: number | undefined;
    if (options.limit !== undefined) {
      maxRows = normalizePositiveLimit(options.limit);
      if (maxRows <= 0) return [];
    }

    const needsMaxTurn =
      (options.turnIndex !== undefined && options.turnIndex < 0) ||
      (options.startTurn !== undefined && options.startTurn < 0) ||
      (options.endTurn !== undefined && options.endTurn < 0);

    let maxTurnIndex = 0;
    if (needsMaxTurn) {
      const maxSql = options.includeUndone
        ? "SELECT MAX(turn_index) as max_idx FROM transcript_turns WHERE session_id = ?"
        : "SELECT MAX(turn_index) as max_idx FROM transcript_turns WHERE session_id = ? AND is_undone = 0";
      const maxRow = this.db.prepare(maxSql).get(resolvedSessionId) as { max_idx: number | null } | undefined;
      maxTurnIndex = maxRow?.max_idx ?? 0;
    }

    let targetTurn = options.turnIndex;
    if (targetTurn !== undefined && targetTurn < 0) {
      targetTurn = maxTurnIndex + 1 + targetTurn;
    }

    let startTurn = options.startTurn;
    if (startTurn !== undefined && startTurn < 0) {
      startTurn = maxTurnIndex + 1 + startTurn;
    }

    let endTurn = options.endTurn;
    if (endTurn !== undefined && endTurn < 0) {
      endTurn = maxTurnIndex + 1 + endTurn;
    }

    const whereClauses: string[] = ["session_id = ?"];
    const params: any[] = [resolvedSessionId];

    if (!options.includeUndone) {
      whereClauses.push("is_undone = 0");
    }

    if (targetTurn !== undefined) {
      whereClauses.push("turn_index = ?");
      params.push(targetTurn);
    }
    if (startTurn !== undefined) {
      whereClauses.push("turn_index >= ?");
      params.push(startTurn);
    }
    if (endTurn !== undefined) {
      whereClauses.push("turn_index <= ?");
      params.push(endTurn);
    }

    const orderClause =
      options.order === "reverse_chronological" ? "ORDER BY turn_index DESC" : "ORDER BY turn_index ASC";
    let sql: string;
    if (lastN !== undefined) {
      sql = `
        SELECT * FROM (
          SELECT * FROM transcript_turns
          WHERE ${whereClauses.join(" AND ")}
          ORDER BY turn_index DESC
          LIMIT ?
        )
        ${orderClause}
      `;
      params.push(lastN);
    } else {
      sql = `SELECT * FROM transcript_turns WHERE ${whereClauses.join(" AND ")} ${orderClause}`;
    }

    if (maxRows !== undefined) {
      sql += " LIMIT ?";
      params.push(maxRows);
    }

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map((r) => ({
      turnIndex: r.turn_index,
      userPrompt: r.user_prompt,
      assistantResponse: r.assistant_response ?? "",
      turnVector: undefined,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      thinkingTokens: r.thinking_tokens,
      toolCount: r.tool_count,
      errorCount: r.error_count,
      durationMs: r.duration_ms,
      isUndone: r.is_undone === 1,
      createdAt: r.created_at,
    }));
  }

  getTurnEmbeddingsMeta(sessionId: string): Map<string, TurnEmbeddingMeta> {
    const resolvedId = this.resolveSessionId(sessionId);
    if (!resolvedId) return new Map();

    const rows = this.stmtGetTurnEmbeddingsMeta.all(resolvedId) as Array<{
      turn_index: number;
      is_undone: number;
      text_hash: string;
      model: string;
      dim: number;
      vector: Uint8Array | null | undefined;
    }>;

    const map = new Map<string, TurnEmbeddingMeta>();
    for (const row of rows) {
      const vec = row.vector instanceof Uint8Array ? decodeVectorBlob(row.vector, row.dim) : null;
      if (!vec) {
        console.error("[Chronicle DB] Skipping malformed turn embedding vector:", {
          operation: "getTurnEmbeddingsMeta.decode",
          sessionId: resolvedId,
          turnIndex: row.turn_index,
          isUndone: row.is_undone === 1,
          expectedBytes: Number.isSafeInteger(row.dim) && row.dim > 0 ? row.dim * 4 : 0,
          actualBytes: row.vector instanceof Uint8Array ? row.vector.byteLength : 0,
          timestamp: new Date().toISOString(),
        });
        continue;
      }
      const isUndone = row.is_undone === 1;
      map.set(turnEmbeddingKey(row.turn_index, isUndone), {
        turnIndex: row.turn_index,
        isUndone,
        textHash: row.text_hash,
        model: row.model,
        vector: vec,
      });
    }
    return map;
  }

  getSteps(sessionId: string, options: GetStepsOptions = {}): StepData[] {
    validateStepRangeOptions(options);
    const selectClause = buildStepPayloadSelectSql(options.includePayloads, options.payloadColumns);

    const resolvedSessionId = this.resolveSessionId(sessionId);
    if (!resolvedSessionId) return [];

    let maxRows: number | undefined;
    if (options.limit !== undefined) {
      maxRows = normalizePositiveLimit(options.limit);
      if (maxRows <= 0) return [];
    }

    let sql = `${selectClause} FROM transcript_steps st LEFT JOIN step_payloads sp ON sp.step_id = st.id WHERE st.session_id = ?`;
    const params: any[] = [resolvedSessionId];

    if (options.turnIndex !== undefined) {
      let resolvedTurn = options.turnIndex;
      if (options.turnIndex < 0) {
        const maxSql = options.includeUndone
          ? "SELECT MAX(turn_index) as max_idx FROM transcript_turns WHERE session_id = ?"
          : "SELECT MAX(turn_index) as max_idx FROM transcript_turns WHERE session_id = ? AND is_undone = 0";
        const maxRow = this.db.prepare(maxSql).get(resolvedSessionId) as { max_idx: number | null } | undefined;
        const maxTurn = maxRow?.max_idx ?? 0;
        resolvedTurn = maxTurn + 1 + options.turnIndex;
      }
      sql += ` AND st.turn_index = ?`;
      params.push(resolvedTurn);
    }

    if (options.stepIndex !== undefined) {
      sql += ` AND st.step_index = ?`;
      params.push(options.stepIndex);
    }
    if (options.startStep !== undefined) {
      sql += ` AND st.step_index >= ?`;
      params.push(options.startStep);
    }
    if (options.endStep !== undefined) {
      sql += ` AND st.step_index <= ?`;
      params.push(options.endStep);
    }

    sql = buildStepFilterClauses(options, sql, params, "st");

    sql += ` ORDER BY st.turn_index ASC, st.step_order ASC`;

    if (maxRows !== undefined) {
      sql += ` LIMIT ?`;
      params.push(maxRows);
    }

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map((r) => mapRowToStepData(r));
  }

  getStepsForTurns(sessionId: string, turnIndices: number[], options: GetStepsOptions = {}): Map<number, StepData[]> {
    validateStepRangeOptions(options);
    const selectClause = buildStepPayloadSelectSql(options.includePayloads, options.payloadColumns);

    const result = new Map<number, StepData[]>();
    if (!turnIndices || turnIndices.length === 0) {
      return result;
    }
    const uniqueTurnIndices = Array.from(new Set(turnIndices));
    for (const tIdx of uniqueTurnIndices) {
      result.set(tIdx, []);
    }

    const resolvedSessionId = this.resolveSessionId(sessionId);
    if (!resolvedSessionId) {
      return result;
    }

    const BATCH_SIZE = 500;
    for (let i = 0; i < uniqueTurnIndices.length; i += BATCH_SIZE) {
      const chunk = uniqueTurnIndices.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      let filterSql = `st.session_id = ? AND st.turn_index IN (${placeholders})`;
      const params: any[] = [resolvedSessionId, ...chunk];

      if (options.stepIndex !== undefined) {
        filterSql += ` AND st.step_index = ?`;
        params.push(options.stepIndex);
      }
      if (options.startStep !== undefined) {
        filterSql += ` AND st.step_index >= ?`;
        params.push(options.startStep);
      }
      if (options.endStep !== undefined) {
        filterSql += ` AND st.step_index <= ?`;
        params.push(options.endStep);
      }

      filterSql = buildStepFilterClauses(options, filterSql, params, "st");

      const sql = `
        WITH filtered_steps AS (
          SELECT st.*
          FROM transcript_steps st
          WHERE ${filterSql}
        )
        ${selectClause}
        FROM filtered_steps st
        LEFT JOIN step_payloads sp ON sp.step_id = st.id
        ORDER BY st.turn_index ASC, st.step_order ASC
      `;

      const rows = this.db.prepare(sql).all(...params) as any[];
      for (const r of rows) {
        const step = mapRowToStepData(r);
        result.get(r.turn_index)?.push(step);
      }
    }
    return result;
  }

  querySteps(options: QueryStepsOptions = {}): QueryStepsResult {
    validateStepRangeOptions(options);
    const sortBy = options.sortBy ?? "timeDesc";
    if (!Object.hasOwn(QUERY_STEPS_SORT_SQL, sortBy)) {
      throw new RangeError(`Unsupported querySteps sortBy: ${String(sortBy)}`);
    }
    const sortSpec = QUERY_STEPS_SORT_SQL[sortBy];

    const groupBy = options.groupBy ?? "none";
    if (groupBy !== "none" && !Object.hasOwn(QUERY_STEPS_GROUP_SQL, groupBy)) {
      throw new RangeError(`Unsupported querySteps groupBy: ${String(groupBy)}`);
    }

    const selectClause = buildStepPayloadSelectSql(options.includePayloads, options.payloadColumns);

    let missingSessionIds: string[] | undefined;
    let targetSessionsSql = "SELECT id FROM sessions";
    const targetParams: Array<string | number> = [];

    if (options.sessionIds !== undefined) {
      const dedupedIds = normalizeSessionIds(options.sessionIds);
      if (dedupedIds.length === 0) {
        return {
          steps: [],
          ...(groupBy !== "none" ? { groups: [] } : {}),
          totalCount: 0,
          hasMore: false,
        };
      }
      const existingRows = this.db
        .prepare("SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(?) WHERE type = 'text')")
        .all(JSON.stringify(dedupedIds)) as Array<{ id: string }>;
      const existingSet = new Set(existingRows.map((r) => r.id));
      const existingIds = dedupedIds.filter((id) => existingSet.has(id));
      const missing = dedupedIds.filter((id) => !existingSet.has(id));
      if (missing.length > 0) {
        missingSessionIds = missing;
      }
      if (existingIds.length === 0) {
        return {
          steps: [],
          ...(groupBy !== "none" ? { groups: [] } : {}),
          totalCount: 0,
          hasMore: false,
          ...(missingSessionIds ? { missingSessionIds } : {}),
        };
      }

      let effectiveIds = existingIds;
      if (options.includeSubtree) {
        const expanded = new Set<string>();
        for (const id of existingIds) {
          for (const subId of this.getSubtreeSessionIds(id)) {
            expanded.add(subId);
          }
        }
        effectiveIds = Array.from(expanded);
      }

      const subWhere: string[] = ["id IN (SELECT value FROM json_each(?) WHERE type = 'text')"];
      targetParams.push(JSON.stringify(effectiveIds));
      if (options.adapter !== undefined) {
        subWhere.push("adapter = ?");
        targetParams.push(options.adapter);
      }
      targetSessionsSql += ` WHERE ${subWhere.join(" AND ")}`;
      if (options.sessionLimit !== undefined && Number.isFinite(options.sessionLimit)) {
        const sl = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(options.sessionLimit)));
        targetSessionsSql += " ORDER BY last_active_at DESC LIMIT ?";
        targetParams.push(sl);
      }
    } else {
      const subWhere: string[] = [];
      let resolvedProjectPath = options.projectPath;
      const effectiveScope = options.scope ?? "all";
      if (resolvedProjectPath === undefined && effectiveScope === "workspace") {
        resolvedProjectPath = this.getActiveProjectPath();
        if (resolvedProjectPath === undefined) {
          return {
            steps: [],
            ...(groupBy !== "none" ? { groups: [] } : {}),
            totalCount: 0,
            hasMore: false,
          };
        }
      }
      if (resolvedProjectPath !== undefined) {
        const { clause, param } = buildNormalizedPathLikeClause("project_path", resolvedProjectPath);
        subWhere.push(clause);
        targetParams.push(param);
      }
      if (options.adapter !== undefined) {
        subWhere.push("adapter = ?");
        targetParams.push(options.adapter);
      }
      if (subWhere.length > 0) {
        targetSessionsSql += ` WHERE ${subWhere.join(" AND ")}`;
      }
      const sessionLimit =
        options.sessionLimit !== undefined && Number.isFinite(options.sessionLimit)
          ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(options.sessionLimit)))
          : effectiveScope === "all"
            ? 30
            : undefined;
      if (sessionLimit !== undefined) {
        targetSessionsSql += " ORDER BY last_active_at DESC LIMIT ?";
        targetParams.push(sessionLimit);
      }
    }

    let stepWhere = "st.session_id IN (SELECT id FROM target_sessions)";
    const stepParams: SQLInputValue[] = [];
    if (options.turnIndex !== undefined) {
      stepWhere += " AND st.turn_index = ?";
      stepParams.push(options.turnIndex);
    }
    if (options.startTurn !== undefined) {
      stepWhere += " AND st.turn_index >= ?";
      stepParams.push(options.startTurn);
    }
    if (options.endTurn !== undefined) {
      stepWhere += " AND st.turn_index <= ?";
      stepParams.push(options.endTurn);
    }
    if (options.stepIndex !== undefined) {
      stepWhere += " AND st.step_index = ?";
      stepParams.push(options.stepIndex);
    }
    if (options.startStep !== undefined) {
      stepWhere += " AND st.step_index >= ?";
      stepParams.push(options.startStep);
    }
    if (options.endStep !== undefined) {
      stepWhere += " AND st.step_index <= ?";
      stepParams.push(options.endStep);
    }
    stepWhere = buildStepFilterClauses(options, stepWhere, stepParams, "st");

    if (groupBy !== "none") {
      const groupExpr = QUERY_STEPS_GROUP_SQL[groupBy];
      const groupSql = `
        WITH target_sessions AS MATERIALIZED (
          ${targetSessionsSql}
        )
        SELECT
          ${groupExpr} AS group_key,
          COUNT(*) AS cnt,
          SUM(CASE WHEN st.status = 'ERROR' THEN 1 ELSE 0 END) AS err_cnt
        FROM transcript_steps st
        WHERE ${stepWhere}
        GROUP BY group_key
        ORDER BY cnt DESC, group_key ASC
      `;
      const rows = this.db.prepare(groupSql).all(...targetParams, ...stepParams) as Array<{
        group_key: string;
        cnt: number;
        err_cnt: number;
      }>;
      let totalCount = 0;
      const groups: QueryStepsGroup[] = rows.map((r) => {
        const count = Number(r.cnt ?? 0);
        totalCount += count;
        return {
          key: String(r.group_key),
          count,
          errorCount: Number(r.err_cnt ?? 0),
        };
      });
      return {
        steps: [],
        groups,
        totalCount,
        hasMore: false,
        ...(missingSessionIds ? { missingSessionIds } : {}),
      };
    }

    const effectiveLimit =
      options.limit === undefined
        ? DEFAULT_QUERY_STEPS_LIMIT
        : Number.isFinite(options.limit)
          ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(options.limit)))
          : DEFAULT_QUERY_STEPS_LIMIT;
    const effectiveOffset =
      options.offset !== undefined && Number.isFinite(options.offset)
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(options.offset)))
        : 0;

    const countOnlySql = `
      WITH target_sessions AS MATERIALIZED (
        ${targetSessionsSql}
      )
      SELECT COUNT(*) AS cnt
      FROM transcript_steps st
      WHERE ${stepWhere}
    `;

    if (effectiveLimit === 0) {
      const countRow = this.db.prepare(countOnlySql).get(...targetParams, ...stepParams) as { cnt: number } | undefined;
      const totalCount = Number(countRow?.cnt ?? 0);
      return {
        steps: [],
        totalCount,
        hasMore: totalCount > effectiveOffset,
        ...(missingSessionIds ? { missingSessionIds } : {}),
      };
    }

    const pageSql = `
      WITH target_sessions AS MATERIALIZED (
        ${targetSessionsSql}
      ),
      filtered_ids AS (
        SELECT
          st.id,
          ${sortSpec.sortExpr} AS _sort_col,
          COUNT(*) OVER () AS _total_count
        FROM transcript_steps st
        WHERE ${stepWhere}
      ),
      paged_ids AS MATERIALIZED (
        SELECT id, _sort_col, _total_count
        FROM filtered_ids
        ORDER BY _sort_col ${sortSpec.direction}, id ${sortSpec.direction}
        LIMIT ? OFFSET ?
      )
      ${selectClause}, pid._total_count AS _total_count
      FROM paged_ids pid
      JOIN transcript_steps st ON st.id = pid.id
      LEFT JOIN step_payloads sp ON sp.step_id = st.id
      ORDER BY pid._sort_col ${sortSpec.direction}, st.id ${sortSpec.direction}
    `;

    const rows = this.db.prepare(pageSql).all(...targetParams, ...stepParams, effectiveLimit, effectiveOffset) as any[];

    let totalCount: number;
    if (rows.length > 0) {
      totalCount = Number(rows[0]._total_count ?? 0);
    } else if (effectiveOffset > 0) {
      const countRow = this.db.prepare(countOnlySql).get(...targetParams, ...stepParams) as { cnt: number } | undefined;
      totalCount = Number(countRow?.cnt ?? 0);
    } else {
      totalCount = 0;
    }

    const steps: QueryStepRow[] = rows.map((r) => ({
      ...mapRowToStepData(r),
      sessionId: String(r.session_id),
    }));

    return {
      steps,
      totalCount,
      hasMore: totalCount > effectiveOffset + steps.length,
      ...(missingSessionIds ? { missingSessionIds } : {}),
    };
  }

  getSubtreeSessionIds(sessionId: string): string[] {
    const resolvedSessionId = this.resolveSessionId(sessionId);
    if (!resolvedSessionId) return [];
    const sql = `
      WITH RECURSIVE subtree_cte(id, depth, path) AS (
        SELECT id, 0, ',' || id || ',' FROM sessions WHERE id = ?
        UNION ALL
        SELECT s.id, st.depth + 1, st.path || s.id || ','
        FROM sessions s
        JOIN subtree_cte st ON s.parent_id = st.id
        WHERE st.depth < 10 AND INSTR(st.path, ',' || s.id || ',') = 0
      )
      SELECT DISTINCT id FROM subtree_cte;
    `;
    const rows = this.db.prepare(sql).all(resolvedSessionId) as { id: string }[];
    return rows.map((r) => r.id);
  }

  getSessionRelationship(
    sessionId: string,
    options: GetSessionRelationshipOptions = {},
  ): SessionRelationshipResult | null {
    const current = this.getSession(sessionId);
    if (!current) return null;

    const maxDepth = options.maxDepth ?? 3;
    const includeAncestors = options.includeAncestors ?? true;
    const includeMandate = options.includeMandate ?? false;
    const inboxProvider = options.inboxProvider;

    const effectiveMaxDepth = Math.min(Math.max(1, maxDepth || 3), 10);

    const buildSqliteNode = (row: any, depth: number): SessionRelationshipNode => {
      const node: SessionRelationshipNode = {
        id: row.id,
        adapter: row.adapter,
        title: row.title,
        role: row.role ?? undefined,
        projectPath: row.project_path,
        createdAt: row.created_at,
        lastActiveAt: row.last_active_at,
        parentId: row.parent_id,
        rootId: row.root_id,
        depth,
        totalTurns: row.total_turns,
        artifacts: this.parseJsonColumn<string[]>(row.artifacts, [], "artifacts", row.id),
        lifecycle: toSessionLifecycle(
          row.lifecycle_status,
          row.has_turn_completion,
          row.last_step_index,
          row.last_tool_executed,
        ),
      };
      if (includeMandate && row.first_prompt) {
        node.mandate = row.first_prompt;
      }
      if (inboxProvider) {
        const inbox = inboxProvider(row.id, row.adapter);
        if (inbox !== undefined) {
          node.inbox = inbox;
        }
      }
      return node;
    };

    const ancestors: SessionRelationshipNode[] = [];
    let rootSessionId = current.rootId || current.parentId || current.id;

    if (includeAncestors && current.parentId) {
      const ancRows = this.db.prepare(SESSION_ANCESTORS_CTE_SQL).all(current.parentId, current.id) as any[];
      for (const row of ancRows) {
        ancestors.push(buildSqliteNode(row, row.tree_depth ?? row.depth));
      }
      if (ancestors.length > 0) {
        rootSessionId = ancestors[0].id;
      }
    }

    let parentNode: SessionRelationshipNode | null = null;
    if (current.parentId) {
      parentNode = ancestors.find((a) => a.id === current.parentId) || null;
      if (!parentNode) {
        const pRow = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(current.parentId) as any;
        if (pRow) {
          parentNode = buildSqliteNode(pRow, 1);
        }
      }
    }

    // Children recursive query up to effectiveMaxDepth
    const rawChildRows = this.db.prepare(SESSION_CHILDREN_CTE_SQL).all(current.id, effectiveMaxDepth) as any[];
    const seenChildIds = new Set<string>();
    const childRows: any[] = [];
    for (const r of rawChildRows) {
      if (!seenChildIds.has(r.id)) {
        seenChildIds.add(r.id);
        childRows.push(r);
      }
    }

    const childrenByParent = new Map<string, any[]>();
    for (const r of childRows) {
      const pId = r.parent_id || "";
      if (!childrenByParent.has(pId)) {
        childrenByParent.set(pId, []);
      }
      childrenByParent.get(pId)!.push(r);
    }

    const buildChildrenTree = (
      parentId: string,
      currentDepth: number,
      visited: Set<string>,
    ): SessionRelationshipNode[] => {
      if (currentDepth > effectiveMaxDepth) return [];
      const directChildren = childrenByParent.get(parentId) || [];
      const nodes: SessionRelationshipNode[] = [];

      for (const r of directChildren) {
        if (visited.has(r.id)) continue;
        const branchVisited = new Set(visited);
        branchVisited.add(r.id);

        const childNode = buildSqliteNode(r, r.tree_depth ?? currentDepth);
        const subChildren = buildChildrenTree(r.id, currentDepth + 1, branchVisited);
        if (subChildren.length > 0) {
          childNode.children = subChildren;
        }
        nodes.push(childNode);
      }
      return nodes;
    };

    const visitedRoot = new Set<string>([current.id]);
    const childrenNodes = buildChildrenTree(current.id, 1, visitedRoot);

    // Siblings
    let siblings: SessionRelationshipNode[] = [];
    if (current.parentId) {
      const sibRows = this.db
        .prepare("SELECT * FROM sessions WHERE parent_id = ? AND id != ?")
        .all(current.parentId, current.id) as any[];
      siblings = sibRows.map((r) => buildSqliteNode(r, 0));
    }

    const currentNode: SessionRelationshipNode = {
      id: current.id,
      adapter: current.adapter,
      title: current.title,
      role: current.role,
      projectPath: current.projectPath,
      createdAt: current.createdAt,
      lastActiveAt: current.lastActiveAt,
      parentId: current.parentId,
      rootId: current.rootId,
      depth: 0,
      totalTurns: current.totalTurns,
      ...(includeMandate && current.firstPrompt ? { mandate: current.firstPrompt } : {}),
      artifacts: current.artifacts,
      lifecycle: current.lifecycle || { status: "completed", hasTurnCompletion: true },
      inbox: inboxProvider ? inboxProvider(current.id, current.adapter) : undefined,
    };

    return {
      sessionId: current.id,
      rootSessionId,
      parent: parentNode,
      ancestors,
      current: currentNode,
      children: childrenNodes,
      siblings,
    };
  }

  getArtifactDescriptors(sessionId: string, includeSubtree = false, artifactName?: string): ArtifactDescriptor[] {
    const resolvedSessionId = this.resolveSessionId(sessionId);
    if (!resolvedSessionId) return [];

    const targetSessionIds = includeSubtree ? this.getSubtreeSessionIds(resolvedSessionId) : [resolvedSessionId];

    if (targetSessionIds.length === 0) return [];

    const rows = this.db
      .prepare(
        "SELECT id, artifacts FROM sessions WHERE id IN (SELECT value FROM json_each(?) WHERE type = 'text') AND artifacts IS NOT NULL",
      )
      .all(JSON.stringify(targetSessionIds)) as { id: string; artifacts: string }[];

    const descriptors: ArtifactDescriptor[] = [];
    const filterName = artifactName ? artifactName.toLowerCase() : undefined;

    for (const r of rows) {
      const arr = this.parseJsonColumn<unknown[]>(r.artifacts, [], "artifacts", r.id);
      for (const a of arr) {
        if (typeof a === "string") {
          if (!filterName || a.toLowerCase().includes(filterName)) {
            descriptors.push({ sessionId: r.id, filename: a });
          }
        }
      }
    }

    return descriptors;
  }

  getToolUsageStats(options: ToolUsageStatsOptions = {}): ToolUsageReport {
    if (options.minCalls !== undefined && (!Number.isSafeInteger(options.minCalls) || options.minCalls < 0)) {
      throw new RangeError(`Invalid minCalls: expected non-negative safe integer, got ${String(options.minCalls)}`);
    }

    const thrashThreshold = options.thrashThreshold ?? 3;
    if (!Number.isSafeInteger(thrashThreshold) || thrashThreshold < 1) {
      throw new RangeError(`Invalid thrashThreshold: expected positive safe integer, got ${String(thrashThreshold)}`);
    }

    const sortBy = options.sortBy ?? "calls";
    if (!Object.hasOwn(TOOL_USAGE_SORT_MAP, sortBy)) {
      throw new RangeError(`Unsupported getToolUsageStats sortBy: ${String(sortBy)}`);
    }

    if (options.sessionIds !== undefined && options.sessionIds.length === 0) {
      return buildToolUsageReport([], [], 0, 0);
    }

    let sessionSubquery = `SELECT id FROM sessions`;
    const subWhere: string[] = [];
    const subParams: SQLInputValue[] = [];

    if (options.sessionIds !== undefined) {
      const dedupedIds = normalizeSessionIds(options.sessionIds);
      if (dedupedIds.length === 0) {
        return buildToolUsageReport([], [], 0, 0);
      }
      let targetIds = dedupedIds;
      if (options.includeSubtree) {
        const expanded = new Set<string>();
        for (const id of dedupedIds) {
          for (const subId of this.getSubtreeSessionIds(id)) {
            expanded.add(subId);
          }
        }
        targetIds = Array.from(expanded);
        if (targetIds.length === 0) {
          return buildToolUsageReport([], [], 0, 0);
        }
      }
      subWhere.push("id IN (SELECT value FROM json_each(?) WHERE type = 'text')");
      subParams.push(JSON.stringify(targetIds));
    }

    if (options.adapter !== undefined) {
      subWhere.push("adapter = ?");
      subParams.push(options.adapter);
    }

    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    if (resolvedProjectPath !== undefined) {
      const { clause, param } = buildNormalizedPathLikeClause("project_path", resolvedProjectPath);
      subWhere.push(clause);
      subParams.push(param);
    }

    if (options.timeRange !== undefined) {
      const range = resolveTimeRange(options.timeRange);
      if (range) {
        if (range.start !== null) {
          subWhere.push("last_active_at >= ?");
          subParams.push(range.start);
        }
        if (range.end !== null) {
          subWhere.push("last_active_at <= ?");
          subParams.push(range.end);
        }
      }
    }

    if (subWhere.length > 0) {
      sessionSubquery += " WHERE " + subWhere.join(" AND ");
    }

    const sessionLimit =
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.min(Math.max(1, Math.floor(options.limit)), Number.MAX_SAFE_INTEGER)
        : options.sessionIds === undefined
          ? 30
          : undefined;

    if (sessionLimit !== undefined) {
      sessionSubquery += " ORDER BY last_active_at DESC";
      sessionSubquery += " LIMIT ?";
      subParams.push(sessionLimit);
    }

    let toolFilterSql = "";
    const toolFilterParams: SQLInputValue[] = [];
    if (options.serverName !== undefined) {
      if (options.serverName === "native") {
        toolFilterSql += " AND (st.server_name IS NULL OR st.server_name = 'native')";
      } else {
        toolFilterSql += " AND st.server_name = ?";
        toolFilterParams.push(options.serverName);
      }
    }
    if (options.toolName !== undefined) {
      toolFilterSql += " AND st.tool_name = ?";
      toolFilterParams.push(options.toolName);
    }

    const statsSql = buildToolUsageStatsSql(sessionSubquery, toolFilterSql);
    const rows = this.db.prepare(statsSql).all(...subParams, ...toolFilterParams) as any[];

    const thrashSql = buildThrashStatsSql(sessionSubquery, toolFilterSql);
    const thrashRows = this.db
      .prepare(thrashSql)
      .all(...subParams, ...toolFilterParams, thrashThreshold, thrashThreshold) as any[];

    const allTools: PerToolStat[] = rows.map((r) => ({
      serverName: r.server_name,
      toolName: r.tool_name,
      totalCalls: Number(r.total_calls || 0),
      errorCount: Number(r.error_count || 0),
      successCount: Number(r.success_count || 0),
      pendingCount: Number(r.pending_count || 0),
      failureRate: Number(r.failure_rate || 0),
      avgDurationMs: Number(r.avg_duration_ms || 0),
      maxDurationMs: r.max_duration_ms === null || r.max_duration_ms === undefined ? null : Number(r.max_duration_ms),
      distinctSessions: Number(r.distinct_sessions || 0),
    }));

    const thrashingTools: ThrashingTool[] = thrashRows.map((r) => ({
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      serverName: r.server_name,
      toolName: r.tool_name,
      consecutiveFailures: Number(r.consecutive_failures || 0),
      sampleError: r.sample_error ?? undefined,
    }));

    const allThrashingKeys = new Set(thrashingTools.map((t) => `${t.serverName}::${t.toolName}`));
    let filteredTools = allTools;
    if (options.minCalls !== undefined && options.minCalls > 0) {
      const minCalls = options.minCalls;
      filteredTools = filteredTools.filter((t) => t.totalCalls >= minCalls);
    }
    if (options.onlyThrashing === true) {
      filteredTools = filteredTools.filter((t) => allThrashingKeys.has(`${t.serverName}::${t.toolName}`));
    }
    filteredTools.sort(TOOL_USAGE_SORT_MAP[sortBy]);

    let totalCalls = 0;
    let totalErrors = 0;
    const includedToolKeys = new Set<string>();
    for (const t of filteredTools) {
      totalCalls += t.totalCalls;
      totalErrors += t.errorCount;
      includedToolKeys.add(`${t.serverName}::${t.toolName}`);
    }
    const filteredThrashingTools = thrashingTools.filter((t) => includedToolKeys.has(`${t.serverName}::${t.toolName}`));

    return buildToolUsageReport(filteredTools, filteredThrashingTools, totalCalls, totalErrors);
  }

  getTurnsByIds(ids: readonly number[]): Map<number, HydratedTurnRow> {
    const result = new Map<number, HydratedTurnRow>();
    if (!ids || ids.length === 0) {
      return result;
    }
    const seen = new Set<number>();
    const uniqueIds: number[] = [];
    for (const id of ids) {
      if (Number.isSafeInteger(id) && !seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }
    if (uniqueIds.length === 0) {
      return result;
    }

    const sql = `
      SELECT
        t.id AS turn_id,
        t.session_id,
        t.turn_index,
        t.user_prompt,
        t.assistant_response,
        t.tool_count,
        t.error_count,
        t.duration_ms,
        t.input_tokens,
        t.output_tokens,
        t.thinking_tokens,
        s.adapter,
        s.parent_id,
        s.root_id,
        s.lifecycle_status
      FROM transcript_turns t
      JOIN sessions s ON t.session_id = s.id
      WHERE t.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?) WHERE type = 'integer')
        AND t.is_undone = 0
    `;
    const rows = this.db.prepare(sql).all(JSON.stringify(uniqueIds)) as Array<{
      turn_id: number;
      session_id: string;
      turn_index: number;
      user_prompt: string;
      assistant_response: string | null;
      tool_count: number | null;
      error_count: number | null;
      duration_ms: number | null;
      input_tokens: number | null;
      output_tokens: number | null;
      thinking_tokens: number | null;
      adapter: string | null;
      parent_id: string | null;
      root_id: string | null;
      lifecycle_status: string | null;
    }>;

    for (const r of rows) {
      const turnId = Number(r.turn_id);
      result.set(turnId, {
        turnId,
        sessionId: r.session_id,
        turnIndex: r.turn_index,
        userPrompt: r.user_prompt,
        assistantResponse: r.assistant_response ?? "",
        toolCount: Number(r.tool_count ?? 0),
        errorCount: Number(r.error_count ?? 0),
        durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
        inputTokens: Number(r.input_tokens ?? 0),
        outputTokens: Number(r.output_tokens ?? 0),
        thinkingTokens: Number(r.thinking_tokens ?? 0),
        adapter: r.adapter ?? null,
        parentId: r.parent_id ?? null,
        rootId: r.root_id ?? null,
        lifecycle: r.lifecycle_status ?? null,
      });
    }
    return result;
  }

  searchTurnsVector(
    queryVector: VectorInput,
    limit: number,
    options: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
      hydrateFullText?: boolean;
    } = {},
  ): VectorSearchResult[] {
    const floatVec = normalizeQueryVector(queryVector);
    const k = Number.isFinite(limit) ? Math.floor(limit) : 0;
    if (k <= 0) {
      return [];
    }

    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    const filter = options.filter;
    const hasSqlFilter = hasTurnSqlFilters(resolvedProjectPath, filter);

    let allowedTurnIds: Set<number> | null = null;
    if (hasSqlFilter) {
      let filterSql = `
        SELECT t.id
        FROM transcript_turns t
        JOIN sessions s ON t.session_id = s.id
        WHERE t.is_undone = 0
      `;
      const filterParams: any[] = [];
      filterSql = applySqliteTurnFilters(resolvedProjectPath, filter, filterSql, filterParams);
      const candidateRows = this.db.prepare(filterSql).all(...filterParams) as Array<{ id: number }>;
      allowedTurnIds = new Set<number>();
      for (let i = 0; i < candidateRows.length; i++) {
        allowedTurnIds.add(Number(candidateRows[i].id));
      }
      if (allowedTurnIds.size === 0) {
        return [];
      }
    }

    const hits = this.vectorIndex.search(this.db, this.vectorEpoch, floatVec, k, allowedTurnIds);
    if (hits.length === 0) {
      return [];
    }

    const hydrateFullText = options.hydrateFullText !== false;
    const hydratedById = hydrateFullText ? this.getTurnsByIds(hits.map((h) => h.turnId)) : null;

    const rowById = new Map<
      number,
      {
        id: number;
        session_id: string;
        turn_index: number;
        user_prompt?: string;
        assistant_snippet?: string | null;
        created_at: number;
        title: string;
        role: string | null;
        project_path: string | null;
      }
    >();

    const textSelect = hydrateFullText
      ? ""
      : "SUBSTR(t.user_prompt, 1, 500) AS user_prompt, SUBSTR(t.assistant_response, 1, 200) AS assistant_snippet,";

    const BATCH_SIZE = 500;
    for (let i = 0; i < hits.length; i += BATCH_SIZE) {
      const chunk = hits.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      const ids = chunk.map((h) => h.turnId);
      const hydrateSql = `
        SELECT t.id, t.session_id, t.turn_index,
               ${textSelect}
               t.created_at, s.title, s.role, s.project_path
        FROM transcript_turns t
        JOIN sessions s ON t.session_id = s.id
        WHERE t.id IN (${placeholders})
      `;
      const rows = this.db.prepare(hydrateSql).all(...ids) as Array<{
        id: number;
        session_id: string;
        turn_index: number;
        user_prompt?: string;
        assistant_snippet?: string | null;
        created_at: number;
        title: string;
        role: string | null;
        project_path: string | null;
      }>;
      for (const row of rows) {
        rowById.set(Number(row.id), row);
      }
    }

    const results: VectorSearchResult[] = [];
    for (const hit of hits) {
      const row = rowById.get(hit.turnId);
      if (!row) continue;
      if (hydratedById !== null) {
        const h = hydratedById.get(hit.turnId);
        if (!h) continue;
        results.push({
          turnId: hit.turnId,
          sessionId: row.session_id,
          turnIndex: row.turn_index,
          title: row.title,
          role: row.role ?? undefined,
          projectPath: row.project_path,
          similarity: hit.similarity,
          userPrompt: h.userPrompt,
          assistantSnippet: h.assistantResponse,
          createdAt: row.created_at,
        });
      } else {
        results.push({
          turnId: hit.turnId,
          sessionId: row.session_id,
          turnIndex: row.turn_index,
          title: row.title,
          role: row.role ?? undefined,
          projectPath: row.project_path,
          similarity: hit.similarity,
          userPrompt: row.user_prompt ?? "",
          assistantSnippet: row.assistant_snippet ?? "",
          createdAt: row.created_at,
        });
      }
    }

    return results;
  }

  searchTurnsFTS(
    queryText: string,
    limit: number,
    options: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
      hydrateFullText?: boolean;
    } = {},
  ): FTSSearchResult[] {
    const k = normalizePositiveLimit(limit);
    if (k <= 0) {
      return [];
    }

    const onlyUserPrompts = options.filter?.onlyUserPrompts === true;
    const ftsExpression = sanitizeFts5Query(queryText, onlyUserPrompts);
    if (!ftsExpression) {
      return [];
    }

    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    const hydrateFullText = options.hydrateFullText !== false;
    const textSelect = hydrateFullText
      ? ""
      : "SUBSTR(t.user_prompt, 1, 500) AS user_prompt, SUBSTR(t.assistant_response, 1, 200) AS assistant_snippet,";

    let sql = `
      SELECT f.rowid, ${textSelect}
             bm25(transcript_turns_fts, 2.0, 1.0) as rank,
             t.session_id, t.turn_index, t.created_at,
             s.title, s.role, s.project_path
      FROM transcript_turns_fts f
      JOIN transcript_turns t ON f.rowid = t.id
      JOIN sessions s ON t.session_id = s.id
      WHERE transcript_turns_fts MATCH ? AND t.is_undone = 0
    `;
    const params: any[] = [ftsExpression];
    sql = applySqliteTurnFilters(resolvedProjectPath, options.filter, sql, params);

    sql += " ORDER BY rank LIMIT ?";
    params.push(k);

    const rows = this.db.prepare(sql).all(...params) as any[];
    if (rows.length === 0) {
      return [];
    }

    if (hydrateFullText) {
      const hydratedById = this.getTurnsByIds(rows.map((r) => Number(r.rowid)));
      const results: FTSSearchResult[] = [];
      for (const r of rows) {
        const turnId = Number(r.rowid);
        const h = hydratedById.get(turnId);
        if (!h) continue;
        results.push({
          turnId,
          sessionId: r.session_id,
          turnIndex: r.turn_index,
          title: r.title,
          role: r.role ?? undefined,
          projectPath: r.project_path,
          rank: r.rank,
          userPrompt: h.userPrompt,
          assistantSnippet: h.assistantResponse,
          createdAt: r.created_at,
        });
      }
      return results;
    }

    return rows.map((r) => ({
      turnId: Number(r.rowid),
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      title: r.title,
      role: r.role ?? undefined,
      projectPath: r.project_path,
      rank: r.rank,
      userPrompt: r.user_prompt,
      assistantSnippet: r.assistant_snippet ?? "",
      createdAt: r.created_at,
    }));
  }

  getActiveProjectPath(): string | undefined {
    const row = this.db
      .prepare("SELECT project_path FROM sessions WHERE project_path IS NOT NULL ORDER BY last_active_at DESC LIMIT 1")
      .get() as { project_path: string } | undefined;
    return row?.project_path;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeDatabase(this.db);
    } finally {
      this.vectorIndex.clear();
    }
  }
}
