import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { formatSessionLink } from "../adapters/index.js";
import type { StepData } from "../adapters/types.js";
import { ToolDomainError, type ToolWarningCode } from "../adapters/types.js";
import { handleChronicleGuide } from "../guide.js";
import {
  getAuthorizedExportRoots,
  preflightOutputTarget,
  validateOutputFormatExtension,
  writeConfinedOutput,
} from "../output.js";
import {
  applyTotalCharBudget,
  formatSessionBenchmarksMarkdown,
  formatToolUsageStatsMarkdown,
  shortId,
} from "../presentation.js";
import type { StepAnalysis } from "../search/benchmarks.js";
import { computeSessionBenchmarks, generateInteractiveContextChartHtml, getToolUsageStats } from "../search.js";
import {
  AdapterNameSchema,
  BenchmarkFieldSchema,
  ExportPathSchema,
  FormatSchema,
  formatErrorEnvelope,
  formatWarningLine,
  GuideTopicSchema,
  NonEmptyString,
  NonNegativeBudgetSchema,
  parseIsoTimeRange,
  READ_ONLY_ANNOTATIONS,
  ScopeSchema,
  SessionIdSchema,
  SYNC_ANNOTATIONS,
  TimeRangeSchema,
  WarningCodeSchema,
} from "./contracts.js";
import { resolveSessionIdsList, type ToolContext, type WrapTool } from "./register.js";

const toolUsageStatsSchema = z.strictObject({
  sessionIds: z.array(SessionIdSchema).optional(),
  includeSubtree: z.boolean().default(false).optional(),
  limit: z.number().int().min(1).default(30).optional(),
  topN: z.number().int().min(1).optional(),
  scope: ScopeSchema.optional(),
  projectPath: NonEmptyString.optional(),
  adapter: AdapterNameSchema.optional(),
  serverName: NonEmptyString.optional(),
  toolName: NonEmptyString.optional(),
  timeRange: TimeRangeSchema.optional(),
  minCalls: z.number().int().min(1).optional(),
  thrashThreshold: z.number().int().min(1).optional(),
  onlyThrashing: z.boolean().optional(),
  sortBy: z.enum(["calls", "errors", "failureRate", "avgDuration", "maxDuration"]).optional(),
  maxFieldChars: NonNegativeBudgetSchema.optional(),
  maxTotalChars: NonNegativeBudgetSchema.optional(),
  format: FormatSchema.optional(),
  output: ExportPathSchema.optional(),
});

const sessionBenchmarksSchema = z
  .strictObject({
    sessionIds: z.array(SessionIdSchema).optional(),
    groups: z
      .array(
        z.strictObject({
          name: NonEmptyString,
          sessionIds: z.array(SessionIdSchema).min(1),
        }),
      )
      .optional(),
    includeSubtree: z.boolean().default(false).optional(),
    includeToolBreakdown: z.boolean().default(false).optional(),
    topTools: z.number().int().min(1).optional(),
    fields: z.array(BenchmarkFieldSchema).optional(),
    includeChartPayloads: z.boolean().default(false).optional(),
    maxLabelChars: NonNegativeBudgetSchema.optional(),
    maxTooltipChars: NonNegativeBudgetSchema.optional(),
    maxFieldChars: NonNegativeBudgetSchema.optional(),
    format: FormatSchema.optional(),
    output: ExportPathSchema.optional(),
    chartOutput: ExportPathSchema.optional(),
  })
  .superRefine((args, ctx) => {
    const hasTop = Array.isArray(args.sessionIds) && args.sessionIds.length > 0;
    const hasGroups = Array.isArray(args.groups) && args.groups.length > 0;
    if (!hasTop && !hasGroups) {
      ctx.addIssue({
        code: "custom",
        path: ["sessionIds"],
        message: "Provide at least one session ID in sessionIds or groups.",
      });
    }
  });

