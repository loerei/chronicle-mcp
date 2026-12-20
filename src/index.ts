#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ADAPTERS,
  formatSessionLink,
  getAdapter,
  getInboxForSession,
  getSessionArtifactDir,
} from "./adapters/index.js";
import type {
  HistoryAdapter,
  SessionData,
  SessionRelationshipNode,
  SessionRelationshipResult,
} from "./adapters/types.js";
import { type AppConfig, loadConfig } from "./config.js";
import { closeStore, getStore } from "./db.js";
import { type EmbeddingClient, getEmbeddingClient } from "./embeddings.js";
import { handleChronicleGuide } from "./guide.js";
import { getErrorMessage, isEnoentError, logger } from "./logger.js";
import { handleOutputWrite, isPathContained } from "./output.js";
import {
  formatListSessionsMarkdown,
  formatToolUsageStatsMarkdown,
  projectFields,
  wrapMarkdownFence,
} from "./presentation.js";
import { type ProgressNotify, ProgressReporter } from "./progress.js";
import {
  computeSessionBenchmarks,
  generateInteractiveContextChartHtml,
  getToolUsageStats,
  queryTranscript,
  searchHistory,
} from "./search.js";
import type { HistoryStore } from "./storage/types.js";
import {
  syncHistory as runSyncHistory,
  type SyncResult,
  syncSingleSession as syncSingleSessionWithClient,
} from "./sync.js";

export { handleChronicleGuide } from "./guide.js";
export { handleOutputWrite } from "./output.js";

type ScopeType = "workspace" | "all";

let activeConfig: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (activeConfig === null) {
    activeConfig = loadConfig();
  }
  return activeConfig;
}

export function setConfig(config: AppConfig): void {
  activeConfig = Object.freeze({ ...config });
}

export function resetConfig(): void {
  activeConfig = null;
}

export function isAutoSyncEnabled(config: AppConfig = getConfig()): boolean {
  return config.autoSync;
}

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const raw = fs.readFileSync(pkgUrl, "utf-8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "1.0.0";
  } catch (e: unknown) {
    logger.warn("config.package_version_error", `Failed to read package.json version: ${getErrorMessage(e)}`, {
      error: e,
    });
    return "1.0.0";
  }
}

export interface ChronicleServerDeps {
  store?: HistoryStore;
  adapters?: readonly HistoryAdapter[];
  embeddingClient?: EmbeddingClient;
  syncRunner?: typeof runSyncHistory;
  closeStore?: () => void;
  startupSyncPromise?: Promise<SyncResult | void>;
}

export async function syncSingleSession(
  s: SessionData,
  store: Parameters<typeof syncSingleSessionWithClient>[1],
  embeddingClient?: EmbeddingClient,
): Promise<boolean> {
  return syncSingleSessionWithClient(s, store, embeddingClient ?? getEmbeddingClient());
}

// Incremental Indexing function
export async function syncHistory(
  force: boolean = false,
  reporter?: ProgressReporter,
  options?: { isAutoSync?: boolean; signal?: AbortSignal; config?: AppConfig },
): Promise<SyncResult> {
  const config = options?.config ?? getConfig();
  const isAutoSync = options?.isAutoSync ?? false;
  const onProgress = reporter
    ? (e: { current: number; total: number; detail?: string }) => reporter.update(e.current, e.total, e.detail ?? "")
    : undefined;
  try {
    reporter?.start(0, "Scanning...");
    const res = await runSyncHistory(
      {
        store: getStore(),
        adapters: ADAPTERS,
        embeddingClient: getEmbeddingClient(),
      },
      {
        force,
        forceFullSync: config.forceFullSync,
        disableStatCache: config.disableStatCache,
        isAutoSync,
        cooldownMs: isAutoSync ? config.autoSyncCooldownMs : 0,
        signal: options?.signal,
        onProgress,
      },
    );
    if (!res.cancelled && !res.skippedDueToCooldown) {
      reporter?.finish("Sync completed!");
    }
    return res;
  } finally {
    reporter?.stop();
  }
}

const GUIDE_TOPICS = ["general", "search", "artifacts", "subagents", "benchmarks", "debug_errors", "all"] as const;
const componentDetailSchema = z.enum(["compact", "full", "summary"]);
const scopeSchema = z.enum(["workspace", "all"]);
const fieldsSchema = z.union([z.string(), z.array(z.string())]);

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const SYNC_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const chronicleGuideInputSchema = {
  topic: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Targeted workflow topic to retrieve specialized recipes and guidelines. Supports comma-delimited strings (e.g. 'search,benchmarks'). Default: 'general'. Available: 'general', 'search', 'artifacts', 'subagents', 'benchmarks', 'debug_errors', 'all'.",
    ),
  topics: z
    .array(z.enum(GUIDE_TOPICS))
    .optional()
    .describe("Optional list of topics to combine in a single guide response."),
};

