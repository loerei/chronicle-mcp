import type {
  SessionBenchmarkMetrics,
  SessionData,
  SessionRelationshipNode,
  SessionRelationshipResult,
  ToolUsageReport,
} from "./adapters/types.js";
import type { ProjectSummary, QueryStepsResult } from "./storage/types.js";

export const SESSION_FIELDS = [
  "id",
  "title",
  "projectPath",
  "totalTurns",
  "totalSteps",
  "totalTokens",
  "createdAt",
  "lastActiveAt",
  "firstPrompt",
  "filesTouched",
  "artifacts",
  "errorCount",
  "role",
  "adapter",
  "metadata",
  "lifecycle",
  "parentId",
  "rootId",
  "depth",
] as const;
export type SessionField = (typeof SESSION_FIELDS)[number];

export const SEARCH_FIELDS = [
  "sessionId",
  "turnIndex",
  "score",
  "title",
  "role",
  "projectPath",
  "matchedUserPrompt",
  "matchedAssistantSnippet",
  "snippet",
  "createdAt",
  "conversationLink",
] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];

export const STEP_FIELDS = [
  "sessionId",
  "turnIndex",
  "stepIndex",
  "category",
  "kind",
  "type",
  "status",
  "toolName",
  "serverName",
  "filePath",
  "exitCode",
  "durationMs",
  "subagentSessionId",
  "createdAt",
  "content",
  "input",
  "output",
  "error",
] as const;
export type StepField = (typeof STEP_FIELDS)[number];

export const BENCHMARK_FIELDS = [
  "sessionId",
  "title",
  "adapter",
  "role",
  "projectPath",
  "totalTurns",
  "totalSteps",
  "durationMs",
  "totalTokens",
  "inputTokens",
  "outputTokens",
  "cacheHitTokens",
  "cacheMissTokens",
  "costSavingsPercent",
  "errorCount",
  "toolCount",
  "topTools",
] as const;
export type BenchmarkField = (typeof BENCHMARK_FIELDS)[number];

export type ProjectFieldsEntity = "search" | "session" | "step" | "benchmark";

export interface SearchHistorySummaryItem {
  sessionId?: string;
  turnIndex?: number;
  title?: string;
  role?: string;
  projectPath?: string | null;
  matchedUserPrompt?: string;
  matchedAssistantSnippet?: string;
  matchedField?: "user" | "assistant";
}

function assertValidBudgetLimit(limit: number | null | undefined, name: string): void {
  if (limit !== undefined && limit !== null && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new RangeError(`${name} must be a non-negative safe integer or null, got ${String(limit)}.`);
  }
}

/**
 * Slices a string to at most `maxChars` UTF-16 code units without leaving a
 * dangling trailing UTF-16 high surrogate (U+D800..U+DBFF).
 */
export function sliceSafeUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let sliced = text.slice(0, maxChars);
  if (/[\uD800-\uDBFF]$/.test(sliced)) {
    sliced = sliced.slice(0, -1);
  }
  return sliced;
}

/**
 * Truncates a field value to `maxFieldChars` UTF-16 code units.
 * `0` or `null` (or `undefined`) returns verbatim text.
 */
export function truncateField(text: string, maxFieldChars?: number | null): string {
  assertValidBudgetLimit(maxFieldChars, "maxFieldChars");
  if (maxFieldChars === undefined || maxFieldChars === null || maxFieldChars === 0) {
    return text;
  }
  if (text.length <= maxFieldChars) {
    return text;
  }
  const sliced = sliceSafeUtf16(text, maxFieldChars);
  return `${sliced}[truncated: showing ${sliced.length}/${text.length} chars; pass maxFieldChars=0 for full]`;
}

/**
 * Enforces an overall character budget on formatted output text.
 * `0` or `null` (or `undefined`) returns full output.
 */
export function applyTotalCharBudget(text: string, maxTotalChars?: number | null, resumeHint?: string): string {
  assertValidBudgetLimit(maxTotalChars, "maxTotalChars");
  if (maxTotalChars === undefined || maxTotalChars === null || maxTotalChars === 0) {
    return text;
  }
  if (text.length <= maxTotalChars) {
    return text;
  }
  const sliced = sliceSafeUtf16(text, maxTotalChars);
  const hint = resumeHint ? `; ${resumeHint}` : "; pass maxTotalChars=0 for full";
  return `${sliced}\n[truncated: showing ${sliced.length}/${text.length} chars${hint}]`;
}

