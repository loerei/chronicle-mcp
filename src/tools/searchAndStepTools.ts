import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { writeConfinedOutput } from "../output.js";
import {
  applyTotalCharBudget,
  formatQueryStepsMarkdown,
  formatSearchHistoryMarkdown,
  projectFields,
  truncateField,
} from "../presentation.js";
import { queryTranscript, searchHistory } from "../search.js";
import { DEFAULT_QUERY_STEPS_LIMIT } from "../storage/SqliteHistoryStore.js";
import {
  AdapterNameSchema,
  ExportPathSchema,
  FormatSchema,
  formatErrorEnvelope,
  formatWarningLine,
  NonEmptyString,
  NonNegativeBudgetSchema,
  NonZeroInt,
  parseIsoTimeRange,
  READ_ONLY_ANNOTATIONS,
  ScopeSchema,
  SearchFieldSchema,
  SessionIdSchema,
  SimpleDetailLevelSchema,
  StepFieldSchema,
  TimeRangeSchema,
  TranscriptDetailLevelSchema,
} from "./contracts.js";
import { resolveSessionIdsList, resolveSessionOrThrow, type ToolContext, type WrapTool } from "./register.js";

const searchHistorySchema = z
  .strictObject({
    query: NonEmptyString,
    mode: z.enum(["hybrid", "semantic", "keyword"]).default("hybrid").optional(),
    scope: ScopeSchema.optional(),
    projectPath: NonEmptyString.optional(),
    adapter: AdapterNameSchema.optional(),
    sessionId: SessionIdSchema.optional(),
    rootId: SessionIdSchema.optional(),
    role: NonEmptyString.optional(),
    hasErrors: z.boolean().optional(),
    onlySubagents: z.boolean().optional(),
    onlyRoot: z.boolean().optional(),
    onlyUserPrompts: z.boolean().optional(),
    timeRange: TimeRangeSchema.optional(),
    expandTop: z.number().int().min(0).max(5).default(0).optional(),
    expandDetail: TranscriptDetailLevelSchema.optional(),
    offset: z.number().int().min(0).default(0).optional(),
    limit: z.number().int().min(1).default(5).optional(),
    format: FormatSchema.optional(),
    detailLevel: SimpleDetailLevelSchema.optional(),
    fields: z.array(SearchFieldSchema).optional(),
    maxFieldChars: NonNegativeBudgetSchema.optional(),
    maxTotalChars: NonNegativeBudgetSchema.optional(),
    output: ExportPathSchema.optional(),
  })
  .superRefine((args, ctx) => {
    const mode = args.mode ?? "hybrid";
    if (args.onlyUserPrompts === true && mode !== "keyword") {
      ctx.addIssue({
        code: "custom",
        path: ["onlyUserPrompts"],
        message: 'onlyUserPrompts: true is only supported when mode is "keyword".',
      });
    }
    if (args.onlyRoot === true && args.onlySubagents === true) {
      ctx.addIssue({
        code: "custom",
        path: ["onlyRoot"],
        message: "onlyRoot and onlySubagents cannot both be true.",
      });
    }
  });

const queryStepsSchema = z.strictObject({
  sessionIds: z.array(SessionIdSchema).optional(),
  includeSubtree: z.boolean().default(false).optional(),
  scope: ScopeSchema.optional(),
  projectPath: NonEmptyString.optional(),
  adapter: AdapterNameSchema.optional(),
  sessionLimit: z.number().int().min(1).optional(),
  timeRange: TimeRangeSchema.optional(),
  category: z.enum(["user", "agent", "execution", "system"]).optional(),
  kind: z.enum(["mcp", "command", "native", "subagent"]).optional(),
  type: NonEmptyString.optional(),
  status: z.enum(["DONE", "ERROR", "PENDING"]).optional(),
  toolName: z.union([NonEmptyString, z.array(NonEmptyString).min(1)]).optional(),
  serverName: NonEmptyString.optional(),
  filePath: NonEmptyString.optional(),
  exitCode: z.number().int().optional(),
  nonZeroExitOnly: z.boolean().optional(),
  minDurationMs: z.number().int().min(0).optional(),
  subagentSessionId: SessionIdSchema.optional(),
  includeUndone: z.boolean().default(false).optional(),
  sortBy: z.enum(["timeDesc", "timeAsc", "durationDesc"]).default("timeDesc").optional(),
  groupBy: z.enum(["none", "file", "tool", "session", "status"]).default("none").optional(),
  includePayloads: z.boolean().default(false).optional(),
  fields: z.array(StepFieldSchema).optional(),
  maxFieldChars: NonNegativeBudgetSchema.optional(),
  maxTotalChars: NonNegativeBudgetSchema.optional(),
  offset: z.number().int().min(0).default(0).optional(),
  limit: z.number().int().min(1).optional(),
  format: FormatSchema.optional(),
  output: ExportPathSchema.optional(),
});