const listSessionsInputSchema = {
  adapter: z.string().optional().describe("Filter sessions by adapter: 'antigravity' or 'cursor'."),
  parentId: z
    .string()
    .optional()
    .describe("Filter sessions by parent session ID. Use 'root' or 'null' to filter top-level root sessions only."),
  role: z.string().optional().describe("Filter sessions by subagent role."),
  hasErrors: z
    .boolean()
    .optional()
    .describe("Filter sessions containing errors (true) or clean error-free sessions (false)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(10)
    .optional()
    .describe("Max number of sessions to return (1-100, default: 10)."),
  offset: z.number().int().min(0).max(100000).optional().describe("Pagination offset index (0-100000)."),
  projectPath: z.string().optional().describe("Filter sessions by absolute workspace path."),
  scope: scopeSchema
    .default("all")
    .optional()
    .describe("Search scope: 'workspace' limits results to the active project; 'all' searches globally."),
  timeRange: z
    .string()
    .optional()
    .describe(
      "Search sessions within a time range, formatted as 'start:end' (e.g. '2026-06-20:2026-06-22' or '1781298371:1781308371').",
    ),
  sortBy: z
    .enum(["created", "active"])
    .default("active")
    .optional()
    .describe("Sort sessions by: 'created' for creation time; 'active' for latest activity time."),
  format: z
    .enum(["markdown", "json"])
    .default("markdown")
    .optional()
    .describe("Output format: 'markdown' (default compact 1-line numbered list) or 'json' (structured JSON)."),
  detailLevel: z
    .enum(["compact", "full"])
    .default("compact")
    .optional()
    .describe("Level of detail for JSON output: 'compact' (default essential fields) or 'full'."),
  fields: fieldsSchema
    .optional()
    .describe("Optional array or comma-separated list of field names to project in JSON output mode."),
  maxSnippetChars: z
    .number()
    .int()
    .min(20)
    .max(500)
    .default(120)
    .optional()
    .describe("Maximum character length for session titles in markdown mode (20-500, default: 120)."),
  output: z
    .string()
    .optional()
    .describe(
      "Path to write output file directly (.md or .json). If a directory is specified, a default timestamped filename will be generated.",
    ),
};

const getSessionRelationshipInputSchema = {
  sessionId: z.string().min(1).describe("Session ID to explore relationships for."),
  includeAncestors: z.boolean().default(true).optional().describe("Include ancestor chain up to root session."),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(3)
    .optional()
    .describe("Maximum depth for recursive child subagent tree graph (1-10, default: 3)."),
  includeMandate: z
    .boolean()
    .default(false)
    .optional()
    .describe("Include raw initial prompt mandate for nodes (default: false to save tokens)."),
  includeInbox: z
    .boolean()
    .optional()
    .describe("Include Antigravity inbox messages (defaults to true when detailLevel is 'full', false otherwise)."),
  format: z
    .enum(["compact", "json"])
    .default("compact")
    .optional()
    .describe("Output format: 'compact' (default, token-saving hierarchy tree in markdown) or 'json'."),
  detailLevel: z
    .enum(["compact", "full"])
    .default("compact")
    .optional()
    .describe(
      "Detail level when format is 'json': 'compact' (relationship IDs only) or 'full' (all session relationship nodes).",
    ),
  output: z
    .string()
    .optional()
    .describe(
      "Path to write output file directly (.md or .json). If a directory is specified, a default timestamped filename will be generated.",
    ),
};

const queryTranscriptInputSchema = {
  sessionId: z
    .string()
    .min(1)
    .optional()
    .describe("Session ID to inspect. If omitted, defaults to the most recent workspace session."),
  turnIndex: z
    .number()
    .int()
    .optional()
    .describe("Specific 1-based turn index to retrieve, or negative index (e.g. -1 for latest turn)."),
  startTurn: z
    .number()
    .int()
    .optional()
    .describe("Start turn index (inclusive), supports negative indexing (e.g. -3 for last 3 turns)."),
  endTurn: z
    .number()
    .int()
    .optional()
    .describe("End turn index (inclusive), supports negative indexing (e.g. -1 for latest turn)."),
  lastTurns: z.number().int().min(1).max(500).optional().describe("Retrieve the last N turns (1-500)."),
  detailLevel: z
    .union([
      componentDetailSchema,
      z
        .object({
          dialogue: componentDetailSchema.optional().describe("Detail level for dialogue."),
          executions: componentDetailSchema.optional().describe("Detail level for executions."),
          thinking: componentDetailSchema.optional().describe("Detail level for thinking blocks."),
          system: componentDetailSchema.optional().describe("Detail level for system events."),
        })
        .describe(
          "Granular per-category detail level configuration (e.g. { dialogue: 'full', executions: 'compact' }).",
        ),
    ])
    .default("compact")
    .optional()
    .describe(
      "Detail level: 'compact' (dialogue + execution summary, saving ~80% tokens), 'full' (complete dialogue, thinking, tool args & results), 'summary' (conversational dialogue only), or granular object.",
    ),
  dialogueDetailLevel: componentDetailSchema
    .optional()
    .describe("Explicit override for dialogue detail level ('compact' | 'full' | 'summary')."),
  executionsDetailLevel: componentDetailSchema
    .optional()
    .describe("Explicit override for executions detail level ('compact' | 'full' | 'summary')."),
  thinkingDetailLevel: componentDetailSchema
    .optional()
    .describe("Explicit override for thinking detail level ('compact' | 'full' | 'summary')."),
  systemDetailLevel: componentDetailSchema
    .optional()
    .describe("Explicit override for system events detail level ('compact' | 'full' | 'summary')."),
  include: z
    .array(z.enum(["dialogue", "thinking", "executions", "system_events"]))
    .optional()
    .describe("Array masks to conditionally include dialogue, thinking, executions, or system_events."),
  filePath: z.string().optional().describe("Filter execution steps touching a specific file path or basename."),
  toolFilter: z
    .object({
      name: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe("Filter by tool name or array of tool names."),
      server: z.string().optional().describe("Filter by MCP server name."),
      status: z.enum(["DONE", "ERROR", "PENDING"]).optional().describe("Filter by execution status."),
      kind: z.enum(["mcp", "command", "native", "subagent"]).optional().describe("Filter by execution kind."),
    })
    .optional()
    .describe("Filter execution steps by tool name, server, status, or kind."),
  includeSubtree: z
    .boolean()
    .default(false)
    .optional()
    .describe("Recursively resolve and aggregate turns across all descendant subagents in chronological order."),
  includeUndone: z
    .boolean()
    .default(false)
    .optional()
    .describe("Include undone / rewound steps from superseded branches."),
  maxResultChars: z
    .number()
    .int()
    .min(100)
    .max(100000)
    .default(2500)
    .optional()
    .describe("Safety truncation limit for individual execution payloads (100-100000, default: 2500)."),
  output: z
    .string()
    .optional()
    .describe(
      "Path to write output file directly (.md or .json). If a directory is specified, a default timestamped filename will be generated.",
    ),
};

const getSessionArtifactsInputSchema = {
  sessionId: z.string().min(1).describe("Unique session ID."),
  artifactName: z.string().optional().describe("Optional artifact filename or substring filter."),
  includeSubtree: z
    .boolean()
    .default(false)
    .optional()
    .describe("Include artifacts from descendant subagent sessions."),
  output: z
    .string()
    .optional()
    .describe(
      "Absolute path to the output file or directory. If a directory is specified, a default filename will be generated.",
    ),
};

const searchHistoryInputSchema = {
  query: z.string().min(1).describe("Search query text, symbol, error code, or natural language question."),
  mode: z
    .enum(["hybrid", "semantic", "keyword"])
    .default("hybrid")
    .optional()
    .describe(
      "Search mode: 'hybrid' (combines FTS5 BM25 + Vector cosine similarity via RRF k=60), 'semantic' (dense vector cosine similarity), 'keyword' (exact FTS5 symbol matching).",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(5)
    .optional()
    .describe("Maximum number of matching turn results to return (1-100, default: 5)."),
  scope: scopeSchema
    .default("workspace")
    .optional()
    .describe("Search scope: 'workspace' limits to active project; 'all' searches globally."),
  projectPath: z.string().optional().describe("Filter by absolute workspace path."),
  filter: z
    .object({
      role: z.string().optional().describe("Filter by subagent role (e.g. 'research', 'reviewer')."),
      hasErrors: z
        .boolean()
        .optional()
        .describe("Filter turns containing errors (true) or clean error-free turns (false)."),
      onlySubagents: z.boolean().optional().describe("Filter to subagent sessions only."),
      onlyUserPrompts: z
        .boolean()
        .optional()
        .describe("Restricts keyword search match strictly to user_prompt column."),
      timeRange: z.string().optional().describe("Search within a time range ('start:end')."),
    })
    .optional()
    .describe("Database-level filter predicates."),
  format: z
    .enum(["markdown", "json"])
    .default("markdown")
    .optional()
    .describe("Output format: 'markdown' (default compact 1-line numbered list) or 'json' (structured JSON)."),
  detailLevel: z
    .enum(["compact", "full"])
    .default("compact")
    .optional()
    .describe("Level of detail for JSON output: 'compact' (default essential fields) or 'full'."),
  fields: fieldsSchema
    .optional()
    .describe("Optional array or comma-separated list of field names to project in JSON output mode."),
  maxSnippetChars: z
    .number()
    .int()
    .min(20)
    .max(500)
    .default(120)
    .optional()
    .describe("Maximum character length for snippets in markdown mode (20-500, default: 120)."),
  output: z
    .string()
    .optional()
    .describe(
      "Path to write output file directly (.md or .json). If a directory is specified, a default timestamped filename will be generated.",
    ),
};

const getToolUsageStatsInputSchema = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(30)
    .optional()
    .describe("Number of recent sessions to analyze (1-100, default: 30)."),
  projectPath: z.string().optional().describe("Filter by absolute workspace path."),
  scope: scopeSchema
    .default("all")
    .optional()
    .describe("Search scope: 'workspace' limits results to the active project; 'all' searches globally."),
  timeRange: z.string().optional().describe("Analyze sessions within a time range ('start:end')."),
  format: z
    .enum(["markdown", "json"])
    .default("json")
    .optional()
    .describe("Output format: 'markdown' (standardized markdown summary table) or 'json' (structured report)."),
  output: z
    .string()
    .optional()
    .describe(
      "Path to write output file directly (.md or .json). If a directory is specified, a default timestamped filename will be generated.",
    ),
};

const getSessionBenchmarksInputSchema = {
  sessionIds: z.array(z.string().min(1)).min(1).describe("Non-empty list of session IDs to benchmark."),
  groups: z
    .array(
      z.object({
        name: z.string().min(1).describe("Name of the group (e.g. 'Group A')."),
        sessionIds: z.array(z.string().min(1)).min(1).describe("Session IDs to compare."),
      }),
    )
    .optional()
    .describe("Groups of session IDs to compare aggregated averages."),
  output: z
    .string()
    .optional()
    .describe(
      "Absolute path to the output file or directory. If a directory is specified, a default filename will be generated.",
    ),
  linechart_output: z
    .string()
    .optional()
    .describe(
      "Optional absolute path to export an interactive HTML line chart visualizing context window size over steps with Checkpoints and conversational steps highlighted.",
    ),
};

const syncHistoryInputSchema = {
  force: z.boolean().default(true).optional().describe("Force full re-scan bypassing stat-cache (default: true)."),
};

type ToolExtraLike = {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total: number;
      message?: string;
    };
  }) => Promise<void>;
};