/**
 * Collapses newlines/tabs into single spaces and escapes Markdown pipe characters.
 */
export function escapeMdTableCell(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\|/g, "\\|");
}

export function shortId(id?: string | null): string {
  if (!id) return "unknown";
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function cleanTitle(title?: string | null, maxLen: number | null = 70): string {
  assertValidBudgetLimit(maxLen, "maxLen");
  if (!title) return "";
  const clean = title.replace(/\s+/g, " ").trim();
  if (maxLen === null || maxLen === 0 || clean.length <= maxLen) return clean;
  if (maxLen <= 3) return sliceSafeUtf16(clean, maxLen);
  return `${sliceSafeUtf16(clean, maxLen - 3)}...`;
}

export function computeCostSavingsPercent(
  cumulativeInputTokens: number,
  cacheHitTokens: number,
  cacheMissTokens: number,
): number {
  if (cumulativeInputTokens <= 0) return 0;
  return (1 - (cacheMissTokens + 0.1 * cacheHitTokens) / cumulativeInputTokens) * 100;
}

const FORBIDDEN_PROPERTIES = new Set(["__proto__", "constructor", "prototype"]);

const SEARCH_FIELD_WHITELIST = new Set<string>(SEARCH_FIELDS);
const SESSION_FIELD_WHITELIST = new Set<string>(SESSION_FIELDS);
const STEP_FIELD_WHITELIST = new Set<string>(STEP_FIELDS);
const BENCHMARK_FIELD_WHITELIST = new Set<string>(BENCHMARK_FIELDS);

const DEFAULT_SEARCH_COMPACT_FIELDS = ["sessionId", "turnIndex", "score", "snippet", "role", "projectPath"];

const DEFAULT_SESSION_COMPACT_FIELDS = ["id", "title", "projectPath", "totalTurns", "totalSteps", "role"];

/**
 * Wraps untrusted content in a dynamic backtick fence (at least 3 backticks, or
 * max contiguous backtick run + 1) so embedded backticks cannot break out.
 */
export function wrapMarkdownFence(content: string, info = ""): string {
  const text = content ?? "";
  let maxRun = 0;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) {
        maxRun = m.length;
      }
    }
  }
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return `${fence}${info}\n${text}\n${fence}`;
}

/**
 * Sanitizes multi-line text into a single line and truncates safely without breaking UTF-16 surrogate pairs.
 * `0` or `null` returns the cleaned string verbatim without truncation.
 */
export function sanitizeSnippet(text?: string | null, maxSnippetChars: number | null = 120): string {
  assertValidBudgetLimit(maxSnippetChars, "maxSnippetChars");
  if (!text) {
    return "";
  }
  const clean = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (maxSnippetChars === null || maxSnippetChars === 0 || clean.length <= maxSnippetChars) {
    return clean;
  }

  return `${sliceSafeUtf16(clean, maxSnippetChars)}...`;
}

function selectSearchSnippet(item: SearchHistorySummaryItem): string {
  if (item.matchedField === "assistant") {
    return item.matchedAssistantSnippet || item.matchedUserPrompt || item.title || "";
  }
  return item.matchedUserPrompt || item.matchedAssistantSnippet || item.title || "";
}

/**
 * Formats search results into a compact 1-line numbered markdown list.
 */
export function formatSearchHistoryMarkdown(
  query: string,
  results: SearchHistorySummaryItem[],
  mode = "hybrid",
  maxFieldChars: number | null = 120,
): string {
  const safeQuery = query.replace(/[\r\n\t]+/g, " ");
  if (!results || results.length === 0) {
    return `No matching history turns found for "${safeQuery}".`;
  }

  let markdown = `# Search Results for "${safeQuery}" (${results.length} hits, mode: ${mode})\n\n`;

  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    const sid = shortId(item.sessionId);
    const turnIndex = item.turnIndex ?? 0;

    let scopeLabel = "unknown";
    if (item.role) {
      scopeLabel = `role:${item.role}`;
    } else if (item.projectPath) {
      const parts = item.projectPath.split(/[/\\]/).filter(Boolean);
      scopeLabel = parts.length > 0 ? parts[parts.length - 1] : "unknown";
    }

    const rawSnippet = selectSearchSnippet(item);
    const snippet = sanitizeSnippet(rawSnippet, maxFieldChars);

    markdown += `${i + 1}. [${sid}:T${turnIndex}] (${scopeLabel}) - "${snippet}"\n`;
  }

  return markdown;
}

