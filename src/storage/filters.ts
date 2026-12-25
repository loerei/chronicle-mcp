import { ToolDomainError } from "../adapters/types.js";
import type { SearchHistoryFilter, StepFilterOptions } from "./types.js";

export interface TimeRangeBounds {
  start: number | null;
  end: number | null;
}

export type NormalizedPathColumn = "file_path" | "st.file_path" | "s.project_path" | "project_path" | "je.value";

const NORMALIZED_PATH_COLUMN_SQL: Record<NormalizedPathColumn, string> = {
  file_path: "file_path",
  "st.file_path": "st.file_path",
  "s.project_path": "s.project_path",
  project_path: "project_path",
  "je.value": "je.value",
};

export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

export function buildNormalizedPathLikeClause(
  columnExpr: NormalizedPathColumn,
  value: string,
): { clause: string; param: string } {
  if (!Object.hasOwn(NORMALIZED_PATH_COLUMN_SQL, columnExpr)) {
    throw new RangeError(`Unsupported normalized path column: ${String(columnExpr)}`);
  }
  const safeColumn = NORMALIZED_PATH_COLUMN_SQL[columnExpr];
  const normalized = value.replaceAll("\\", "/").toLowerCase();
  return {
    clause: `REPLACE(LOWER(${safeColumn}), char(92), '/') LIKE ? ESCAPE '\\'`,
    param: `%${escapeLikePattern(normalized)}%`,
  };
}

const STEP_ALIAS_SQL: Record<"" | "st", string> = {
  "": "",
  st: "st.",
};

export function buildStepFilterClauses(
  options: StepFilterOptions,
  sql: string,
  params: unknown[],
  alias: "" | "st" = "",
): string {
  if (!Object.hasOwn(STEP_ALIAS_SQL, alias)) {
    throw new RangeError(`Unsupported step table alias: ${String(alias)}`);
  }
  const p = STEP_ALIAS_SQL[alias];
  const filePathCol: NormalizedPathColumn = alias === "st" ? "st.file_path" : "file_path";

  if (!options.includeUndone) {
    sql += ` AND ${p}is_undone = 0`;
  }
  if (options.category !== undefined) {
    sql += ` AND ${p}category = ?`;
    params.push(options.category);
  }
  if (options.kind !== undefined) {
    sql += ` AND ${p}kind = ?`;
    params.push(options.kind);
  }
  if (options.type !== undefined) {
    sql += ` AND ${p}type = ?`;
    params.push(options.type);
  }
  if (options.status !== undefined) {
    sql += ` AND ${p}status = ?`;
    params.push(options.status);
  }
  if (options.exitCode !== undefined) {
    sql += ` AND ${p}exit_code = ?`;
    params.push(options.exitCode);
  }
  if (options.nonZeroExitOnly === true) {
    sql += ` AND ${p}exit_code IS NOT NULL AND ${p}exit_code != 0`;
  }
  if (options.minDurationMs !== undefined) {
    sql += ` AND ${p}tool_duration_ms IS NOT NULL AND ${p}tool_duration_ms >= ?`;
    params.push(options.minDurationMs);
  }
  if (options.subagentSessionId !== undefined) {
    sql += ` AND ${p}subagent_session_id = ?`;
    params.push(options.subagentSessionId);
  }
  if (options.filePath !== undefined) {
    const { clause, param } = buildNormalizedPathLikeClause(filePathCol, options.filePath);
    sql += ` AND ${clause}`;
    params.push(param);
  }
  if (options.toolName !== undefined) {
    if (Array.isArray(options.toolName)) {
      if (options.toolName.length === 0) {
        sql += ` AND 1 = 0`;
      } else {
        const placeholders = options.toolName.map(() => "?").join(",");
        sql += ` AND ${p}tool_name IN (${placeholders})`;
        params.push(...options.toolName);
      }
    } else {
      sql += ` AND ${p}tool_name = ?`;
      params.push(options.toolName);
    }
  }
  if (options.serverName !== undefined) {
    if (options.serverName === "native") {
      sql += ` AND (${p}server_name IS NULL OR ${p}server_name = 'native')`;
    } else {
      sql += ` AND ${p}server_name = ?`;
      params.push(options.serverName);
    }
  }
  if (options.timeRange !== undefined) {
    const range = resolveTimeRange(options.timeRange);
    if (range) {
      if (range.start !== null) {
        sql += ` AND ${p}created_at >= ?`;
        params.push(range.start);
      }
      if (range.end !== null) {
        sql += ` AND ${p}created_at <= ?`;
        params.push(range.end);
      }
    }
  }
  return sql;
}

