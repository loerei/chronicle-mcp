import type {
  SessionBenchmarkMetrics,
  SessionData,
  SessionRelationshipNode,
  SessionRelationshipResult,
  ToolUsageReport,
} from "./adapters/types.js";

export interface SearchHistorySummaryItem {
  sessionId?: string;
  turnIndex?: number;
  title?: string;
  role?: string;
  projectPath?: string | null;
  matchedUserPrompt?: string;
  matchedAssistantSnippet?: string;
}

export function shortId(id?: string | null): string {
  if (!id) return "unknown";
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function cleanTitle(title?: string | null, maxLen = 70): string {
  if (!title) return "";
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 3))}...`;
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

const SEARCH_FIELD_WHITELIST = new Set([
  "sessionId",
  "id",
  "turnIndex",
  "score",
  "title",
  "role",
  "projectPath",
  "matchedUserPrompt",
  "prompt",
  "matchedAssistantSnippet",
  "snippet",
  "createdAt",
  "conversationLink",
  "files_touched",
  "filesTouched",
  "artifacts",
  "first_prompt",
  "firstPrompt",
]);

const SESSION_FIELD_WHITELIST = new Set([
  "id",
  "sessionId",
  "title",
  "project_path",
  "projectPath",
  "total_turns",
  "totalTurns",
  "total_steps",
  "totalSteps",
  "total_tokens",
  "totalTokens",
  "created_at",
  "createdAt",
  "last_active_at",
  "lastActiveAt",
  "first_prompt",
  "firstPrompt",
  "files_touched",
  "filesTouched",
  "artifacts",
  "error_count",
  "errorCount",
  "role",
  "adapter",
  "raw_log_path",
  "rawLogPath",
  "metadata",
]);

const DEFAULT_SEARCH_COMPACT_FIELDS = ["sessionId", "turnIndex", "score", "snippet", "role", "projectPath"];

const DEFAULT_SESSION_COMPACT_FIELDS = ["id", "title", "project_path", "total_turns", "total_steps", "role"];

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
 */
export function sanitizeSnippet(text?: string | null, maxSnippetChars = 120): string {
  if (!text) {
    return "";
  }
  const clean = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxSnippetChars) {
    return clean;
  }

  let sliced = clean.slice(0, maxSnippetChars);
  // Detect trailing high surrogate code point (U+D800 to U+DBFF) and back off 1 character
  if (/[\uD800-\uDBFF]$/.test(sliced)) {
    sliced = sliced.slice(0, -1);
  }
  return `${sliced}...`;
}

/**
 * Formats search results into a compact 1-line numbered markdown list.
 */
export function formatSearchHistoryMarkdown(
  query: string,
  results: SearchHistorySummaryItem[],
  mode = "hybrid",
  maxSnippetChars = 120,
): string {
  if (!results || results.length === 0) {
    return `No matching history turns found for "${query}".`;
  }

  let markdown = `# Search Results for "${query}" (${results.length} hits, mode: ${mode})\n\n`;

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

    const rawSnippet = item.matchedUserPrompt || item.matchedAssistantSnippet || item.title || "";
    const snippet = sanitizeSnippet(rawSnippet, maxSnippetChars);

    markdown += `${i + 1}. [${sid}:T${turnIndex}] (${scopeLabel}) - "${snippet}"\n`;
  }

  return markdown;
}

/**
 * Formats session records into a compact 1-line numbered markdown list.
 */
export function formatListSessionsMarkdown(sessions: SessionData[], scope = "all", maxSnippetChars = 120): string {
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

    const title = sanitizeSnippet(sess.title || "Untitled Session", maxSnippetChars);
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
    } else if (sess.lifecycle?.status === "orphaned") {
      statusBadge = ", orphaned";
    }

    markdown += `${i + 1}. [${sid}] (${scopeLabel}) - "${title}" (${totalTurns} turns, ${totalSteps} steps${errorBadge}${statusBadge})\n`;
  }

  return markdown;
}

/**
 * Formats tool execution statistics into a clean markdown table.
 */