/**
 * Formats session records into a compact 1-line numbered markdown list.
 */
export function formatListSessionsMarkdown(
  sessions: SessionData[],
  scope = "all",
  maxFieldChars: number | null = 120,
): string {
  if (!sessions || sessions.length === 0) {
    return "No indexed sessions found.";
  }

  let markdown = `# Indexed Sessions (${sessions.length} sessions, scope: ${scope})\n\n`;

  for (let i = 0; i < sessions.length; i++) {
    const sess = sessions[i];
    const sid = shortId(sess.id);

    let scopeLabel = sess.adapter || "unknown";
    if (sess.projectPath) {
      const parts = sess.projectPath.split(/[/\\]/).filter(Boolean);
      if (parts.length > 0) {
        scopeLabel = parts[parts.length - 1];
      }
    }

    const title = sanitizeSnippet(sess.title || "Untitled Session", maxFieldChars);
    const totalTurns = sess.totalTurns ?? 0;
    const totalSteps = sess.totalSteps ?? 0;
    const errorCount = sess.errorCount ?? 0;

    let errorBadge = "";
    if (errorCount > 0) {
      errorBadge = errorCount === 1 ? ", 1 error" : `, ${errorCount} errors`;
    }

    let statusBadge = "";
    if (sess.lifecycle?.status === "interrupted_mid_turn") {
      statusBadge = ", interrupted";
    } else if (sess.lifecycle?.status === "in_flight") {
      statusBadge = ", in_flight";
    } else if (sess.lifecycle?.status === "orphaned") {
      statusBadge = ", orphaned";
    }

    if (statusBadge && sess.lifecycle?.lastToolExecuted) {
      statusBadge += `, lastTool: ${sanitizeSnippet(sess.lifecycle.lastToolExecuted, maxFieldChars)}`;
    }

    markdown += `${i + 1}. [${sid}] (${scopeLabel}) - "${title}" (${totalTurns} turns, ${totalSteps} steps${errorBadge}${statusBadge})\n`;
  }

  return markdown;
}

/**
 * Formats tool execution statistics (and any thrashing loops) into clean markdown tables.
 */
export function formatToolUsageStatsMarkdown(
  stats?: ToolUsageReport | null,
  maxFieldChars: number | null = 120,
): string {
  if (!stats || !stats.tools || stats.tools.length === 0) {
    return "No tool usage data recorded.";
  }

  const thrashingSet = new Set<string>();
  if (Array.isArray(stats.thrashingTools)) {
    for (const t of stats.thrashingTools) {
      if (t?.serverName && t?.toolName) {
        thrashingSet.add(`${t.serverName}::${t.toolName}`);
      }
    }
  }

  let markdown = "# Tool Usage & Execution Statistics\n\n";
  markdown += "| Tool Name | Server | Calls | Failures | Error Rate (%) | Avg Duration (ms) | Thrashing Loop |\n";
  markdown += "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n";

  let totalCalls = 0;
  for (const tool of stats.tools) {
    const toolName = escapeMdTableCell(tool.toolName || "");
    const serverName = escapeMdTableCell(tool.serverName || "");
    const calls = tool.totalCalls ?? 0;
    const failures = tool.errorCount ?? 0;
    totalCalls += calls;

    const failureRate =
      typeof tool.failureRate === "number" && !Number.isNaN(tool.failureRate)
        ? `${tool.failureRate.toFixed(1)}%`
        : "0.0%";

    const avgDurationMs =
      typeof tool.avgDurationMs === "number" && !Number.isNaN(tool.avgDurationMs)
        ? tool.avgDurationMs.toFixed(1)
        : "0.0";

    const isThrashing = thrashingSet.has(`${tool.serverName}::${tool.toolName}`) ? "YES" : "No";

    markdown += `| ${toolName} | ${serverName} | ${calls} | ${failures} | ${failureRate} | ${avgDurationMs} | ${isThrashing} |\n`;
  }

  const shownTools = stats.tools.length;
  const totalTools =
    stats.summary && typeof stats.summary.totalTools === "number" ? stats.summary.totalTools : shownTools;
  if (stats.summary && typeof stats.summary.totalCalls === "number") {
    totalCalls = stats.summary.totalCalls;
  }

  if (shownTools < totalTools) {
    markdown += `\n**Total Tool Executions**: ${totalCalls} across ${totalTools} matching tools (showing top ${shownTools}).\n`;
  } else {
    markdown += `\n**Total Tool Executions**: ${totalCalls} across ${totalTools} tools.\n`;
  }

  if (Array.isArray(stats.thrashingTools) && stats.thrashingTools.length > 0) {
    markdown += "\n## Thrashing Loops\n\n";
    markdown += "| Tool | Session:Turn | Consecutive Failures | Sample Error |\n";
    markdown += "| :--- | :--- | :---: | :--- |\n";
    for (const t of stats.thrashingTools) {
      const qualifiedTool = escapeMdTableCell(`${t.serverName || ""}::${t.toolName || ""}`);
      const loc = `[${shortId(t.sessionId)}:T${t.turnIndex ?? 0}]`;
      const consecutive = t.consecutiveFailures ?? 0;
      const collapsedError = (t.sampleError ?? "").replace(/[\r\n\t]+/g, " ").trim();
      const truncatedError = truncateField(collapsedError, maxFieldChars);
      const safeError = escapeMdTableCell(truncatedError);
      markdown += `| ${qualifiedTool} | ${loc} | ${consecutive} | ${safeError} |\n`;
    }
  }

  return markdown;
}