const syncHistoryInputSchema = z.strictObject({
  force: z.boolean().default(false).optional(),
});

const syncHistoryOutputSchema = z.strictObject({
  status: z.enum(["completed", "skipped_cooldown", "cancelled", "partial_failure"]),
  autoSyncEnabled: z.boolean(),
  forceApplied: z.boolean(),
  scannedCount: z.number().int().min(0),
  indexedCount: z.number().int().min(0),
  unchangedCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  skippedDueToCooldown: z.boolean(),
  cancelled: z.boolean(),
  durationMs: z.number().min(0),
  embeddingCoverage: z.strictObject({
    activeTurns: z.number().int().min(0),
    embeddedTurns: z.number().int().min(0),
    coveragePct: z.number().min(0),
    models: z.record(z.string(), z.number().int().min(0)),
  }),
  activeProjectPath: z.string().nullable(),
  authorizedExportRoots: z.array(z.string()),
  warnings: z.array(
    z.strictObject({
      code: WarningCodeSchema,
      message: z.string(),
    }),
  ),
});

const guideToolSchema = z.strictObject({
  topic: GuideTopicSchema.optional(),
});

function buildDisambiguatedChartIds(sessionIds: string[]): Map<string, string> {
  const shortCounts = new Map<string, number>();
  for (const id of sessionIds) {
    const s = shortId(id);
    shortCounts.set(s, (shortCounts.get(s) ?? 0) + 1);
  }

  const used = new Set<string>();
  const result = new Map<string, string>();
  sessionIds.forEach((id, idx) => {
    const s = shortId(id);
    let candidate = (shortCounts.get(s) ?? 0) === 1 ? s : id.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (used.has(candidate)) {
      candidate = `${candidate}_${idx}`;
    }
    used.add(candidate);
    result.set(id, candidate);
  });
  return result;
}

function finalizeToolOutput(
  ctx: ToolContext,
  tool: string,
  payload: string | object,
  format: "markdown" | "json",
  defaultFilename: string,
  outputPath: string | undefined,
  maxTotalChars?: number | null,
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
  const text = format === "markdown" ? applyTotalCharBudget(rawText, maxTotalChars) : rawText;
  return { content: [{ type: "text", text }] };
}