const queryTranscriptSchema = z
  .strictObject({
    sessionId: SessionIdSchema.optional(),
    turnIndex: z.number().int().optional(),
    startTurn: NonZeroInt.optional(),
    endTurn: NonZeroInt.optional(),
    lastTurns: z.number().int().min(1).optional(),
    stepIndex: z.number().int().min(0).optional(),
    startStep: z.number().int().min(0).optional(),
    endStep: z.number().int().min(0).optional(),
    detailLevel: TranscriptDetailLevelSchema.optional(),
    filePath: NonEmptyString.optional(),
    toolName: z.union([NonEmptyString, z.array(NonEmptyString).min(1)]).optional(),
    serverName: NonEmptyString.optional(),
    status: z.enum(["DONE", "ERROR", "PENDING"]).optional(),
    kind: z.enum(["mcp", "command", "native", "subagent"]).optional(),
    includeSubtree: z.boolean().default(false).optional(),
    includeUndone: z.boolean().default(false).optional(),
    order: z.enum(["chronological", "reverse_chronological"]).default("chronological").optional(),
    omitEmptyTurns: z.boolean().optional(),
    matchText: NonEmptyString.optional(),
    fields: z.array(NonEmptyString).optional(),
    maxFieldChars: NonNegativeBudgetSchema.optional(),
    maxTotalChars: NonNegativeBudgetSchema.optional(),
    format: FormatSchema.optional(),
    output: ExportPathSchema.optional(),
  })
  .superRefine((args, ctx) => {
    if (args.startStep !== undefined && args.endStep !== undefined && args.startStep > args.endStep) {
      ctx.addIssue({
        code: "custom",
        path: ["startStep"],
        message: `startStep (${args.startStep}) must be less than or equal to endStep (${args.endStep}).`,
      });
    }
  });

function finalizeToolOutput(
  ctx: ToolContext,
  tool: string,
  payload: string | object,
  format: "markdown" | "json",
  defaultFilename: string,
  outputPath: string | undefined,
  maxTotalChars?: number | null,
  resumeHint?: string,
): CallToolResult {
  if (outputPath) {
    const res = writeConfinedOutput(payload, outputPath, defaultFilename, {
      config: ctx.config,
      adapters: ctx.adapters,
      format,
      tool,
    });
    if (!res.ok) {
      return formatErrorEnvelope(res.code, res.error);
    }
    return { content: [{ type: "text", text: res.message }] };
  }

  const rawText = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  const text = format === "markdown" ? applyTotalCharBudget(rawText, maxTotalChars, resumeHint) : rawText;
  return { content: [{ type: "text", text }] };
}