/**
 * Formats query_steps results (optional groupBy table plus step rows) into Markdown.
 */
export function formatQueryStepsMarkdown(
  result: QueryStepsResult,
  options: { maxFieldChars?: number | null; groupBy?: string } = {},
): string {
  const maxFieldChars = options.maxFieldChars === undefined ? 120 : options.maxFieldChars;
  const hasGroups = Array.isArray(result.groups) && result.groups.length > 0;
  const hasSteps = Array.isArray(result.steps) && result.steps.length > 0;

  if (!hasGroups && !hasSteps) {
    return "No matching steps found.";
  }

  const lines: string[] = [];
  lines.push(`# Query Steps (${result.totalCount} total${result.hasMore ? ", more available" : ""})`);
  lines.push("");

  if (hasGroups && result.groups) {
    const groupLabel = options.groupBy && options.groupBy !== "none" ? options.groupBy : "key";
    lines.push(`## Summary by ${groupLabel}`);
    lines.push("");
    lines.push(`| Group | Count | Errors |`);
    lines.push(`| :--- | :---: | :---: |`);
    for (const g of result.groups) {
      lines.push(`| ${escapeMdTableCell(g.key)} | ${g.count} | ${g.errorCount} |`);
    }
    lines.push("");
  }

  if (hasSteps) {
    lines.push("| Session:Turn:Step | Category | Tool / File | Status | Duration (ms) | Detail |");
    lines.push("| :--- | :--- | :--- | :--- | :---: | :--- |");
    for (const step of result.steps) {
      const loc = `[${shortId(step.sessionId)}:T${step.turnIndex ?? 0}:S${step.stepIndex}]`;
      const category = escapeMdTableCell(String(step.category ?? ""));
      const toolName = "toolName" in step && step.toolName ? step.toolName : "";
      const serverName = "serverName" in step && step.serverName ? step.serverName : "";
      const filePath = "filePath" in step && step.filePath ? step.filePath : "";
      const target = escapeMdTableCell(
        [serverName && toolName ? `${serverName}::${toolName}` : toolName, filePath].filter(Boolean).join(" "),
      );
      const status = escapeMdTableCell(step.status ?? "");
      const durationMs =
        "toolDurationMs" in step && typeof step.toolDurationMs === "number" ? String(step.toolDurationMs) : "-";
      const rawDetail = ("errorMessage" in step && step.errorMessage) || ("content" in step && step.content) || "";
      const collapsedDetail = rawDetail.replace(/[\r\n\t]+/g, " ").trim();
      const detail = escapeMdTableCell(truncateField(collapsedDetail, maxFieldChars));
      lines.push(`| ${loc} | ${category} | ${target} | ${status} | ${durationMs} | ${detail} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Formats project summaries into a Markdown table.
 */
export function formatProjectsMarkdown(projects: ProjectSummary[], maxFieldChars: number | null = 120): string {
  if (!projects || projects.length === 0) {
    return "No indexed projects found.";
  }

  const lines: string[] = [];
  lines.push(`# Indexed Projects (${projects.length})`);
  lines.push("");
  lines.push("| Project | Active | Sessions | Error Sessions | Turns | Tokens | Adapters |");
  lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :--- |");
  for (const p of projects) {
    const projectLabel = escapeMdTableCell(truncateField(p.projectPath ?? "(none)", maxFieldChars));
    const active = p.isActiveProject ? "YES" : "No";
    const adapters = escapeMdTableCell((p.adapters ?? []).join(", "));
    lines.push(
      `| ${projectLabel} | ${active} | ${p.sessionCount} | ${p.errorSessionCount} | ${p.totalTurns} | ${p.totalTokens.toLocaleString()} | ${adapters} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Resolves a single canonical field value from an entity using explicit mappings.
 */
function resolveFieldValue(item: Record<string, any>, field: string, entityType?: ProjectFieldsEntity): any {
  if (entityType === "search") {
    switch (field) {
      case "sessionId":
        return item.sessionId;
      case "turnIndex":
        return item.turnIndex;
      case "score":
        return item.score;
      case "title":
        return item.title;
      case "role":
        return item.role;
      case "projectPath":
        return item.projectPath;
      case "matchedUserPrompt":
        return item.matchedUserPrompt;
      case "matchedAssistantSnippet":
        return item.matchedAssistantSnippet;
      case "snippet":
        return selectSearchSnippet(item);
      case "createdAt":
        return item.createdAt;
      case "conversationLink":
        return item.conversationLink;
      default:
        return item[field];
    }
  }

  if (entityType === "session") {
    switch (field) {
      case "id":
      case "title":
      case "projectPath":
      case "totalTurns":
      case "totalSteps":
      case "totalTokens":
      case "createdAt":
      case "lastActiveAt":
      case "firstPrompt":
      case "filesTouched":
      case "artifacts":
      case "errorCount":
      case "role":
      case "adapter":
      case "metadata":
      case "lifecycle":
      case "parentId":
      case "rootId":
      case "depth":
        return item[field];
      default:
        return item[field];
    }
  }

  if (entityType === "step") {
    switch (field) {
      case "durationMs":
        return item.durationMs ?? item.toolDurationMs;
      case "error":
        return item.error ?? item.errorMessage;
      case "input":
        return item.input ?? item.toolArgs;
      case "output":
        return item.output ?? item.toolResult;
      default:
        return item[field];
    }
  }

  if (entityType === "benchmark") {
    switch (field) {
      case "inputTokens":
        return item.inputTokens ?? item.cumulativeInputTokens;
      case "outputTokens":
        return item.outputTokens ?? item.estimatedOutputTokens;
      case "totalTokens":
        return item.totalTokens ?? (item.cumulativeInputTokens ?? 0) + (item.estimatedOutputTokens ?? 0);
      case "costSavingsPercent":
        return item.costSavingsPercent ?? item.estimatedCostSavings;
      case "errorCount":
        return item.errorCount ?? item.errorStepsCount;
      case "toolCount":
        return item.toolCount ?? item.toolCallsCount;
      default:
        return item[field];
    }
  }

  return item[field];
}

function getWhitelistForEntity(entityType?: ProjectFieldsEntity): Set<string> | null {
  switch (entityType) {
    case "search":
      return SEARCH_FIELD_WHITELIST;
    case "session":
      return SESSION_FIELD_WHITELIST;
    case "step":
      return STEP_FIELD_WHITELIST;
    case "benchmark":
      return BENCHMARK_FIELD_WHITELIST;
    default:
      return null;
  }
}

/**
 * Safely projects requested keys into newly instantiated plain objects without mutating source objects.
 * Validates forbidden prototype properties and entity whitelist membership before returning `[]` on empty `items`.
 */
export function projectFields<T extends Record<string, any>>(
  items: T[],
  fields?: readonly string[] | string | null,
  entityType?: ProjectFieldsEntity,
): Record<string, any>[] {
  let requestedFields: string[] = [];
  if (typeof fields === "string") {
    requestedFields = fields
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
  } else if (Array.isArray(fields)) {
    requestedFields = fields.map((f) => (typeof f === "string" ? f.trim() : "")).filter(Boolean);
  }

  if (requestedFields.length === 0) {
    if (entityType === "search") {
      requestedFields = DEFAULT_SEARCH_COMPACT_FIELDS;
    } else if (entityType === "session") {
      requestedFields = DEFAULT_SESSION_COMPACT_FIELDS;
    }
  }

  const whitelist = getWhitelistForEntity(entityType);

  if (requestedFields.length > 0) {
    const rejected: string[] = [];
    const validFields: string[] = [];

    for (const f of requestedFields) {
      if (FORBIDDEN_PROPERTIES.has(f) || (whitelist && !whitelist.has(f))) {
        rejected.push(f);
      } else {
        validFields.push(f);
      }
    }

    if (rejected.length > 0) {
      const validHint = whitelist ? ` Valid fields: ${[...whitelist].join(", ")}.` : "";
      throw new RangeError(
        `Invalid projection field(s)${entityType ? ` for "${entityType}"` : ""}: ${rejected.join(", ")}.${validHint}`,
      );
    }

    if (!Array.isArray(items) || items.length === 0) {
      return [];
    }

    return items.map((item) => {
      const projected: Record<string, any> = {};
      for (const f of validFields) {
        projected[f] = resolveFieldValue(item, f, entityType);
      }
      return projected;
    });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  return items.map((item) => {
    const clone: Record<string, any> = {};
    for (const [k, v] of Object.entries(item)) {
      if (!FORBIDDEN_PROPERTIES.has(k)) {
        clone[k] = v;
      }
    }
    return clone;
  });
}

export interface RelationshipMarkdownOptions {
  maxFieldChars?: number | null;
  includeMandate?: boolean;
  includeInbox?: boolean;
}

function formatNodeExtras(n: SessionRelationshipNode, options: RelationshipMarkdownOptions): string {
  const maxFieldChars = options.maxFieldChars === undefined ? 120 : options.maxFieldChars;
  const parts: string[] = [];
  if (options.includeMandate !== false && n.mandate) {
    parts.push(`mandate: "${sanitizeSnippet(n.mandate, maxFieldChars)}"`);
  }
  if (options.includeInbox !== false && n.inbox) {
    const pending = n.inbox.pendingCount ?? 0;
    if (Array.isArray(n.inbox.undelivered) && n.inbox.undelivered.length > 0) {
      const summaries = n.inbox.undelivered.map((item) => {
        const who = item.sender ? `${item.sender}: ` : "";
        const body = sanitizeSnippet(item.content ?? "", maxFieldChars);
        return `${who}"${body}"`;
      });
      parts.push(`inbox: ${pending} pending [${summaries.join("; ")}]`);
    } else {
      parts.push(`inbox: ${pending} pending`);
    }
  }
  return parts.length > 0 ? ` {${parts.join(" | ")}}` : "";
}

function renderRelationshipChildrenNodes(
  nodes: SessionRelationshipNode[],
  prefix: string,
  options: RelationshipMarkdownOptions,
): string[] {
  const titleMax = options.maxFieldChars === undefined ? 70 : options.maxFieldChars;
  const lines: string[] = [];
  nodes.forEach((node, idx) => {
    const isLast = idx === nodes.length - 1;
    const branch = isLast ? "└── " : "├── ";
    const nextPrefix = prefix + (isLast ? "    " : "│   ");
    const link = `[${shortId(node.id)}](conversation://${node.id})`;
    const roleStr = node.role ? ` [${node.role}]` : "";
    const titleStr = node.title ? ` - "${cleanTitle(node.title, titleMax)}"` : "";
    const statusStr = node.lifecycle?.status ? ` (${node.lifecycle.status})` : "";
    const extras = formatNodeExtras(node, options);
    lines.push(`${prefix}${branch}${link}${roleStr}${titleStr}${statusStr}${extras}`);
    if (node.children && node.children.length > 0) {
      lines.push(...renderRelationshipChildrenNodes(node.children, nextPrefix, options));
    }
  });
  return lines;
}

/**
 * Formats a session relationship hierarchy into a compact Markdown tree.
 */
export function formatRelationshipTreeMarkdown(
  rel: SessionRelationshipResult,
  options: RelationshipMarkdownOptions = {},
): string {
  const titleMax = options.maxFieldChars === undefined ? 70 : options.maxFieldChars;
  const nodeLabel = (n: SessionRelationshipNode, tag?: string) => {
    const link = `[${shortId(n.id)}](conversation://${n.id})`;
    const tagStr = tag ? ` **${tag}**` : "";
    const roleStr = n.role ? ` [role: ${n.role}]` : "";
    const titleStr = n.title ? ` - "${cleanTitle(n.title, titleMax)}"` : "";
    const statusStr = n.lifecycle?.status ? ` (${n.lifecycle.status})` : "";
    const extras = formatNodeExtras(n, options);
    return `${link}${tagStr}${roleStr}${titleStr}${statusStr}${extras}`;
  };

  const lines: string[] = [];
  lines.push(`# Session Hierarchy for \`${rel.sessionId}\``);
  lines.push("");

  const curr = rel.current;
  lines.push(
    `- **Target Session**: [${shortId(curr.id)}](conversation://${curr.id}) (${curr.adapter || "unknown"}, status: ${curr.lifecycle?.status || "completed"}, turns: ${curr.totalTurns ?? 0})`,
  );
  lines.push(`- **Root Session**: [${shortId(rel.rootSessionId)}](conversation://${rel.rootSessionId})`);
  if (rel.parent) {
    lines.push(`- **Parent Session**: [${shortId(rel.parent.id)}](conversation://${rel.parent.id})`);
  } else {
    lines.push(`- **Parent Session**: *None (Root)*`);
  }
  lines.push(`- **Direct Children**: ${rel.children ? rel.children.length : 0}`);
  lines.push(`- **Siblings**: ${rel.siblings ? rel.siblings.length : 0}`);
  lines.push("");
  lines.push("### Tree");
  lines.push("");

  if (rel.ancestors && rel.ancestors.length > 0) {
    let indent = "";
    rel.ancestors.forEach((anc, idx) => {
      const isRoot = idx === 0;
      const label = nodeLabel(anc, isRoot ? "[ROOT]" : "[ANCESTOR]");
      if (idx === 0) {
        lines.push(`${label}`);
        indent = "";
      } else {
        lines.push(`${indent}└── ${label}`);
        indent += "    ";
      }
    });

    const hasSiblings = rel.siblings && rel.siblings.length > 0;
    const currentBranch = hasSiblings ? "├── " : "└── ";
    const childPrefix = indent + (hasSiblings ? "│   " : "    ");

    lines.push(`${indent}${currentBranch}${nodeLabel(curr, "[CURRENT]")}`);

    if (rel.children && rel.children.length > 0) {
      lines.push(...renderRelationshipChildrenNodes(rel.children, childPrefix, options));
    }

    if (hasSiblings) {
      rel.siblings.forEach((sib, sIdx) => {
        const isLastSib = sIdx === rel.siblings.length - 1;
        const sBranch = isLastSib ? "└── " : "├── ";
        lines.push(`${indent}${sBranch}${nodeLabel(sib, "[SIBLING]")}`);
      });
    }
  } else if (rel.parent) {
    lines.push(`${nodeLabel(rel.parent, "[PARENT]")}`);
    const hasSiblings = rel.siblings && rel.siblings.length > 0;
    const currentBranch = hasSiblings ? "├── " : "└── ";
    const childPrefix = hasSiblings ? "│   " : "    ";

    lines.push(`${currentBranch}${nodeLabel(curr, "[CURRENT]")}`);
    if (rel.children && rel.children.length > 0) {
      lines.push(...renderRelationshipChildrenNodes(rel.children, childPrefix, options));
    }
    if (hasSiblings) {
      rel.siblings.forEach((sib, sIdx) => {
        const isLastSib = sIdx === rel.siblings.length - 1;
        lines.push(`${isLastSib ? "└── " : "├── "}${nodeLabel(sib, "[SIBLING]")}`);
      });
    }
  } else {
    lines.push(`${nodeLabel(curr, "[CURRENT / ROOT]")}`);
    if (rel.children && rel.children.length > 0) {
      lines.push(...renderRelationshipChildrenNodes(rel.children, "", options));
    }
  }

  return lines.join("\n");
}

export interface BenchmarkMarkdownOptions {
  groups?: Array<{ name: string; sessionIds: string[] }>;
  sessionLinkFormatter?: (sessionId: string, title: string) => string;
  maxFieldChars?: number | null;
}

/**
 * Formats session benchmarking metrics (and optional grouped A/B/C comparison) into Markdown tables.
 */
export function formatSessionBenchmarksMarkdown(
  metrics: SessionBenchmarkMetrics[],
  options: BenchmarkMarkdownOptions = {},
): string {
  const { groups, sessionLinkFormatter, maxFieldChars } = options;
  const metricsMap = new Map<string, SessionBenchmarkMetrics>();
  for (const m of metrics) {
    metricsMap.set(m.sessionId, m);
  }

  let md = `# Session Benchmarking Report\n\n`;

  if (groups && groups.length > 0) {
    md += `## Group Comparison\n\n`;
    md += `| Group | Avg Steps | Avg Tool Calls | Avg Duration (s) | Avg Cum. Input | Avg Cache Hit % | Avg Cost Saved % | Avg Peak Context | Avg Curr. Context | Total Ckpts | Total Errors |\n`;
    md += `| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |\n`;

    for (const g of groups) {
      const safeGroupName = escapeMdTableCell(g.name);
      let sumSteps = 0;
      let sumToolCalls = 0;
      let sumDurationMs = 0;
      let durationCount = 0;
      let sumCumulativeInput = 0;
      let sumCacheHitTokens = 0;
      let sumCacheMissTokens = 0;
      let sumPeakContext = 0;
      let sumCurrentContext = 0;
      let sumCheckpoints = 0;
      let sumErrors = 0;
      let count = 0;

      for (const sid of g.sessionIds) {
        const m = metricsMap.get(sid);
        if (m) {
          sumSteps += m.totalSteps;
          sumToolCalls += m.toolCallsCount;
          if (m.durationMs !== null) {
            sumDurationMs += m.durationMs;
            durationCount++;
          }
          sumCumulativeInput += m.cumulativeInputTokens;
          sumCacheHitTokens += m.cacheHitTokens;
          sumCacheMissTokens += m.cacheMissTokens;
          sumPeakContext += m.peakContextSize;
          sumCurrentContext += m.currentContextSize;
          sumCheckpoints += m.checkpointsCount ?? 0;
          sumErrors += m.errorStepsCount;
          count++;
        }
      }

      if (count > 0) {
        const avgSteps = (sumSteps / count).toFixed(1);
        const avgToolCalls = (sumToolCalls / count).toFixed(1);
        const avgDuration = durationCount > 0 ? `${(sumDurationMs / durationCount / 1000).toFixed(1)}s` : "N/A";
        const avgCumInput = Math.round(sumCumulativeInput / count).toLocaleString();
        const avgCacheHitRate =
          sumCumulativeInput > 0 ? ((sumCacheHitTokens / sumCumulativeInput) * 100).toFixed(1) : "0.0";
        const avgCostSavings = computeCostSavingsPercent(
          sumCumulativeInput,
          sumCacheHitTokens,
          sumCacheMissTokens,
        ).toFixed(1);
        const avgPeakContext = Math.round(sumPeakContext / count).toLocaleString();
        const avgCurrContext = Math.round(sumCurrentContext / count).toLocaleString();
        md += `| **${safeGroupName}** (${count} sessions) | ${avgSteps} | ${avgToolCalls} | ${avgDuration} | ${avgCumInput} | ${avgCacheHitRate}% | ${avgCostSavings}% | ${avgPeakContext} | ${avgCurrContext} | ${sumCheckpoints} | ${sumErrors} |\n`;
      } else {
        md += `| **${safeGroupName}** | - | - | - | - | - | - | - | - | - | - |\n`;
      }
    }
    md += `\n`;
  }

  md += `## Individual Session Breakdown\n\n`;
  md += `| Session / ID | Group | Steps | Tool Calls | Duration | Cum. Input | Cache Hit % | Cost Saved % | Peak Context | Curr. Context | Output Tokens | Checkpoint Count | Errors |\n`;
  md += `| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |\n`;

  for (const m of metrics) {
    let groupName = "N/A";
    if (groups) {
      const g = groups.find((x) => x.sessionIds.includes(m.sessionId));
      if (g) groupName = g.name;
    }

    const durationText = m.durationMs === null ? "N/A" : `${(m.durationMs / 1000).toFixed(1)}s`;
    const titleText = escapeMdTableCell(cleanTitle(m.title, maxFieldChars));
    const safeGroupCell = escapeMdTableCell(groupName);
    const sessionLink = sessionLinkFormatter
      ? sessionLinkFormatter(m.sessionId, titleText)
      : `[${titleText}](conversation://${m.sessionId})`;

    md += `| ${sessionLink}<br>\`${shortId(m.sessionId)}\` | ${safeGroupCell} | ${m.totalSteps} | ${m.toolCallsCount} | ${durationText} | ${m.cumulativeInputTokens.toLocaleString()} | ${m.cacheHitRate.toFixed(1)}% | ${m.estimatedCostSavings.toFixed(1)}% | ${m.peakContextSize.toLocaleString()} | ${m.currentContextSize.toLocaleString()} | ${m.estimatedOutputTokens.toLocaleString()} | ${m.checkpointsCount ?? 0} | ${m.errorStepsCount} |\n`;
  }
  md += `\n`;

  return md;
}