export function formatToolUsageStatsMarkdown(stats?: ToolUsageReport | null): string {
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
    const toolName = (tool.toolName || "").replace(/\|/g, "\\|");
    const serverName = (tool.serverName || "").replace(/\|/g, "\\|");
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

  const uniqueTools = stats.tools.length;
  if (stats.summary && typeof stats.summary.totalCalls === "number") {
    totalCalls = stats.summary.totalCalls;
  }
  markdown += `\n**Total Tool Executions**: ${totalCalls} across ${uniqueTools} tools.\n`;

  return markdown;
}

/**
 * Resolves a single field value from an entity using whitelist and alias mappings.
 */
function resolveFieldValue(item: Record<string, any>, field: string, entityType?: "search" | "session"): any {
  if (entityType === "search") {
    switch (field) {
      case "sessionId":
      case "id":
        return item.sessionId ?? item.id;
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
      case "prompt":
        return item.matchedUserPrompt ?? item.prompt;
      case "matchedAssistantSnippet":
        return item.matchedAssistantSnippet;
      case "snippet":
        return item.matchedUserPrompt || item.matchedAssistantSnippet || item.title || "";
      case "createdAt":
        return item.createdAt;
      case "conversationLink":
        return item.conversationLink;
      case "files_touched":
      case "filesTouched":
        return item.files_touched ?? item.filesTouched;
      case "artifacts":
        return item.artifacts;
      case "first_prompt":
      case "firstPrompt":
        return item.first_prompt ?? item.firstPrompt;
      default:
        return item[field];
    }
  }

  if (entityType === "session") {
    switch (field) {
      case "id":
      case "sessionId":
        return item.id ?? item.sessionId;
      case "title":
        return item.title;
      case "project_path":
      case "projectPath":
        return item.project_path ?? item.projectPath;
      case "total_turns":
      case "totalTurns":
        return item.total_turns ?? item.totalTurns;
      case "total_steps":
      case "totalSteps":
        return item.total_steps ?? item.totalSteps;
      case "total_tokens":
      case "totalTokens":
        return item.total_tokens ?? item.totalTokens;
      case "created_at":
      case "createdAt":
        return item.created_at ?? item.createdAt;
      case "last_active_at":
      case "lastActiveAt":
        return item.last_active_at ?? item.lastActiveAt;
      case "first_prompt":
      case "firstPrompt":
        return item.first_prompt ?? item.firstPrompt;
      case "files_touched":
      case "filesTouched":
        return item.files_touched ?? item.filesTouched;
      case "artifacts":
        return item.artifacts;
      case "error_count":
      case "errorCount":
        return item.error_count ?? item.errorCount;
      case "role":
        return item.role;
      case "adapter":
        return item.adapter;
      case "raw_log_path":
      case "rawLogPath":
        return item.raw_log_path ?? item.rawLogPath;
      case "metadata":
        return item.metadata;
      default:
        return item[field];
    }
  }

  return item[field];
}

/**
 * Safely projects requested keys into newly instantiated plain objects without mutating source objects.
 */