export function registerSearchAndStepTools(mcpServer: McpServer, ctx: ToolContext, wrapTool: WrapTool): void {
  mcpServer.registerTool(
    "search_history",
    {
      description:
        "Search turns across sessions using hybrid (keyword+vector), semantic, or keyword mode. Use query_steps for tool-step rows or query_transcript for a known session.",
      inputSchema: searchHistorySchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("search_history", async (args) => {
      const format = args.format ?? "markdown";
      const detailLevel = args.detailLevel ?? "compact";
      const scope = args.scope ?? "all";
      const timeRange = args.timeRange ? parseIsoTimeRange(args.timeRange) : undefined;
      const sessionId = args.sessionId !== undefined ? resolveSessionOrThrow(ctx, args.sessionId) : undefined;
      const rootId = args.rootId !== undefined ? resolveSessionOrThrow(ctx, args.rootId) : undefined;

      const effectiveMaxFieldChars =
        args.maxFieldChars !== undefined ? args.maxFieldChars : detailLevel === "full" ? 0 : undefined;

      const response = await searchHistory(
        {
          query: args.query,
          mode: args.mode,
          scope,
          projectPath: args.projectPath,
          adapter: args.adapter,
          sessionId,
          rootId,
          onlyRoot: args.onlyRoot,
          filter: {
            role: args.role,
            hasErrors: args.hasErrors,
            onlySubagents: args.onlySubagents,
            onlyUserPrompts: args.onlyUserPrompts,
            timeRange,
          },
          expandTop: args.expandTop,
          expandDetail: args.expandDetail,
          offset: args.offset,
          limit: args.limit,
          maxFieldChars: effectiveMaxFieldChars,
          maxTotalChars: args.maxTotalChars,
        },
        {
          store: ctx.store,
          embeddingClient: ctx.embeddingClient,
          expandTurn: async (sid, turnIndex, detail) => {
            const tr = await queryTranscript(
              { sessionId: sid, turnIndex, detailLevel: detail ?? "compact" },
              { store: ctx.store, adapters: ctx.adapters },
            );
            return tr.text;
          },
        },
      );

      if (format === "json") {
        let results: Record<string, unknown>[];
        if (args.fields !== undefined) {
          results = projectFields(response.results, args.fields, "search");
        } else if (detailLevel === "compact") {
          results = projectFields(response.results, undefined, "search");
        } else {
          results = response.results as unknown as Record<string, unknown>[];
        }
        const payload = {
          requestedMode: response.requestedMode,
          effectiveMode: response.effectiveMode,
          scoreKind: response.scoreKind,
          resolvedProjectPath: response.resolvedProjectPath,
          warnings: response.warnings,
          results,
        };
        return finalizeToolOutput(ctx, "search_history", payload, format, `search_${Date.now()}.json`, args.output);
      }

      const mdParts: string[] = [];
      for (const w of response.warnings) {
        mdParts.push(formatWarningLine(w.code, w.message));
      }
      if (mdParts.length > 0) mdParts.push("");
      mdParts.push(formatSearchHistoryMarkdown(args.query, response.results, response.effectiveMode, null));

      for (const r of response.results) {
        if (r.expanded) {
          mdParts.push(`\n### Expanded [${r.sessionId.slice(0, 8)}:T${r.turnIndex}]\n\n${r.expanded}`);
        }
      }

      return finalizeToolOutput(
        ctx,
        "search_history",
        mdParts.join("\n"),
        format,
        `search_${Date.now()}.md`,
        args.output,
        args.maxTotalChars,
      );
    }),
  );

  mcpServer.registerTool(
    "query_steps",
    {
      description:
        "Query execution/transcript step rows across sessions with filters (tool, server, status, file, exitCode, duration, subagent) and optional groupBy aggregation. Payloads omitted by default.",
      inputSchema: queryStepsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("query_steps", async (args) => {
      const format = args.format ?? "markdown";
      const scope = args.scope ?? "all";
      const groupBy = args.groupBy ?? "none";
      const offset = args.offset ?? 0;
      const limit = args.limit ?? (groupBy === "none" ? DEFAULT_QUERY_STEPS_LIMIT : undefined);
      const sessionLimit = args.sessionLimit ?? (args.sessionIds === undefined && scope === "all" ? 30 : undefined);
      const timeRange = args.timeRange ? parseIsoTimeRange(args.timeRange) : undefined;
      const subagentSessionId =
        args.subagentSessionId !== undefined ? resolveSessionOrThrow(ctx, args.subagentSessionId) : undefined;
      const { resolvedIds, missingSessionIds } = resolveSessionIdsList(ctx, args.sessionIds);

      if (args.sessionIds !== undefined && args.sessionIds.length > 0 && resolvedIds.length === 0) {
        if (args.fields !== undefined) {
          projectFields([], args.fields, "step");
        }
        if (format === "json") {
          return finalizeToolOutput(
            ctx,
            "query_steps",
            { steps: [], totalCount: 0, hasMore: false, missingSessionIds },
            format,
            `steps_${Date.now()}.json`,
            args.output,
          );
        }
        const emptyMd = `${formatWarningLine("MISSING_SESSIONS_SKIPPED", `Missing session(s): ${missingSessionIds.join(", ")}.`)}\n\nNo matching steps found.`;
        return finalizeToolOutput(ctx, "query_steps", emptyMd, format, `steps_${Date.now()}.md`, args.output);
      }

      const result = ctx.store.querySteps({
        ...(args.sessionIds !== undefined ? { sessionIds: resolvedIds } : {}),
        includeSubtree: args.includeSubtree,
        sessionLimit,
        adapter: args.adapter,
        projectPath: args.projectPath,
        scope,
        timeRange,
        category: args.category,
        kind: args.kind,
        type: args.type,
        status: args.status,
        toolName: args.toolName,
        serverName: args.serverName,
        filePath: args.filePath,
        exitCode: args.exitCode,
        nonZeroExitOnly: args.nonZeroExitOnly,
        minDurationMs: args.minDurationMs,
        subagentSessionId,
        includeUndone: args.includeUndone,
        sortBy: args.sortBy,
        groupBy,
        includePayloads: args.includePayloads ?? false,
        offset,
        limit,
      });

      const mergedMissing = [...new Set([...missingSessionIds, ...(result.missingSessionIds ?? [])])];

      if (format === "json") {
        let steps: Record<string, unknown>[] =
          args.fields !== undefined
            ? projectFields(result.steps, args.fields, "step")
            : (result.steps as unknown as Record<string, unknown>[]);

        if (args.maxFieldChars && args.maxFieldChars > 0) {
          steps = steps.map((row) => {
            const next = { ...row };
            for (const key of [
              "content",
              "thinking",
              "toolArgs",
              "toolResult",
              "errorMessage",
              "input",
              "output",
              "error",
            ]) {
              if (typeof next[key] === "string") {
                next[key] = truncateField(next[key] as string, args.maxFieldChars);
              }
            }
            return next;
          });
        }

        const payload = {
          steps,
          ...(result.groups ? { groups: result.groups } : {}),
          totalCount: result.totalCount,
          hasMore: result.hasMore,
          ...(mergedMissing.length > 0 ? { missingSessionIds: mergedMissing } : {}),
        };
        return finalizeToolOutput(ctx, "query_steps", payload, format, `steps_${Date.now()}.json`, args.output);
      }

      const mdLines: string[] = [];
      if (mergedMissing.length > 0) {
        mdLines.push(formatWarningLine("MISSING_SESSIONS_SKIPPED", `Missing session(s): ${mergedMissing.join(", ")}.`));
        mdLines.push("");
      }
      mdLines.push(formatQueryStepsMarkdown(result, { maxFieldChars: args.maxFieldChars, groupBy }));
      if (result.hasMore) {
        mdLines.push(`Pass offset=${offset + result.steps.length} for more steps.`);
      }
      return finalizeToolOutput(
        ctx,
        "query_steps",
        mdLines.join("\n"),
        format,
        `steps_${Date.now()}.md`,
        args.output,
        args.maxTotalChars,
        result.hasMore ? `pass offset=${offset + result.steps.length}` : undefined,
      );
    }),
  );

  mcpServer.registerTool(
    "query_transcript",
    {
      description:
        "Read turns and steps from a session or subagent subtree with detailLevel ('compact', 'full', or { dialogue, executions, thinking, system }), turn/step slicing, literal matchText, and output export.",
      inputSchema: queryTranscriptSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("query_transcript", async (args) => {
      const hasToolFilter =
        args.toolName !== undefined ||
        args.serverName !== undefined ||
        args.status !== undefined ||
        args.kind !== undefined;

      const result = await queryTranscript(
        {
          sessionId: args.sessionId,
          turnIndex: args.turnIndex,
          startTurn: args.startTurn,
          endTurn: args.endTurn,
          lastTurns: args.lastTurns,
          stepIndex: args.stepIndex,
          startStep: args.startStep,
          endStep: args.endStep,
          detailLevel: args.detailLevel,
          filePath: args.filePath,
          toolFilter: hasToolFilter
            ? {
                name: args.toolName,
                server: args.serverName,
                status: args.status,
                kind: args.kind,
              }
            : undefined,
          includeSubtree: args.includeSubtree,
          includeUndone: args.includeUndone,
          order: args.order,
          omitEmptyTurns: args.omitEmptyTurns,
          matchText: args.matchText,
          fields: args.fields,
          maxFieldChars: args.maxFieldChars,
          maxTotalChars: args.maxTotalChars,
          format: args.format,
          output: args.output,
          config: ctx.config,
        },
        { store: ctx.store, adapters: ctx.adapters },
      );

      if (result.isError) {
        return formatErrorEnvelope(result.errorCode, result.text);
      }

      return { content: [{ type: "text", text: result.text }] };
    }),
  );
}