export function registerAnalyticsAndSyncTools(mcpServer: McpServer, ctx: ToolContext, wrapTool: WrapTool): void {
  mcpServer.registerTool(
    "get_tool_usage_stats",
    {
      description:
        "Aggregate per-tool call counts, failure rates, duration stats, and consecutive-failure thrashing loops across sessions. Use query_steps to inspect individual rows.",
      inputSchema: toolUsageStatsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("get_tool_usage_stats", async (args) => {
      const format = args.format ?? "markdown";
      const timeRange = args.timeRange ? parseIsoTimeRange(args.timeRange) : undefined;
      const { resolvedIds, missingSessionIds } = resolveSessionIdsList(ctx, args.sessionIds);

      if (args.sessionIds !== undefined && args.sessionIds.length > 0 && resolvedIds.length === 0) {
        throw new ToolDomainError(
          "SESSION_NOT_FOUND",
          `None of the specified sessionIds were found: ${missingSessionIds.join(", ")}.`,
        );
      }

      const report = await getToolUsageStats(
        {
          ...(args.sessionIds !== undefined ? { sessionIds: resolvedIds } : {}),
          includeSubtree: args.includeSubtree,
          limit: args.limit,
          topN: args.topN,
          scope: args.scope ?? "all",
          projectPath: args.projectPath,
          adapter: args.adapter,
          serverName: args.serverName,
          toolName: args.toolName,
          timeRange,
          minCalls: args.minCalls,
          thrashThreshold: args.thrashThreshold,
          onlyThrashing: args.onlyThrashing,
          sortBy: args.sortBy,
        },
        { store: ctx.store },
      );

      const warnings: Array<{ code: ToolWarningCode; message: string }> =
        missingSessionIds.length > 0
          ? [
              {
                code: "MISSING_SESSIONS_SKIPPED",
                message: `Skipped ${missingSessionIds.length} missing session(s): ${missingSessionIds.join(", ")}.`,
              },
            ]
          : [];

      if (format === "json") {
        const payload = missingSessionIds.length > 0 ? { ...report, missingSessionIds, warnings } : report;
        return finalizeToolOutput(
          ctx,
          "get_tool_usage_stats",
          payload,
          format,
          `tool_stats_${Date.now()}.json`,
          args.output,
        );
      }

      const mdParts: string[] = [];
      for (const w of warnings) {
        mdParts.push(formatWarningLine(w.code, w.message));
      }
      if (mdParts.length > 0) mdParts.push("");
      mdParts.push(formatToolUsageStatsMarkdown(report, args.maxFieldChars));

      return finalizeToolOutput(
        ctx,
        "get_tool_usage_stats",
        mdParts.join("\n"),
        format,
        `tool_stats_${Date.now()}.md`,
        args.output,
        args.maxTotalChars,
      );
    }),
  );

  mcpServer.registerTool(
    "get_session_benchmarks",
    {
      description:
        "Compare duration, tool calls, token provenance, cache efficiency, and errors across sessions or groups. Supports optional HTML chartOutput export.",
      inputSchema: sessionBenchmarksSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("get_session_benchmarks", async (args) => {
      const format = args.format ?? "markdown";
      const missingSet = new Set<string>();
      const topRes = resolveSessionIdsList(ctx, args.sessionIds);
      for (const m of topRes.missingSessionIds) missingSet.add(m);

      const resolvedGroups = args.groups?.map((g) => {
        const gRes = resolveSessionIdsList(ctx, g.sessionIds);
        for (const m of gRes.missingSessionIds) missingSet.add(m);
        return { name: g.name, sessionIds: gRes.resolvedIds };
      });

      const canonicalRootSet = new Set<string>(topRes.resolvedIds);
      if (resolvedGroups) {
        for (const g of resolvedGroups) {
          for (const sid of g.sessionIds) {
            canonicalRootSet.add(sid);
          }
        }
      }

      const targetChartSessionIds: string[] = [];
      const seenChart = new Set<string>();
      for (const sid of canonicalRootSet) {
        const expanded = args.includeSubtree ? ctx.store.getSubtreeSessionIds(sid) : [sid];
        for (const id of expanded) {
          if (!seenChart.has(id)) {
            seenChart.add(id);
            targetChartSessionIds.push(id);
          }
        }
      }

      // Upfront validation of chartOutput and all derived targets BEFORE computeSessionBenchmarks or any write.
      let isChartDir = false;
      const chartTargets = new Map<string, { targetPath: string; defaultFilename?: string }>();
      if (args.chartOutput && targetChartSessionIds.length > 0) {
        const trimmedChart = args.chartOutput.trim();
        const preflight = preflightOutputTarget(trimmedChart, {
          config: ctx.config,
          adapters: ctx.adapters,
          tool: "get_session_benchmarks",
        });
        if (!preflight.ok) {
          return formatErrorEnvelope(preflight.code, preflight.error);
        }

        isChartDir =
          /[\\/]$/.test(trimmedChart) ||
          (fs.existsSync(preflight.realTarget) && fs.statSync(preflight.realTarget).isDirectory());

        let basePath = trimmedChart;
        let normalizedExt = ".html";
        if (!isChartDir) {
          const rawExt = path.extname(trimmedChart);
          if (rawExt !== "" && rawExt.toLowerCase() !== ".html" && rawExt.toLowerCase() !== ".htm") {
            return formatErrorEnvelope(
              "INVALID_OUTPUT_PATH",
              `Invalid chartOutput extension "${rawExt}". Use .html, .htm, an extensionless base path, or a directory ending with a path separator.`,
            );
          }
          normalizedExt = rawExt || ".html";
          basePath = rawExt ? trimmedChart.slice(0, -rawExt.length) : trimmedChart;
        }

        const disambiguated = buildDisambiguatedChartIds(targetChartSessionIds);
        const isMulti = targetChartSessionIds.length > 1;

        for (const sid of targetChartSessionIds) {
          const safeId = disambiguated.get(sid) ?? shortId(sid);
          if (isChartDir) {
            chartTargets.set(sid, {
              targetPath: trimmedChart,
              defaultFilename: `context_chart_${safeId}.html`,
            });
          } else {
            const derivedPath = isMulti ? `${basePath}_${safeId}${normalizedExt}` : `${basePath}${normalizedExt}`;
            const targetPreflight = preflightOutputTarget(derivedPath, {
              config: ctx.config,
              adapters: ctx.adapters,
              tool: "get_session_benchmarks",
            });
            if (!targetPreflight.ok) {
              return formatErrorEnvelope(targetPreflight.code, targetPreflight.error);
            }
            const extCheck = validateOutputFormatExtension(derivedPath, "html");
            if (!extCheck.ok) {
              return formatErrorEnvelope(extCheck.code, extCheck.error);
            }
            chartTargets.set(sid, { targetPath: derivedPath });
          }
        }
      }

      const writtenCharts = new Set<string>();
      const chartMessages: string[] = [];
      const onSessionSteps =
        chartTargets.size > 0
          ? (sessionId: string, steps: StepData[], analysis?: StepAnalysis): void => {
              if (writtenCharts.has(sessionId)) return;
              const target = chartTargets.get(sessionId);
              if (!target) return;
              writtenCharts.add(sessionId);

              const sess = ctx.store.getSession(sessionId);
              const chartHtml = generateInteractiveContextChartHtml(sessionId, sess?.title || sessionId, steps, {
                precomputedAnalysis: analysis,
                includeChartPayloads: args.includeChartPayloads === true,
                maxLabelChars: args.maxLabelChars,
                maxTooltipChars: args.maxTooltipChars,
              });
              const writeRes = writeConfinedOutput(chartHtml, target.targetPath, target.defaultFilename, {
                config: ctx.config,
                adapters: ctx.adapters,
                format: "html",
                expectDirectory: isChartDir,
                tool: "get_session_benchmarks",
              });
              if (!writeRes.ok) {
                throw new ToolDomainError(writeRes.code, writeRes.error);
              }
              chartMessages.push(writeRes.message);
            }
          : undefined;

      const response = await computeSessionBenchmarks(
        {
          sessionIds: topRes.resolvedIds,
          groups: resolvedGroups,
          includeSubtree: args.includeSubtree,
          includeToolBreakdown: args.includeToolBreakdown,
          topTools: args.topTools,
          fields: args.fields,
          format,
          onSessionSteps,
        },
        { store: ctx.store },
      );

      for (const m of response.missingSessionIds) missingSet.add(m);
      const missingSessionIds = [...missingSet];
      const warnings = [...response.warnings];
      if (
        missingSessionIds.length > 0 &&
        response.metrics.length > 0 &&
        !warnings.some((w) => w.code === "MISSING_SESSIONS_SKIPPED")
      ) {
        warnings.push({
          code: "MISSING_SESSIONS_SKIPPED",
          message: `Skipped ${missingSessionIds.length} missing session(s): ${missingSessionIds.join(", ")}.`,
        });
      }

      if (format === "json") {
        const payload = {
          metrics: response.metrics,
          missingSessionIds,
          warnings,
          ...(chartMessages.length > 0 ? { charts: chartMessages } : {}),
        };
        return finalizeToolOutput(
          ctx,
          "get_session_benchmarks",
          payload,
          format,
          `benchmarks_${Date.now()}.json`,
          args.output,
        );
      }

      const mdParts: string[] = [];
      for (const w of warnings) {
        mdParts.push(formatWarningLine(w.code, w.message));
      }
      if (mdParts.length > 0) mdParts.push("");
      mdParts.push(
        formatSessionBenchmarksMarkdown(response.metrics, {
          groups: resolvedGroups,
          maxFieldChars: args.maxFieldChars,
          sessionLinkFormatter: (sid, title) =>
            formatSessionLink(sid, ctx.store.getSession(sid)?.adapter, title, ctx.adapters),
        }),
      );
      for (const msg of chartMessages) {
        mdParts.push(`> **Interactive Context Window Chart**: ${msg}\n`);
      }

      return finalizeToolOutput(
        ctx,
        "get_session_benchmarks",
        mdParts.join("\n"),
        format,
        `benchmarks_${Date.now()}.md`,
        args.output,
      );
    }),
  );

  mcpServer.registerTool(
    "sync_history",
    {
      description:
        "Incrementally index new or updated session logs (set force=true to bypass stat-cache). Skip routine calls when autoSyncEnabled=true in status output.",
      inputSchema: syncHistoryInputSchema,
      outputSchema: syncHistoryOutputSchema,
      annotations: SYNC_ANNOTATIONS,
    },
    wrapTool(
      "sync_history",
      async (args, reporter, signal) => {
        const forceApplied = args.force === true;
        const startMs = performance.now();
        const res = await ctx.runScopedSync(forceApplied, reporter, { isAutoSync: false, signal });
        const durationMs = Math.max(0, Math.round(performance.now() - startMs));
        const health = ctx.store.getIndexHealth();

        const warnings: Array<{ code: ToolWarningCode; message: string }> = [];
        if (res.skippedDueToCooldown) {
          warnings.push({
            code: "SYNC_SKIPPED_COOLDOWN",
            message: "Sync skipped due to active cooldown window.",
          });
        }
        if (res.cancelled) {
          warnings.push({
            code: "SYNC_CANCELLED",
            message: "Sync was cancelled before completion.",
          });
        }
        if (res.failedCount > 0) {
          warnings.push({
            code: "SYNC_PARTIAL_FAILURE",
            message: `${res.failedCount} session(s) failed to sync.`,
          });
        }

        const status = res.cancelled
          ? "cancelled"
          : res.skippedDueToCooldown
            ? "skipped_cooldown"
            : res.failedCount > 0
              ? "partial_failure"
              : "completed";

        const structuredContent = {
          status,
          autoSyncEnabled: ctx.config.autoSync,
          forceApplied,
          scannedCount: res.scannedCount,
          indexedCount: res.indexedCount,
          unchangedCount: res.unchangedCount,
          failedCount: res.failedCount,
          skippedDueToCooldown: res.skippedDueToCooldown,
          cancelled: res.cancelled,
          durationMs,
          embeddingCoverage: {
            activeTurns: health.activeTurns,
            embeddedTurns: health.embeddedTurns,
            coveragePct: health.embeddingCoveragePct,
            models: health.embeddingModels,
          },
          activeProjectPath: health.activeProjectPath,
          authorizedExportRoots: getAuthorizedExportRoots(ctx.config, [], ctx.adapters),
          warnings,
        };

        return {
          structuredContent,
          content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
        };
      },
      { skipAutoSync: true, skipStartupWait: true },
    ),
  );

  if (ctx.config.enableGuideTool) {
    mcpServer.registerTool(
      "chronicle_guide",
      {
        description: "Return Chronicle MCP workflow guide markdown (fallback for hosts without resource support).",
        inputSchema: guideToolSchema,
        annotations: READ_ONLY_ANNOTATIONS,
      },
      wrapTool("chronicle_guide", async (args) => handleChronicleGuide({ topic: args.topic }), {
        skipAutoSync: true,
        skipStartupWait: true,
      }),
    );
  }
}