export function hasTurnSqlFilters(
  resolvedProjectPath: string | undefined,
  filter: SearchHistoryFilter | undefined,
): boolean {
  return (
    resolvedProjectPath !== undefined ||
    filter?.adapter !== undefined ||
    filter?.sessionId !== undefined ||
    filter?.rootId !== undefined ||
    filter?.onlyRoot === true ||
    filter?.role !== undefined ||
    filter?.hasErrors !== undefined ||
    filter?.onlySubagents === true ||
    filter?.timeRange !== undefined
  );
}

export function applySqliteTurnFilters(
  resolvedProjectPath: string | undefined,
  filter: SearchHistoryFilter | undefined,
  sql: string,
  params: unknown[],
): string {
  if (resolvedProjectPath !== undefined) {
    const { clause, param } = buildNormalizedPathLikeClause("s.project_path", resolvedProjectPath);
    sql += ` AND ${clause}`;
    params.push(param);
  }

  if (filter?.adapter !== undefined) {
    sql += " AND s.adapter = ?";
    params.push(filter.adapter);
  }

  if (filter?.sessionId !== undefined) {
    sql += " AND s.id = ?";
    params.push(filter.sessionId);
  }

  if (filter?.rootId !== undefined) {
    sql += " AND s.root_id = ?";
    params.push(filter.rootId);
  }

  if (filter?.onlyRoot === true) {
    sql += " AND s.parent_id IS NULL";
  }

  if (filter?.role !== undefined) {
    sql += ` AND LOWER(s.role) LIKE ? ESCAPE '\\'`;
    params.push(`%${escapeLikePattern(filter.role.toLowerCase())}%`);
  }

  if (filter?.hasErrors === true) {
    sql += " AND t.error_count > 0";
  } else if (filter?.hasErrors === false) {
    sql += " AND (t.error_count IS NULL OR t.error_count = 0)";
  }

  if (filter?.onlySubagents === true) {
    sql += " AND s.parent_id IS NOT NULL";
  }

  if (filter?.timeRange !== undefined) {
    const range = resolveTimeRange(filter.timeRange);
    if (range) {
      if (range.start !== null) {
        sql += " AND t.created_at >= ?";
        params.push(range.start);
      }
      if (range.end !== null) {
        sql += " AND t.created_at <= ?";
        params.push(range.end);
      }
    }
  }

  return sql;
}

/**
 * Sanitizes and formats a raw text string into a safe SQLite FTS5 MATCH expression.
 * Escapes internal quotes, strips empty tokens, and supports column-group isolation.
 */
export function sanitizeFts5Query(queryText: string, onlyUserPrompts = false): string | null {
  if (!queryText || queryText.trim().length === 0) {
    return null;
  }
  const tokens = queryText
    .replace(/[^\p{L}\p{N}_\-./:\\]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (tokens.length === 0) {
    return null;
  }

  const quotedTokens = tokens.map((token) => `"${token.replaceAll('"', '""')}"`);

  if (onlyUserPrompts) {
    return `user_prompt : ( ${quotedTokens.join(" ")} )`;
  }
  return quotedTokens.join(" ");
}

const SINGLE_ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:?\d{2})?$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PARTS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?$/;
const BOUND_TOKEN_PATTERN =
  "(?:\\d+|\\d{4}-\\d{2}-\\d{2}(?:[Tt ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:[Zz]|[+-]\\d{2}:?\\d{2})?)?)";
const COLON_RANGE_RE = new RegExp(`^(${BOUND_TOKEN_PATTERN})?\\s*:\\s*(${BOUND_TOKEN_PATTERN})?$`);

function invalidTimeRangeError(input: string, detail?: string): ToolDomainError {
  const suffix = detail ? `: ${detail}.` : ".";
  return new ToolDomainError(
    "INVALID_TIME_RANGE",
    `Invalid timeRange "${input}"${suffix} Expected ISO-8601 range separated by ".." or ":" (e.g., "2026-06-20..2026-06-22").`,
  );
}

export function validateCalendarDate(y: number, m: number, d: number, datePart: string, originalInput: string): void {
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    throw invalidTimeRangeError(originalInput);
  }
  const canonical = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(canonical.getTime()) || !canonical.toISOString().startsWith(datePart)) {
    throw invalidTimeRangeError(originalInput);
  }
}

export interface ParseIsoDateBoundOptions {
  requireTimezone?: boolean;
  allowNumericEpoch?: boolean;
}

