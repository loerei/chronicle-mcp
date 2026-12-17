import type { GetStepsOptions, SearchHistoryFilter } from "./types.js";

export function buildStepFilterClauses(options: GetStepsOptions, sql: string, params: unknown[]): string {
  if (options.category !== undefined) {
    sql += ` AND category = ?`;
    params.push(options.category);
  }
  if (options.kind !== undefined) {
    sql += ` AND kind = ?`;
    params.push(options.kind);
  }
  if (options.status !== undefined) {
    sql += ` AND status = ?`;
    params.push(options.status);
  }
  if (options.filePath !== undefined) {
    sql += ` AND REPLACE(LOWER(file_path), char(92), '/') LIKE ?`;
    params.push(`%${options.filePath.replaceAll("\\", "/").toLowerCase()}%`);
  }
  if (options.toolName !== undefined) {
    if (Array.isArray(options.toolName)) {
      if (options.toolName.length === 0) {
        sql += ` AND 1 = 0`;
      } else {
        const placeholders = options.toolName.map(() => "?").join(",");
        sql += ` AND tool_name IN (${placeholders})`;
        params.push(...options.toolName);
      }
    } else {
      sql += ` AND tool_name = ?`;
      params.push(options.toolName);
    }
  }
  if (options.serverName !== undefined) {
    sql += ` AND server_name = ?`;
    params.push(options.serverName);
  }
  return sql;
}

export function applySqliteTurnFilters(
  resolvedProjectPath: string | undefined,
  filter: SearchHistoryFilter | undefined,
  sql: string,
  params: unknown[],
): string {
  if (resolvedProjectPath !== undefined) {
    sql += " AND LOWER(s.project_path) LIKE ?";
    params.push(`%${resolvedProjectPath.toLowerCase()}%`);
  }

  if (filter?.role !== undefined) {
    sql += " AND LOWER(s.role) LIKE ?";
    params.push(`%${filter.role.toLowerCase()}%`);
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
    const range = parseTimeRange(filter.timeRange);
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

export function parseTimeRange(timeRange: string): { start: number | null; end: number | null } | null {
  const parts = timeRange.split(":");
  if (parts.length !== 2) return null;
  const parseVal = (val: string): number | null => {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number.parseInt(trimmed, 10);
      if (num >= 1000000000 && num <= 9999999999) {
        return num * 1000;
      }
      return num;
    }
    const date = new Date(trimmed);
    if (!Number.isNaN(date.getTime())) {
      return date.getTime();
    }
    return null;
  };
  return {
    start: parseVal(parts[0]),
    end: parseVal(parts[1]),
  };
}