export function projectFields<T extends Record<string, any>>(
  items: T[],
  fields?: string[] | string | null,
  entityType?: "search" | "session",
): Record<string, any>[] {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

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

  // If still no fields specified (unknown entityType and empty fields), return shallow clone of items
  if (requestedFields.length === 0) {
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

  const whitelist =
    entityType === "search" ? SEARCH_FIELD_WHITELIST : entityType === "session" ? SESSION_FIELD_WHITELIST : null;
  const validFields: string[] = [];

  for (const f of requestedFields) {
    if (FORBIDDEN_PROPERTIES.has(f)) {
      continue;
    }
    if (whitelist && !whitelist.has(f)) {
      process.stderr.write(`[Chronicle MCP] Warning: Unknown field "${f}" requested in projection and omitted.\n`);
      continue;
    }
    validFields.push(f);
  }

  return items.map((item) => {
    const projected: Record<string, any> = {};
    for (const f of validFields) {
      projected[f] = resolveFieldValue(item, f, entityType);
    }
    return projected;
  });
}

function renderRelationshipChildrenNodes(nodes: SessionRelationshipNode[], prefix: string): string[] {
  const lines: string[] = [];
  nodes.forEach((node, idx) => {
    const isLast = idx === nodes.length - 1;
    const branch = isLast ? "└── " : "├── ";
    const nextPrefix = prefix + (isLast ? "    " : "│   ");
    const link = `[${shortId(node.id)}](conversation://${node.id})`;
    const roleStr = node.role ? ` [${node.role}]` : "";
    const titleStr = node.title ? ` - "${cleanTitle(node.title, 60)}"` : "";
    const statusStr = node.lifecycle?.status ? ` (${node.lifecycle.status})` : "";
    lines.push(`${prefix}${branch}${link}${roleStr}${titleStr}${statusStr}`);
    if (node.children && node.children.length > 0) {
      lines.push(...renderRelationshipChildrenNodes(node.children, nextPrefix));
    }
  });
  return lines;
}

/**
 * Formats a session relationship hierarchy into a compact Markdown tree.
 */
export function formatRelationshipTreeMarkdown(rel: SessionRelationshipResult): string {
  const nodeLabel = (n: SessionRelationshipNode, tag?: string) => {
    const link = `[${shortId(n.id)}](conversation://${n.id})`;
    const tagStr = tag ? ` **${tag}**` : "";
    const roleStr = n.role ? ` [role: ${n.role}]` : "";
    const titleStr = n.title ? ` - "${cleanTitle(n.title, 70)}"` : "";
    const statusStr = n.lifecycle?.status ? ` (${n.lifecycle.status})` : "";
    return `${link}${tagStr}${roleStr}${titleStr}${statusStr}`;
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
      lines.push(...renderRelationshipChildrenNodes(rel.children, childPrefix));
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
      lines.push(...renderRelationshipChildrenNodes(rel.children, childPrefix));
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
      lines.push(...renderRelationshipChildrenNodes(rel.children, ""));
    }
  }

  return lines.join("\n");
}

export interface BenchmarkMarkdownOptions {
  groups?: Array<{ name: string; sessionIds: string[] }>;
  sessionLinkFormatter?: (sessionId: string, title: string) => string;
}

/**
 * Formats session benchmarking metrics (and optional grouped A/B/C comparison) into Markdown tables.
 */
export function formatSessionBenchmarksMarkdown(
  metrics: SessionBenchmarkMetrics[],
  options: BenchmarkMarkdownOptions = {},
): string {
  const { groups, sessionLinkFormatter } = options;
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
        const avgDuration = durationCount > 0 ? (sumDurationMs / durationCount / 1000).toFixed(1) : "N/A";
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
        md += `| **${g.name}** (${count} sessions) | ${avgSteps} | ${avgToolCalls} | ${avgDuration}s | ${avgCumInput} | ${avgCacheHitRate}% | ${avgCostSavings}% | ${avgPeakContext} | ${avgCurrContext} | ${sumCheckpoints} | ${sumErrors} |\n`;
      } else {
        md += `| **${g.name}** | - | - | - | - | - | - | - | - | - | - |\n`;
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
    const titleText = cleanTitle(m.title, 40);
    const sessionLink = sessionLinkFormatter
      ? sessionLinkFormatter(m.sessionId, titleText)
      : `[${titleText}](conversation://${m.sessionId})`;

    md += `| ${sessionLink}<br>\`${shortId(m.sessionId)}\` | ${groupName} | ${m.totalSteps} | ${m.toolCallsCount} | ${durationText} | ${m.cumulativeInputTokens.toLocaleString()} | ${m.cacheHitRate.toFixed(1)}% | ${m.estimatedCostSavings.toFixed(1)}% | ${m.peakContextSize.toLocaleString()} | ${m.currentContextSize.toLocaleString()} | ${m.estimatedOutputTokens.toLocaleString()} | ${m.checkpointsCount ?? 0} | ${m.errorStepsCount} |\n`;
  }
  md += `\n`;

  return md;
}