export function parseIsoDateBound(
  raw: string,
  isEnd: boolean,
  originalInput: string,
  options?: ParseIsoDateBoundOptions,
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const allowNumericEpoch = options?.allowNumericEpoch ?? true;
  if (/^\d+$/.test(trimmed)) {
    if (!allowNumericEpoch) {
      throw invalidTimeRangeError(
        originalInput,
        "bare numeric epochs are not allowed; use ISO-8601 dates or datetimes",
      );
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) {
      throw invalidTimeRangeError(originalInput);
    }
    if (num >= 1000000000 && num <= 9999999999) {
      return num * 1000;
    }
    return num;
  }

  const dateOnlyMatch = DATE_ONLY_RE.exec(trimmed);
  if (dateOnlyMatch) {
    const y = Number(dateOnlyMatch[1]);
    const m = Number(dateOnlyMatch[2]);
    const d = Number(dateOnlyMatch[3]);
    validateCalendarDate(y, m, d, trimmed, originalInput);
    return isEnd ? Date.UTC(y, m - 1, d, 23, 59, 59, 999) : Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  }

  const isoMatch = ISO_DATETIME_PARTS_RE.exec(trimmed);
  if (isoMatch) {
    if (options?.requireTimezone && isoMatch[8] === undefined && isoMatch[9] === undefined) {
      throw invalidTimeRangeError(originalInput, "timezone offset (Z or ±HH:MM/±HHMM) is required");
    }
    const datePart = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const hh = Number(isoMatch[4]);
    const mm = Number(isoMatch[5]);
    const ss = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;
    if (hh > 23 || mm > 59 || ss > 59) {
      throw invalidTimeRangeError(originalInput);
    }
    if (isoMatch[10] !== undefined && isoMatch[11] !== undefined) {
      const tzH = Number(isoMatch[10]);
      const tzM = Number(isoMatch[11]);
      if (tzH > 23 || tzM > 59) {
        throw invalidTimeRangeError(originalInput);
      }
    }
    validateCalendarDate(y, m, d, datePart, originalInput);
    const parsed = Date.parse(trimmed.replace(" ", "T"));
    if (Number.isNaN(parsed)) {
      throw invalidTimeRangeError(originalInput);
    }
    return parsed;
  }

  throw invalidTimeRangeError(originalInput);
}

export function parseTimeRange(timeRange: string): TimeRangeBounds | null {
  if (!timeRange?.trim()) {
    return null;
  }
  const trimmed = timeRange.trim();
  let rawStart: string;
  let rawEnd: string;

  if (trimmed.includes("..")) {
    const parts = trimmed.split("..");
    if (parts.length !== 2) {
      throw invalidTimeRangeError(timeRange);
    }
    rawStart = parts[0];
    rawEnd = parts[1];
  } else {
    if (SINGLE_ISO_DATETIME_RE.test(trimmed)) {
      throw invalidTimeRangeError(timeRange);
    }
    const match = COLON_RANGE_RE.exec(trimmed);
    if (!match) {
      throw invalidTimeRangeError(timeRange);
    }
    rawStart = match[1] ?? "";
    rawEnd = match[2] ?? "";
  }

  const start = parseIsoDateBound(rawStart, false, timeRange);
  const end = parseIsoDateBound(rawEnd, true, timeRange);

  if (start === null && end === null) {
    throw invalidTimeRangeError(timeRange);
  }
  if (start !== null && end !== null && start > end) {
    throw invalidTimeRangeError(timeRange, "start must be less than or equal to end");
  }

  return { start, end };
}

export function resolveTimeRange(input?: string | TimeRangeBounds): TimeRangeBounds | null {
  if (input === undefined) {
    return null;
  }
  if (typeof input === "string") {
    return parseTimeRange(input);
  }
  const start = input.start ?? null;
  const end = input.end ?? null;
  if (start === null && end === null) {
    throw new ToolDomainError("INVALID_TIME_RANGE", "Invalid timeRange: provide start, end, or both.");
  }
  if (start !== null && !Number.isSafeInteger(start)) {
    throw new ToolDomainError("INVALID_TIME_RANGE", `Invalid timeRange start bound: ${String(start)}`);
  }
  if (end !== null && !Number.isSafeInteger(end)) {
    throw new ToolDomainError("INVALID_TIME_RANGE", `Invalid timeRange end bound: ${String(end)}`);
  }
  if (start !== null && end !== null && start > end) {
    throw new ToolDomainError("INVALID_TIME_RANGE", "Invalid timeRange: start must be less than or equal to end.");
  }
  return { start, end };
}