function createProgressReporter(extra: ToolExtraLike): ProgressReporter {
  const progressToken = extra._meta?.progressToken;
  let progressNotify: ProgressNotify | null = null;
  if (progressToken !== undefined && typeof extra.sendNotification === "function") {
    const sendNotification = extra.sendNotification;
    progressNotify = (progress, total, message) =>
      sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          total: total ?? 1.0,
          message,
        },
      });
  }
  return new ProgressReporter(progressNotify, { label: "Syncing" });
}

export function createChronicleServer(config: AppConfig, deps: ChronicleServerDeps = {}): McpServer {
  const mcpServer = new McpServer(
    {
      name: "chronicle-mcp",
      version: readPackageVersion(),
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  const syncRunner = deps.syncRunner ?? runSyncHistory;
  const closeStoreFn = deps.closeStore ?? closeStore;

  const runScopedSync = async (
    force: boolean,
    reporter: ProgressReporter,
    options: { isAutoSync: boolean; signal?: AbortSignal },
  ): Promise<SyncResult> => {
    const onProgress = (e: { current: number; total: number; detail?: string }) =>
      reporter.update(e.current, e.total, e.detail ?? "");
    try {
      reporter.start(0, "Scanning...");
      const res = await syncRunner(
        {
          store: deps.store ?? getStore(),
          adapters: deps.adapters ?? ADAPTERS,
          embeddingClient: deps.embeddingClient ?? getEmbeddingClient(),
        },
        {
          force,
          forceFullSync: config.forceFullSync,
          disableStatCache: config.disableStatCache,
          isAutoSync: options.isAutoSync,
          cooldownMs: options.isAutoSync ? config.autoSyncCooldownMs : 0,
          signal: options.signal,
          onProgress,
        },
      );
      if (!res.cancelled && !res.skippedDueToCooldown) {
        reporter.finish("Sync completed!");
      }
      return res;
    } finally {
      reporter.stop();
    }
  };

  const waitForStartupSync = async (): Promise<void> => {
    if (!deps.startupSyncPromise) return;
    try {
      await deps.startupSyncPromise;
    } catch (e: unknown) {
      logger.error("sync.startup_wait_error", `Startup sync failed before tool execution: ${getErrorMessage(e)}`, {
        error: e,
        includeStack: true,
      });
    }
  };

  const wrapTool = <TArgs>(
    name: string,
    handler: (args: TArgs, reporter: ProgressReporter, signal?: AbortSignal) => Promise<CallToolResult>,
    options?: { skipAutoSync?: boolean; skipStartupWait?: boolean },
  ) => {
    return async (args: TArgs, extra: ToolExtraLike): Promise<CallToolResult> => {
      const reporter = createProgressReporter(extra);
      try {
        if (!options?.skipStartupWait) {
          await waitForStartupSync();
        }
        if (config.autoSync && !options?.skipAutoSync) {
          await runScopedSync(false, reporter, { isAutoSync: true, signal: extra.signal });
        }
        return await handler(args, reporter, extra.signal);
      } catch (e: unknown) {
        const msg = getErrorMessage(e);
        logger.error("tool.error", `Tool "${name}" failed: ${msg}`, {
          tool: name,
          error: e,
          includeStack: true,
        });
        return {
          content: [{ type: "text", text: `Error executing tool "${name}": ${msg}` }],
          isError: true,
        };
      }
    };
  };

  mcpServer.registerTool(
    "chronicle_guide",
    {
      description:
        "Return version-current policy snippet, tool decision tree, and actionable workflow recipes for chronicle-mcp. Pass 'topic' (or 'topics') to retrieve targeted step-by-step workflow recipes, concrete parameter examples, and anti-patterns for specific tasks. Available topics: 'general', 'search', 'artifacts', 'subagents', 'benchmarks', 'debug_errors', 'all'.",
      inputSchema: chronicleGuideInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("chronicle_guide", async (args) => handleChronicleGuide(args), {
      skipAutoSync: true,
      skipStartupWait: true,
    }),
  );

  mcpServer.registerTool(
    "list_sessions",
    {
      description: "List indexed development sessions.",
      inputSchema: listSessionsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("list_sessions", async (args) => handleListSessions(args, config)),
  );

  mcpServer.registerTool(
    "get_session_relationship",
    {
      description:
        "Expose parent session, child subagent sessions, siblings, and ancestry hierarchy for a given session ID.",
      inputSchema: getSessionRelationshipInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("get_session_relationship", async (args) => handleGetSessionRelationship(args, config)),
  );

  mcpServer.registerTool(
    "query_transcript",
    {
      description:
        "Read, query, slice, and progressively disclose conversation transcripts with token-saving detailLevel ('compact', 'full', 'summary'), turn slicing, subagent subtree resolution, and execution filters.",
      inputSchema: queryTranscriptInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("query_transcript", async (args) => handleQueryTranscript(args, config)),
  );

  mcpServer.registerTool(
    "get_session_artifacts",
    {
      description: "Retrieve markdown artifacts (walkthrough.md, implementation_plan.md, task.md) for a session.",
      inputSchema: getSessionArtifactsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("get_session_artifacts", async (args) => handleGetSessionArtifacts(args, undefined, config)),
  );

  mcpServer.registerTool(
    "search_history",
    {
      description:
        "Perform zero-copy turn-level hybrid (FTS5 + Vector BLOB RRF), semantic, or keyword search across development sessions.",
      inputSchema: searchHistoryInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("search_history", async (args) => handleSearchHistory(args, config)),
  );

  mcpServer.registerTool(
    "get_tool_usage_stats",
    {
      description:
        "Retrieve comprehensive tool execution analytics (per-tool call counts, failure rates, avg duration) and thrash loop detection across sessions.",
      inputSchema: getToolUsageStatsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("get_tool_usage_stats", async (args) => handleGetToolUsageStats(args, config)),
  );

  mcpServer.registerTool(
    "get_session_benchmarks",
    {
      description: "Compare duration, tool calls, token usage, and errors across sessions.",
      inputSchema: getSessionBenchmarksInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("get_session_benchmarks", async (args) => handleGetSessionBenchmarks(args, config)),
  );

  if (!config.autoSync) {
    mcpServer.registerTool(
      "sync_history",
      {
        description: "Index new session logs.",
        inputSchema: syncHistoryInputSchema,
        annotations: SYNC_ANNOTATIONS,
      },
      wrapTool(
        "sync_history",
        async (args, reporter, signal) => {
          await runScopedSync(args.force !== false, reporter, { isAutoSync: false, signal });
          return {
            content: [
              {
                type: "text",
                text: "History synchronization completed successfully.",
              },
            ],
          };
        },
        { skipAutoSync: true, skipStartupWait: true },
      ),
    );
  }

  mcpServer.server.onclose = () => {
    try {
      closeStoreFn();
    } catch (e: unknown) {
      logger.error("shutdown.close_store_error", `Error closing store on server close: ${getErrorMessage(e)}`, {
        error: e,
        includeStack: true,
      });
    }
  };

  return mcpServer;
}

export async function handleListSessions(args: any, config: AppConfig = getConfig()): Promise<any> {
  try {
    const adapter = args?.adapter as string | undefined;
    const parentId = args?.parentId as string | undefined;
    const role = args?.role as string | undefined;
    const hasErrors = typeof args?.hasErrors === "boolean" ? args.hasErrors : undefined;
    const rawLimit = args?.limit;
    const limit =
      typeof rawLimit === "number" && !Number.isNaN(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 10;
    const offset =
      typeof args?.offset === "number" && Number.isFinite(args.offset)
        ? Math.min(Math.max(0, Math.floor(args.offset)), Number.MAX_SAFE_INTEGER)
        : undefined;
    const projectPath = args?.projectPath as string | undefined;
    const scope = args?.scope as ScopeType | undefined;
    const timeRange = args?.timeRange as string | undefined;
    const sortBy = args?.sortBy as "created" | "active" | undefined;
    const format = args?.format ?? "markdown";
    const detailLevel = args?.detailLevel ?? "compact";
    const fields = (args?.fields ?? args?.order) as string[] | string | undefined;
    const rawMaxSnippetChars = args?.maxSnippetChars;
    const maxSnippetChars =
      typeof rawMaxSnippetChars === "number" && !Number.isNaN(rawMaxSnippetChars)
        ? Math.max(20, Math.min(Math.floor(rawMaxSnippetChars), 500))
        : 120;
    const outputPath = args?.output as string | undefined;

    const store = getStore();
    const sessions = store.listSessions({
      adapter,
      parentId,
      role,
      hasErrors,
      projectPath,
      scope,
      limit,
      offset,
      timeRange,
      sortBy,
    });

    if (format === "json") {
      let result: any[];
      if (sessions.length === 0) {
        result = [];
      } else if (fields) {
        result = projectFields(sessions, fields, "session");
      } else if (detailLevel === "compact") {
        result = projectFields(sessions, undefined, "session");
      } else {
        // full
        result = sessions.map((s) => ({
          id: s.id,
          adapter: s.adapter,
          title: s.title,
          role: s.role,
          project_path: s.projectPath,
          created_at: s.createdAt,
          last_active_at: s.lastActiveAt,
          parent_id: s.parentId || null,
          root_id: s.rootId || null,
          depth: s.depth ?? 0,
          total_turns: s.totalTurns ?? 0,
          total_steps: s.totalSteps ?? 0,
          artifacts: s.artifacts || [],
          files_touched: s.filesTouched || [],
          first_prompt: s.firstPrompt,
        }));
      }

      const jsonText = JSON.stringify(result, null, 2);
      if (outputPath) {
        return handleOutputWrite(jsonText, outputPath, `sessions_${Date.now()}.json`, config, {
          tool: "list_sessions",
        });
      }
      return {
        content: [
          {
            type: "text",
            text: jsonText,
          },
        ],
      };
    }

    // format === "markdown"
    const md = formatListSessionsMarkdown(sessions, scope || "all", maxSnippetChars);
    if (outputPath) {
      return handleOutputWrite(md, outputPath, `sessions_${Date.now()}.md`, config, {
        tool: "list_sessions",
      });
    }
    return {
      content: [
        {
          type: "text",
          text: md,
        },
      ],
    };
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("tool.error", `Tool "list_sessions" failed: ${msg}`, {
      tool: "list_sessions",
      error: e,
      includeStack: true,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${msg}`,
        },
      ],
    };
  }
}

export function formatRelationshipTreeMarkdown(rel: SessionRelationshipResult): string {
  const shortId = (id: string) => (id && id.length > 8 ? id.slice(0, 8) : id || "");
  const cleanTitle = (title?: string, maxLen = 70) => {
    if (!title) return "";
    const clean = title.replace(/\s+/g, " ").trim();
    return clean.length > maxLen ? clean.slice(0, maxLen - 3) + "..." : clean;
  };
  const nodeLabel = (n: SessionRelationshipNode, tag?: string) => {
    const sId = shortId(n.id);
    const link = `[${sId}](conversation://${n.id})`;
    const tagStr = tag ? ` **${tag}**` : "";
    const roleStr = n.role ? ` [role: ${n.role}]` : "";
    const titleStr = n.title ? ` - "${cleanTitle(n.title)}"` : "";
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
      lines.push(...renderChildrenNodes(rel.children, childPrefix));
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
      lines.push(...renderChildrenNodes(rel.children, childPrefix));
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
      lines.push(...renderChildrenNodes(rel.children, ""));
    }
  }

  return lines.join("\n");
}

function renderChildrenNodes(nodes: SessionRelationshipNode[], prefix: string): string[] {
  const shortId = (id: string) => (id && id.length > 8 ? id.slice(0, 8) : id || "");
  const cleanTitle = (title?: string, maxLen = 60) => {
    if (!title) return "";
    const clean = title.replace(/\s+/g, " ").trim();
    return clean.length > maxLen ? clean.slice(0, maxLen - 3) + "..." : clean;
  };
  const lines: string[] = [];
  nodes.forEach((node, idx) => {
    const isLast = idx === nodes.length - 1;
    const branch = isLast ? "└── " : "├── ";
    const nextPrefix = prefix + (isLast ? "    " : "│   ");
    const sId = shortId(node.id);
    const link = `[${sId}](conversation://${node.id})`;
    const roleStr = node.role ? ` [${node.role}]` : "";
    const titleStr = node.title ? ` - "${cleanTitle(node.title)}"` : "";
    const statusStr = node.lifecycle?.status ? ` (${node.lifecycle.status})` : "";
    lines.push(`${prefix}${branch}${link}${roleStr}${titleStr}${statusStr}`);
    if (node.children && node.children.length > 0) {
      lines.push(...renderChildrenNodes(node.children, nextPrefix));
    }
  });
  return lines;
}

export async function handleGetSessionRelationship(args: any, config: AppConfig = getConfig()): Promise<any> {
  try {
    const sessionId = args?.sessionId as string | undefined;
    if (!sessionId) {
      return {
        content: [
          {
            type: "text",
            text: "Error: Missing required parameter 'sessionId'.",
          },
        ],
        isError: true,
      };
    }

    const maxDepth = typeof args?.maxDepth === "number" ? args.maxDepth : 3;
    const includeAncestors = args?.includeAncestors !== false;
    const includeMandate = args?.includeMandate === true;
    const format = args?.format === "json" ? "json" : "compact";
    const detailLevel = args?.detailLevel === "full" ? "full" : "compact";
    const includeInbox = args?.includeInbox === true || (args?.includeInbox !== false && detailLevel === "full");
    const outputPath = typeof args?.output === "string" ? args.output : undefined;

    const store = getStore();
    const rel = store.getSessionRelationship(sessionId, {
      maxDepth,
      includeAncestors,
      includeMandate,
      inboxProvider: includeInbox ? (id, adapter) => getInboxForSession(id, adapter) : undefined,
    });

    if (!rel) {
      return {
        content: [
          {
            type: "text",
            text: `Session '${sessionId}' not found.`,
          },
        ],
        isError: true,
      };
    }

    if (format === "json") {
      let payload: any;
      if (detailLevel === "compact") {
        const collectSubtreeIds = (nodes: SessionRelationshipNode[]): string[] => {
          const ids: string[] = [];
          for (const n of nodes) {
            ids.push(n.id);
            if (n.children && n.children.length > 0) {
              ids.push(...collectSubtreeIds(n.children));
            }
          }
          return ids;
        };
        payload = {
          sessionId: rel.sessionId,
          rootSessionId: rel.rootSessionId,
          parentId: rel.parent?.id || null,
          ancestorIds: rel.ancestors.map((a) => a.id),
          childIds: rel.children.map((c) => c.id),
          subtreeChildIds: collectSubtreeIds(rel.children),
          siblingIds: rel.siblings.map((s) => s.id),
        };
      } else {
        payload = rel;
      }
      return handleOutputWrite(
        payload,
        outputPath,
        `relationship_${rel.sessionId.slice(0, 8)}_${Date.now()}.json`,
        config,
        {
          tool: "get_session_relationship",
        },
      );
    }

    // format === "compact"
    const md = formatRelationshipTreeMarkdown(rel);
    return handleOutputWrite(md, outputPath, `relationship_${rel.sessionId.slice(0, 8)}_${Date.now()}.md`, config, {
      tool: "get_session_relationship",
    });
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("tool.error", `Tool "get_session_relationship" failed: ${msg}`, {
      tool: "get_session_relationship",
      error: e,
      includeStack: true,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${msg}`,
        },
      ],
    };
  }
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_ARTIFACT_BYTES = 512 * 1024; // 512 KB

export async function handleGetSessionArtifacts(
  args: any,
  brainBaseDir?: string,
  config: AppConfig = getConfig(),
): Promise<any> {
  try {
    const rawSessionId = args?.sessionId;
    if (typeof rawSessionId !== "string" || !rawSessionId.trim()) {
      return {
        content: [
          {
            type: "text",
            text: "Error: Missing required parameter 'sessionId'.",
          },
        ],
        isError: true,
      };
    }

    const sessionId = rawSessionId.trim();
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      logger.warn("security.path_blocked", `Blocked invalid sessionId "${sessionId}" in get_session_artifacts.`, {
        tool: "get_session_artifacts",
      });
      return {
        content: [
          {
            type: "text",
            text: `Error: Invalid sessionId "${sessionId}". Only alphanumeric characters, hyphens, and underscores are allowed.`,
          },
        ],
        isError: true,
      };
    }

    const includeSubtree = args?.includeSubtree === true;
    const artifactNameFilter = args?.artifactName as string | undefined;

    const store = getStore();
    const resolvedSession = store.getSession(sessionId);
    const canonicalSessionId = resolvedSession?.id ?? sessionId;

    if (!SAFE_SESSION_ID_RE.test(canonicalSessionId)) {
      logger.warn(
        "security.path_blocked",
        `Blocked invalid canonical sessionId "${canonicalSessionId}" in get_session_artifacts.`,
        { tool: "get_session_artifacts" },
      );
      return {
        content: [
          {
            type: "text",
            text: `Error: Invalid sessionId "${canonicalSessionId}".`,
          },
        ],
        isError: true,
      };
    }

    const resolveArtifactPaths = (sid: string): { brainDir: string; sessionDir: string } | null => {
      if (!SAFE_SESSION_ID_RE.test(sid)) {
        return null;
      }
      if (brainBaseDir) {
        const base = path.resolve(brainBaseDir);
        const resolved = path.resolve(base, sid);
        return isPathContained(resolved, base) && resolved !== base ? { brainDir: base, sessionDir: resolved } : null;
      }
      const adapterName = store.getSession(sid)?.adapter;
      const sessionDir = getSessionArtifactDir(sid, adapterName);
      if (!sessionDir) {
        return null;
      }
      const adapterBrainDir = adapterName ? getAdapter(adapterName)?.getArtifactBaseDir?.() : undefined;
      const brainDir = adapterBrainDir ? path.resolve(adapterBrainDir) : path.dirname(path.resolve(sessionDir));
      const resolvedSessionDir = path.resolve(sessionDir);
      return isPathContained(resolvedSessionDir, brainDir) && resolvedSessionDir !== brainDir
        ? { brainDir, sessionDir: resolvedSessionDir }
        : null;
    };

    const descriptors = store.getArtifactDescriptors(canonicalSessionId, includeSubtree, artifactNameFilter);

    // Fallback: If DB had no descriptors for current session, inspect disk
    if (descriptors.length === 0) {
      const resolvedPaths = resolveArtifactPaths(canonicalSessionId);
      if (resolvedPaths && fs.existsSync(resolvedPaths.brainDir) && fs.existsSync(resolvedPaths.sessionDir)) {
        try {
          const realBrainDir = fs.realpathSync(resolvedPaths.brainDir);
          const sessionLstat = fs.lstatSync(resolvedPaths.sessionDir);
          if (!sessionLstat.isSymbolicLink() && sessionLstat.isDirectory()) {
            const realSessionDir = fs.realpathSync(resolvedPaths.sessionDir);
            if (isPathContained(realSessionDir, realBrainDir) && realSessionDir !== realBrainDir) {
              const diskFiles = fs.readdirSync(realSessionDir).filter((f) => path.extname(f).toLowerCase() === ".md");
              for (const df of diskFiles) {
                if (!artifactNameFilter || df.toLowerCase().includes(artifactNameFilter.toLowerCase())) {
                  descriptors.push({ sessionId: canonicalSessionId, filename: df });
                }
              }
            }
          }
        } catch (e: unknown) {
          if (!isEnoentError(e)) {
            logger.warn(
              "io.readdir_error",
              `Failed to read artifact directory for session ${canonicalSessionId}: ${getErrorMessage(e)}`,
              { tool: "get_session_artifacts", entityId: canonicalSessionId, error: e },
            );
          }
        }
      }
    }

    if (descriptors.length === 0) {
      const subtreeSuffix = includeSubtree ? " (including subtree)" : "";
      const filterSuffix = artifactNameFilter ? ` matching "${artifactNameFilter}"` : "";
      return {
        content: [
          {
            type: "text",
            text: `No markdown artifacts found for session "${canonicalSessionId}"${subtreeSuffix}${filterSuffix}.`,
          },
        ],
      };
    }

    let md = `# Artifacts for Session: ${canonicalSessionId}\n\n`;

    for (const desc of descriptors) {
      const resolvedPaths = resolveArtifactPaths(desc.sessionId);
      if (!resolvedPaths) {
        md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
        md += `> [!WARNING]\n> Path traversal blocked or artifact directory unavailable for session "${desc.sessionId}".\n\n---\n\n`;
        continue;
      }

      if (!fs.existsSync(resolvedPaths.brainDir)) {
        md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
        md += `> [!NOTE]\n> Artifact base directory not found on disk.\n\n---\n\n`;
        continue;
      }

      let realBrainDir: string;
      let realSessionDir: string;
      try {
        realBrainDir = fs.realpathSync(resolvedPaths.brainDir);
        const sessionLstat = fs.lstatSync(resolvedPaths.sessionDir);
        if (sessionLstat.isSymbolicLink()) {
          logger.warn(
            "security.symlink_blocked",
            `Blocked symlinked artifact directory for session "${desc.sessionId}".`,
            {
              tool: "get_session_artifacts",
              entityId: desc.sessionId,
            },
          );
          md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
          md += `> [!WARNING]\n> Symlink blocked for artifact directory of session "${desc.sessionId}".\n\n---\n\n`;
          continue;
        }
        realSessionDir = fs.realpathSync(resolvedPaths.sessionDir);
      } catch (e: unknown) {
        if (isEnoentError(e)) {
          md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
          md += `> [!NOTE]\n> Artifact directory not found on disk for session "${desc.sessionId}".\n\n---\n\n`;
          continue;
        }
        throw e;
      }

      if (!isPathContained(realSessionDir, realBrainDir) || realSessionDir === realBrainDir) {
        logger.warn("security.path_blocked", `Blocked artifact directory escape for session "${desc.sessionId}".`, {
          tool: "get_session_artifacts",
          entityId: desc.sessionId,
        });
        md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
        md += `> [!WARNING]\n> Path traversal blocked for session "${desc.sessionId}".\n\n---\n\n`;
        continue;
      }

      const candidatePath = path.resolve(realSessionDir, desc.filename);
      const isLexicallyContained =
        isPathContained(candidatePath, realSessionDir) && candidatePath.toLowerCase() !== realSessionDir.toLowerCase();

      if (!isLexicallyContained) {
        logger.warn("security.path_blocked", `Blocked path traversal attempt for artifact "${desc.filename}".`, {
          tool: "get_session_artifacts",
          entityId: desc.sessionId,
        });
        md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
        md += `> [!WARNING]\n> Path traversal blocked for artifact "${desc.filename}".\n\n---\n\n`;
        continue;
      }

      let lstats: fs.Stats;
      try {
        lstats = fs.lstatSync(candidatePath);
      } catch (e: unknown) {
        if (isEnoentError(e)) {
          md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
          md += `> [!NOTE]\n> Artifact file not found on disk at \`${candidatePath}\`.\n\n---\n\n`;
          continue;
        }
        const msg = getErrorMessage(e);
        logger.warn("io.read_error", `Failed to stat artifact "${path.basename(desc.filename)}": ${msg}`, {
          tool: "get_session_artifacts",
          entityId: desc.sessionId,
          error: e,
        });
        md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
        md += `> [!WARNING]\n> Error reading artifact: ${msg}\n\n---\n\n`;
        continue;
      }

      if (lstats.isSymbolicLink()) {
        logger.warn("security.symlink_blocked", `Blocked symlink artifact "${path.basename(desc.filename)}".`, {
          tool: "get_session_artifacts",
          entityId: desc.sessionId,
        });
        md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
        md += `> [!WARNING]\n> Symlink blocked for artifact "${desc.filename}".\n\n---\n\n`;
        continue;
      }

      if (!lstats.isFile()) continue;

      try {
        const realTargetPath = fs.realpathSync(candidatePath);
        if (
          !isPathContained(realTargetPath, realBrainDir) ||
          !isPathContained(realTargetPath, realSessionDir) ||
          realTargetPath.toLowerCase() === realSessionDir.toLowerCase()
        ) {
          logger.warn(
            "security.path_blocked",
            `Blocked resolved path escape for artifact "${path.basename(desc.filename)}".`,
            {
              tool: "get_session_artifacts",
              entityId: desc.sessionId,
            },
          );
          md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
          md += `> [!WARNING]\n> Path traversal blocked for artifact "${desc.filename}".\n\n---\n\n`;
          continue;
        }

        if (path.extname(realTargetPath).toLowerCase() !== ".md") {
          logger.warn(
            "security.extension_blocked",
            `Blocked non-markdown artifact "${path.basename(realTargetPath)}".`,
            { tool: "get_session_artifacts", entityId: desc.sessionId },
          );
          md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
          md += `> [!WARNING]\n> Blocked artifact "${desc.filename}": only .md files are allowed.\n\n---\n\n`;
          continue;
        }

        const stats = fs.statSync(realTargetPath);
        if (!stats.isFile()) continue;

        if (stats.size > MAX_ARTIFACT_BYTES) {
          logger.warn(
            "security.artifact_oversized",
            `Rejected oversized artifact "${path.basename(desc.filename)}" (${stats.size} bytes > ${MAX_ARTIFACT_BYTES} bytes).`,
            { tool: "get_session_artifacts", entityId: desc.sessionId },
          );
          md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
          md += `> [!WARNING]\n> Artifact exceeds ${MAX_ARTIFACT_BYTES / 1024} KB limit (${stats.size} bytes) and was not loaded.\n\n---\n\n`;
          continue;
        }

        const content = fs.readFileSync(realTargetPath, "utf-8");

        md += `## File: [${desc.filename}](file:///${realTargetPath.replaceAll("\\", "/")}) (Session: ${desc.sessionId})\n\n`;
        md += `${wrapMarkdownFence(content, "markdown")}\n\n`;
        md += `--- \n\n`;
      } catch (e: unknown) {
        const msg = getErrorMessage(e);
        logger.warn("io.read_error", `Failed to read artifact "${path.basename(desc.filename)}": ${msg}`, {
          tool: "get_session_artifacts",
          entityId: desc.sessionId,
          error: e,
        });
        md += `## File: ${desc.filename} (Session: ${desc.sessionId})\n\n`;
        md += `> [!WARNING]\n> Error reading artifact: ${msg}\n\n---\n\n`;
      }
    }

    const outputPath = args?.output as string | undefined;
    return handleOutputWrite(md, outputPath, `artifacts_${canonicalSessionId}.md`, config, {
      tool: "get_session_artifacts",
    });
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("tool.error", `Tool "get_session_artifacts" failed: ${msg}`, {
      tool: "get_session_artifacts",
      error: e,
      includeStack: true,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${msg}`,
        },
      ],
    };
  }
}

export async function handleQueryTranscript(args: any, config: AppConfig = getConfig()): Promise<any> {
  try {
    const result = await queryTranscript({
      sessionId: args?.sessionId,
      turnIndex: args?.turnIndex,
      startTurn: args?.startTurn,
      endTurn: args?.endTurn,
      lastTurns: args?.lastTurns,
      detailLevel: args?.detailLevel,
      dialogueDetailLevel: args?.dialogueDetailLevel,
      executionsDetailLevel: args?.executionsDetailLevel,
      thinkingDetailLevel: args?.thinkingDetailLevel,
      systemDetailLevel: args?.systemDetailLevel,
      include: args?.include,
      filePath: args?.filePath,
      toolFilter:
        args?.toolFilter ??
        (args?.toolName || args?.serverName || args?.status || args?.type
          ? {
              name: args?.toolName,
              server: args?.serverName,
              status: args?.status,
              kind: args?.type,
            }
          : undefined),
      includeSubtree: args?.includeSubtree,
      includeUndone: args?.includeUndone,
      maxResultChars: args?.maxResultChars,
      output: args?.output,
      config,
    });

    return {
      ...(result.isError ? { isError: true } : {}),
      content: [
        {
          type: "text",
          text: result.text,
        },
      ],
    };
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("tool.error", `Tool "query_transcript" failed: ${msg}`, {
      tool: "query_transcript",
      error: e,
      includeStack: true,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${msg}`,
        },
      ],
    };
  }
}

export async function handleSearchHistory(args: any, config: AppConfig = getConfig()): Promise<any> {
  try {
    const query = args?.query as string;
    const mode = args?.mode as "hybrid" | "semantic" | "keyword" | undefined;
    const rawLimit = args?.limit;
    const limit =
      typeof rawLimit === "number" && !Number.isNaN(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 5;
    const projectPath = args?.projectPath as string | undefined;
    const scope = (args?.scope as ScopeType | undefined) ?? "workspace";
    const filter = args?.filter;
    const format = args?.format ?? "markdown";
    const detailLevel = args?.detailLevel ?? "compact";
    const fields = (args?.fields ?? args?.order) as string[] | string | undefined;
    const rawMaxSnippetChars = args?.maxSnippetChars;
    const maxSnippetChars =
      typeof rawMaxSnippetChars === "number" && !Number.isNaN(rawMaxSnippetChars)
        ? Math.max(20, Math.min(Math.floor(rawMaxSnippetChars), 500))
        : 120;
    const outputPath = args?.output as string | undefined;

    const result = await searchHistory({
      query,
      mode,
      limit,
      projectPath,
      scope,
      filter,
      format,
      detailLevel,
      fields,
      maxSnippetChars,
    });

    if (format === "json") {
      const jsonText = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      if (outputPath) {
        return handleOutputWrite(jsonText, outputPath, `search_${Date.now()}.json`, config);
      }
      return {
        content: [
          {
            type: "text",
            text: jsonText,
          },
        ],
      };
    }

    // format === "markdown"
    const mdText = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    if (outputPath) {
      return handleOutputWrite(mdText, outputPath, `search_${Date.now()}.md`, config);
    }
    return {
      content: [
        {
          type: "text",
          text: mdText,
        },
      ],
    };
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("tool.error", `Tool "search_history" failed: ${msg}`, {
      tool: "search_history",
      error: e,
      includeStack: true,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${msg}`,
        },
      ],
    };
  }
}

export async function handleGetToolUsageStats(args: any, config: AppConfig = getConfig()): Promise<any> {
  try {
    const rawLimit = args?.limit;
    const limit =
      typeof rawLimit === "number" && !Number.isNaN(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 30;
    const projectPath = args?.projectPath as string | undefined;
    const scope = args?.scope as ScopeType | undefined;
    const timeRange = args?.timeRange as string | undefined;
    const format = args?.format as "markdown" | "json" | undefined;
    const outputPath = args?.output as string | undefined;

    const stats = await getToolUsageStats({ limit, projectPath, scope, timeRange });

    const normalizedStats =
      stats && stats.summary
        ? stats
        : {
            summary: { totalCalls: 0, totalErrors: 0, overallFailureRate: 0 },
            tools: [],
            thrashingTools: [],
          };

    if (format === "markdown") {
      const md = formatToolUsageStatsMarkdown(normalizedStats);
      if (outputPath) {
        return handleOutputWrite(md, outputPath, `tool_stats_${Date.now()}.md`, config, {
          tool: "get_tool_usage_stats",
        });
      }
      return {
        content: [
          {
            type: "text",
            text: md,
          },
        ],
      };
    }

    // Default or format === "json"
    const jsonText = JSON.stringify(normalizedStats, null, 2);
    if (outputPath) {
      return handleOutputWrite(jsonText, outputPath, `tool_stats_${Date.now()}.json`, config, {
        tool: "get_tool_usage_stats",
      });
    }
    return {
      content: [
        {
          type: "text",
          text: jsonText,
        },
      ],
    };
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("tool.error", `Tool "get_tool_usage_stats" failed: ${msg}`, {
      tool: "get_tool_usage_stats",
      error: e,
      includeStack: true,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${msg}`,
        },
      ],
    };
  }
}

export async function handleGetSessionBenchmarks(args: any, config: AppConfig = getConfig()): Promise<any> {
  try {
    const sessionIds = args?.sessionIds as string[];
    const groups = args?.groups as Array<{ name: string; sessionIds: string[] }> | undefined;

    const metrics = await computeSessionBenchmarks(sessionIds);
    const metricsMap = new Map<string, (typeof metrics)[0]>();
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
          const avgCostSavings =
            sumCumulativeInput > 0
              ? ((1 - (sumCacheMissTokens + 0.1 * sumCacheHitTokens) / sumCumulativeInput) * 100).toFixed(1)
              : "0.0";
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
      const titleText = m.title.length > 40 ? m.title.slice(0, 37) + "..." : m.title;
      const adapterName = getStore().getSession(m.sessionId)?.adapter;
      const sessionLink = formatSessionLink(m.sessionId, adapterName, titleText);

      md += `| ${sessionLink}<br>\`${m.sessionId.slice(0, 8)}\` | ${groupName} | ${m.totalSteps} | ${m.toolCallsCount} | ${durationText} | ${m.cumulativeInputTokens.toLocaleString()} | ${m.cacheHitRate.toFixed(1)}% | ${m.estimatedCostSavings.toFixed(1)}% | ${m.peakContextSize.toLocaleString()} | ${m.currentContextSize.toLocaleString()} | ${m.estimatedOutputTokens.toLocaleString()} | ${m.checkpointsCount ?? 0} | ${m.errorStepsCount} |\n`;
    }
    md += `\n`;

    const linechartPath = (args?.linechart_output || args?.linechartOutput) as string | undefined;
    if (linechartPath && sessionIds && sessionIds.length > 0) {
      const store = getStore();
      for (const sid of sessionIds) {
        const sess = store.getSession(sid);
        if (sess) {
          const steps = store.getSteps(sess.id, { includeUndone: false });
          const chartHtml = generateInteractiveContextChartHtml(sess.id, sess.title || sess.id, steps);
          const chartResult = await handleOutputWrite(
            chartHtml,
            linechartPath,
            `context_chart_${sess.id.slice(0, 8)}.html`,
            config,
            { tool: "get_session_benchmarks" },
          );
          const writtenText = chartResult.content?.[0]?.text || "";
          md += `> **Interactive Context Window Chart**: ${writtenText}\n\n`;
        }
      }
    }

    const outputPath = args?.output as string | undefined;
    return handleOutputWrite(md, outputPath, `benchmarks_${Date.now()}.md`, config, {
      tool: "get_session_benchmarks",
    });
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("tool.error", `Tool "get_session_benchmarks" failed: ${msg}`, {
      tool: "get_session_benchmarks",
      error: e,
      includeStack: true,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${msg}`,
        },
      ],
    };
  }
}

export async function handleCallToolRequest(
  name: string,
  args: any,
  reporter?: ProgressReporter,
  options?: { config?: AppConfig; signal?: AbortSignal },
): Promise<any> {
  const config = options?.config ?? getConfig();
  if (config.autoSync && name !== "sync_history" && name !== "chronicle_guide") {
    await syncHistory(false, reporter, { isAutoSync: true, signal: options?.signal, config });
  }

  switch (name) {
    case "chronicle_guide":
      return handleChronicleGuide(args);
    case "list_sessions":
      return await handleListSessions(args, config);
    case "get_session_relationship":
      return await handleGetSessionRelationship(args, config);
    case "query_transcript":
      return await handleQueryTranscript(args, config);
    case "get_session_artifacts":
      return await handleGetSessionArtifacts(args, undefined, config);
    case "search_history":
      return await handleSearchHistory(args, config);
    case "get_tool_usage_stats":
      return await handleGetToolUsageStats(args, config);
    case "get_session_benchmarks":
      return await handleGetSessionBenchmarks(args, config);
    case "sync_history":
      await syncHistory(args?.force !== false, reporter, {
        isAutoSync: false,
        signal: options?.signal,
        config,
      });
      return {
        content: [
          {
            type: "text",
            text: "History synchronization completed successfully.",
          },
        ],
      };
    default:
      throw new Error(`Tool "${name}" not found.`);
  }
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  const modulePath = fileURLToPath(import.meta.url);
  const entryPath = path.resolve(process.argv[1]);
  if (modulePath === entryPath || modulePath.replace(/\.js$/, ".ts") === entryPath) {
    return true;
  }
  try {
    const realModule = fs.realpathSync(modulePath);
    const realEntry = fs.realpathSync(entryPath);
    return realModule === realEntry || realModule.replace(/\.js$/, ".ts") === realEntry;
  } catch (e: unknown) {
    if (!isEnoentError(e)) {
      logger.warn("io.realpath_error", `Failed to resolve entry path: ${getErrorMessage(e)}`, { error: e });
    }
    return false;
  }
}

if (isExecutedDirectly()) {
  const bootConfig = loadConfig();
  setConfig(bootConfig);

  const safeCloseStore = () => {
    try {
      closeStore();
    } catch (e: unknown) {
      logger.error("shutdown.close_store_error", `Error closing store during shutdown: ${getErrorMessage(e)}`, {
        error: e,
        includeStack: true,
      });
    }
  };
  let exiting = false;
  const exitProcess = (exitCode: number) => {
    if (exiting) return;
    exiting = true;
    safeCloseStore();
    process.exit(exitCode);
  };
  process.once("SIGINT", () => exitProcess(130));
  process.once("SIGTERM", () => exitProcess(0));
  process.stdin.once("end", () => safeCloseStore());
  process.once("beforeExit", () => safeCloseStore());

  const startupSyncPromise = syncHistory(false, undefined, { config: bootConfig }).catch((e: unknown) => {
    logger.error("sync.initial_error", `Initial sync failed: ${getErrorMessage(e)}`, {
      error: e,
      includeStack: true,
    });
  });

  const mcpServer = createChronicleServer(bootConfig, {
    closeStore: safeCloseStore,
    startupSyncPromise,
  });

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  transport.onclose = () => safeCloseStore();
  logger.info("server.started", "Unified History Server running on stdio transport.");
}
