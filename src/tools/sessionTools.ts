import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { checkMessageDeliveryForSession, getInboxForSession } from "../adapters/index.js";
import type { SessionData, SessionRelationshipNode } from "../adapters/types.js";
import { readSessionArtifacts } from "../artifacts.js";
import { writeConfinedOutput } from "../output.js";
import {
  applyTotalCharBudget,
  formatListSessionsMarkdown,
  formatProjectsMarkdown,
  formatRelationshipTreeMarkdown,
  projectFields,
  truncateField,
} from "../presentation.js";
import {
  AdapterNameSchema,
  ExportPathSchema,
  FormatSchema,
  formatErrorEnvelope,
  formatWarningLine,
  LifecycleStatusSchema,
  NonEmptyString,
  NonNegativeBudgetSchema,
  parseIsoTimeRange,
  READ_ONLY_ANNOTATIONS,
  ScopeSchema,
  SessionFieldSchema,
  SessionIdSchema,
  SimpleDetailLevelSchema,
  TimeRangeSchema,
} from "./contracts.js";
import { resolveSessionIdsList, resolveSessionOrThrow, type ToolContext, type WrapTool } from "./register.js";

const SESSION_SORT_VALUES = new Set(["active", "created", "tokens", "turns", "steps", "errors"]);
const PROJECT_SORT_VALUES = new Set(["active", "sessions", "tokens", "errors", "path"]);

const listSessionsSchema = z
  .strictObject({
    view: z.enum(["sessions", "projects"]).default("sessions").optional(),
    sessionIds: z.array(SessionIdSchema).optional(),
    adapter: AdapterNameSchema.optional(),
    parentId: NonEmptyString.optional(),
    rootId: SessionIdSchema.optional(),
    onlySubagents: z.boolean().optional(),
    lifecycleStatus: LifecycleStatusSchema.optional(),
    filePath: NonEmptyString.optional(),
    role: NonEmptyString.optional(),
    hasErrors: z.boolean().optional(),
    timeRange: TimeRangeSchema.optional(),
    timeField: z.enum(["active", "created"]).default("active").optional(),
    sortBy: z
      .enum(["active", "created", "tokens", "turns", "steps", "errors", "sessions", "path"])
      .default("active")
      .optional(),
    projectPath: NonEmptyString.optional(),
    scope: ScopeSchema.optional(),
    offset: z.number().int().min(0).default(0).optional(),
    limit: z.number().int().min(1).default(10).optional(),
    includeHealth: z.boolean().default(false).optional(),
    format: FormatSchema.optional(),
    detailLevel: SimpleDetailLevelSchema.optional(),
    fields: z.array(SessionFieldSchema).optional(),
    maxFieldChars: NonNegativeBudgetSchema.optional(),
    maxTotalChars: NonNegativeBudgetSchema.optional(),
    output: ExportPathSchema.optional(),
  })
  .superRefine((args, ctx) => {
    const view = args.view ?? "sessions";
    if (args.sortBy !== undefined) {
      if (view === "sessions" && !SESSION_SORT_VALUES.has(args.sortBy)) {
        ctx.addIssue({
          code: "custom",
          path: ["sortBy"],
          message: `sortBy "${args.sortBy}" is not valid for view "sessions". Use: active, created, tokens, turns, steps, errors.`,
        });
      }
      if (view === "projects" && !PROJECT_SORT_VALUES.has(args.sortBy)) {
        ctx.addIssue({
          code: "custom",
          path: ["sortBy"],
          message: `sortBy "${args.sortBy}" is not valid for view "projects". Use: active, sessions, tokens, errors, path.`,
        });
      }
    }
  });

const inspectSessionSchema = z
  .strictObject({
    sessionId: SessionIdSchema,
    view: z.enum(["overview", "relationship", "artifacts", "delivery"]).default("overview").optional(),
    maxDepth: z.number().int().min(1).max(10).default(3).optional(),
    includeAncestors: z.boolean().default(true).optional(),
    includeMandate: z.boolean().default(false).optional(),
    includeInbox: z.boolean().optional(),
    messageId: NonEmptyString.optional(),
    senderId: NonEmptyString.optional(),
    artifactName: NonEmptyString.optional(),
    includeSubtree: z.boolean().default(false).optional(),
    headingsOnly: z.boolean().optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    matchText: NonEmptyString.optional(),
    maxFieldChars: NonNegativeBudgetSchema.optional(),
    maxTotalChars: NonNegativeBudgetSchema.optional(),
    format: FormatSchema.optional(),
    detailLevel: SimpleDetailLevelSchema.optional(),
    output: ExportPathSchema.optional(),
  })
  .superRefine((args, ctx) => {
    if (args.startLine !== undefined && args.endLine !== undefined && args.startLine > args.endLine) {
      ctx.addIssue({
        code: "custom",
        path: ["startLine"],
        message: `startLine (${args.startLine}) must be less than or equal to endLine (${args.endLine}).`,
      });
    }
  });

function mapFullSession(s: SessionData, maxFieldChars?: number | null): Record<string, unknown> {
  const cap = (v: string | undefined): string | undefined =>
    v !== undefined && maxFieldChars && maxFieldChars > 0 ? truncateField(v, maxFieldChars) : v;
  return {
    id: s.id,
    adapter: s.adapter,
    title: cap(s.title) ?? "",
    role: s.role,
    projectPath: s.projectPath ?? null,
    createdAt: s.createdAt,
    lastActiveAt: s.lastActiveAt,
    parentId: s.parentId ?? null,
    rootId: s.rootId ?? null,
    depth: s.depth ?? 0,
    totalTurns: s.totalTurns ?? 0,
    totalSteps: s.totalSteps ?? 0,
    totalTokens: s.totalTokens ?? 0,
    errorCount: s.errorCount ?? 0,
    lifecycle: s.lifecycle,
    artifacts: s.artifacts ?? [],
    filesTouched: s.filesTouched ?? [],
    firstPrompt: cap(s.firstPrompt) ?? "",
    ...(s.metadata !== undefined ? { metadata: s.metadata } : {}),
  };
}

function collectSubtreeIds(nodes: SessionRelationshipNode[]): string[] {
  const ids: string[] = [];
  for (const n of nodes) {
    ids.push(n.id);
    if (n.children && n.children.length > 0) {
      ids.push(...collectSubtreeIds(n.children));
    }
  }
  return ids;
}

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

export function registerSessionTools(mcpServer: McpServer, ctx: ToolContext, wrapTool: WrapTool): void {
  mcpServer.registerTool(
    "list_sessions",
    {
      description:
        "List indexed sessions or aggregated projects (view='projects'). Supports filters, sorting, paging, and optional index health. Use search_history for content search.",
      inputSchema: listSessionsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("list_sessions", async (args) => {
      const view = args.view ?? "sessions";
      const scope = args.scope ?? "all";
      const format = args.format ?? "markdown";
      const detailLevel = args.detailLevel ?? "compact";
      const offset = args.offset ?? 0;
      const limit = args.limit ?? 10;
      const timeRange = args.timeRange ? parseIsoTimeRange(args.timeRange) : undefined;
      const mdMaxFieldChars = args.maxFieldChars === undefined ? 120 : args.maxFieldChars;

      if (view === "projects") {
        const projects = ctx.store.listProjects({
          adapter: args.adapter,
          projectPath: args.projectPath,
          scope,
          timeRange,
          limit,
          offset,
          sortBy: args.sortBy as "active" | "sessions" | "tokens" | "errors" | "path" | undefined,
        });
        const health = args.includeHealth ? ctx.store.getIndexHealth() : undefined;
        if (format === "json") {
          const payload = {
            projects,
            ...(health ? { health } : {}),
          };
          return finalizeToolOutput(ctx, "list_sessions", payload, format, `projects_${Date.now()}.json`, args.output);
        }
        let md = formatProjectsMarkdown(projects, mdMaxFieldChars);
        if (health) {
          md += `\n## Index Health\n\n- Sessions: ${health.totalSessions}\n- Embedded Turns: ${health.embeddedTurns}/${health.activeTurns} (${health.embeddingCoveragePct.toFixed(1)}%)\n- Vector Index: ${health.vectorIndexMode}\n`;
        }
        return finalizeToolOutput(
          ctx,
          "list_sessions",
          md,
          format,
          `projects_${Date.now()}.md`,
          args.output,
          args.maxTotalChars,
        );
      }

      const rootId = args.rootId !== undefined ? resolveSessionOrThrow(ctx, args.rootId) : undefined;
      const parentId =
        args.parentId !== undefined && args.parentId !== "root" && args.parentId !== "null"
          ? resolveSessionOrThrow(ctx, args.parentId)
          : args.parentId;
      const { resolvedIds, missingSessionIds } = resolveSessionIdsList(ctx, args.sessionIds);

      if (args.sessionIds !== undefined && args.sessionIds.length > 0 && resolvedIds.length === 0) {
        const health = args.includeHealth ? ctx.store.getIndexHealth() : undefined;
        if (args.fields !== undefined) {
          projectFields([], args.fields, "session");
        }
        if (format === "json") {
          return finalizeToolOutput(
            ctx,
            "list_sessions",
            {
              sessions: [],
              totalCount: 0,
              hasMore: false,
              missingSessionIds,
              ...(health ? { health } : {}),
            },
            format,
            `sessions_${Date.now()}.json`,
            args.output,
          );
        }
        const emptyMd = `${formatWarningLine("MISSING_SESSIONS_SKIPPED", `Missing session(s): ${missingSessionIds.join(", ")}.`)}\n\nNo indexed sessions found.`;
        return finalizeToolOutput(ctx, "list_sessions", emptyMd, format, `sessions_${Date.now()}.md`, args.output);
      }

      const listResult = ctx.store.listSessionsWithCount({
        ...(args.sessionIds !== undefined ? { sessionIds: resolvedIds } : {}),
        adapter: args.adapter,
        parentId,
        rootId,
        onlySubagents: args.onlySubagents,
        lifecycleStatus: args.lifecycleStatus,
        filePath: args.filePath,
        role: args.role,
        hasErrors: args.hasErrors,
        timeField: args.timeField,
        timeRange,
        sortBy: args.sortBy as "active" | "created" | "tokens" | "turns" | "steps" | "errors" | undefined,
        projectPath: args.projectPath,
        scope,
        offset,
        limit,
      });

      const mergedMissing = [...new Set([...missingSessionIds, ...(listResult.missingSessionIds ?? [])])];
      const health = args.includeHealth ? ctx.store.getIndexHealth() : undefined;

      if (format === "json") {
        let projected: Record<string, unknown>[];
        if (args.fields !== undefined) {
          projected = projectFields(listResult.sessions, args.fields, "session");
        } else if (detailLevel === "compact") {
          projected = projectFields(listResult.sessions, undefined, "session");
        } else {
          projected = listResult.sessions.map((s) => mapFullSession(s, args.maxFieldChars));
        }

        if (args.fields !== undefined || detailLevel === "compact") {
          if (args.maxFieldChars && args.maxFieldChars > 0) {
            for (const row of projected) {
              for (const [k, v] of Object.entries(row)) {
                if (typeof v === "string" && (k === "title" || k === "firstPrompt")) {
                  row[k] = truncateField(v, args.maxFieldChars);
                }
              }
            }
          }
        }

        const payload = {
          sessions: projected,
          totalCount: listResult.totalCount,
          hasMore: listResult.hasMore,
          ...(mergedMissing.length > 0 ? { missingSessionIds: mergedMissing } : {}),
          ...(health ? { health } : {}),
        };
        return finalizeToolOutput(ctx, "list_sessions", payload, format, `sessions_${Date.now()}.json`, args.output);
      }

      const mdLines: string[] = [];
      if (mergedMissing.length > 0) {
        mdLines.push(formatWarningLine("MISSING_SESSIONS_SKIPPED", `Missing session(s): ${mergedMissing.join(", ")}.`));
        mdLines.push("");
      }
      mdLines.push(formatListSessionsMarkdown(listResult.sessions, scope, mdMaxFieldChars));
      if (listResult.hasMore) {
        mdLines.push(
          `\nShowing ${listResult.sessions.length} of ${listResult.totalCount} sessions. Pass offset=${offset + listResult.sessions.length} for more.`,
        );
      }
      if (health) {
        mdLines.push(
          `\n## Index Health\n\n- Sessions: ${health.totalSessions}\n- Embedded Turns: ${health.embeddedTurns}/${health.activeTurns} (${health.embeddingCoveragePct.toFixed(1)}%)\n- Vector Index: ${health.vectorIndexMode}`,
        );
      }
      return finalizeToolOutput(
        ctx,
        "list_sessions",
        mdLines.join("\n"),
        format,
        `sessions_${Date.now()}.md`,
        args.output,
        args.maxTotalChars,
        listResult.hasMore ? `pass offset=${offset + listResult.sessions.length}` : undefined,
      );
    }),
  );

  mcpServer.registerTool(
    "inspect_session",
    {
      description:
        "Inspect a session's metadata and artifact overview (default), subagent relationship tree (view='relationship'), markdown artifacts with line/heading/text slicing (view='artifacts'), or inbox delivery status (view='delivery').",
      inputSchema: inspectSessionSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool("inspect_session", async (args) => {
      const canonicalId = resolveSessionOrThrow(ctx, args.sessionId);
      const view = args.view ?? "overview";
      const format = args.format ?? "markdown";
      const detailLevel = args.detailLevel ?? "compact";
      const includeInbox = args.includeInbox === true || (args.includeInbox !== false && detailLevel === "full");
      const maxFieldChars = args.maxFieldChars === undefined ? 120 : args.maxFieldChars;

      if (view === "delivery") {
        const session = ctx.store.getSession(canonicalId);
        const delivery = checkMessageDeliveryForSession(
          canonicalId,
          args.messageId,
          args.senderId,
          session?.adapter,
          ctx.adapters,
        );
        const inbox = includeInbox ? getInboxForSession(canonicalId, session?.adapter, ctx.adapters) : undefined;
        const warnings =
          delivery === undefined
            ? [
                {
                  code: "DELIVERY_UNVERIFIED" as const,
                  message: "Adapter does not support inbox delivery verification.",
                },
              ]
            : [];

        if (format === "json") {
          const payload = {
            sessionId: canonicalId,
            adapter: session?.adapter ?? null,
            supported: delivery !== undefined,
            isDelivered: delivery ? delivery.isDelivered : null,
            pendingCount: delivery ? delivery.pendingCount : null,
            ...(inbox ? { inbox } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
          };
          return finalizeToolOutput(
            ctx,
            "inspect_session",
            payload,
            format,
            `delivery_${canonicalId.slice(0, 8)}_${Date.now()}.json`,
            args.output,
          );
        }

        const lines: string[] = [`# Delivery Status for \`${canonicalId}\``];
        if (!delivery) {
          lines.push("");
          lines.push(formatWarningLine("DELIVERY_UNVERIFIED", "Adapter does not support inbox delivery verification."));
        } else {
          lines.push("");
          lines.push(`- **Delivered**: ${delivery.isDelivered ? "yes" : "no"}`);
          lines.push(`- **Pending Messages**: ${delivery.pendingCount}`);
        }
        return finalizeToolOutput(
          ctx,
          "inspect_session",
          lines.join("\n"),
          format,
          `delivery_${canonicalId.slice(0, 8)}_${Date.now()}.md`,
          args.output,
          args.maxTotalChars,
        );
      }

      if (view === "relationship") {
        const rel = ctx.store.getSessionRelationship(canonicalId, {
          maxDepth: args.maxDepth ?? 3,
          includeAncestors: args.includeAncestors !== false,
          includeMandate: args.includeMandate === true,
          inboxProvider: includeInbox ? (id, adapter) => getInboxForSession(id, adapter, ctx.adapters) : undefined,
        });
        if (!rel) {
          return formatErrorEnvelope("SESSION_NOT_FOUND", `Session "${args.sessionId}" not found.`);
        }
        if (format === "json") {
          const payload =
            detailLevel === "compact"
              ? {
                  sessionId: rel.sessionId,
                  rootSessionId: rel.rootSessionId,
                  parentId: rel.parent?.id ?? null,
                  ancestorIds: rel.ancestors.map((a) => a.id),
                  childIds: rel.children.map((c) => c.id),
                  subtreeChildIds: collectSubtreeIds(rel.children),
                  siblingIds: rel.siblings.map((s) => s.id),
                }
              : rel;
          return finalizeToolOutput(
            ctx,
            "inspect_session",
            payload,
            format,
            `relationship_${rel.sessionId.slice(0, 8)}_${Date.now()}.json`,
            args.output,
          );
        }
        const md = formatRelationshipTreeMarkdown(rel, {
          maxFieldChars,
          includeMandate: args.includeMandate === true,
          includeInbox,
        });
        return finalizeToolOutput(
          ctx,
          "inspect_session",
          md,
          format,
          `relationship_${rel.sessionId.slice(0, 8)}_${Date.now()}.md`,
          args.output,
          args.maxTotalChars,
        );
      }

      if (view === "artifacts") {
        const artRes = await readSessionArtifacts(
          {
            sessionId: canonicalId,
            artifactName: args.artifactName,
            includeSubtree: args.includeSubtree === true,
            mode: "read",
            headingsOnly: args.headingsOnly,
            startLine: args.startLine,
            endLine: args.endLine,
            matchText: args.matchText,
            maxTotalChars: args.maxTotalChars,
            output: format === "markdown" ? args.output : undefined,
            config: ctx.config,
          },
          { store: ctx.store, adapters: ctx.adapters, tool: "inspect_session" },
        );

        if (artRes.isError) {
          return formatErrorEnvelope(artRes.errorCode ?? "INVALID_ARGUMENT", artRes.text);
        }

        if (format === "json") {
          const payload = {
            sessionId: canonicalId,
            items: artRes.items,
            warnings: artRes.warnings,
            ...(artRes.nextLine !== undefined ? { nextLine: artRes.nextLine } : {}),
            content: artRes.text,
          };
          return finalizeToolOutput(
            ctx,
            "inspect_session",
            payload,
            format,
            `artifacts_${canonicalId.slice(0, 8)}_${Date.now()}.json`,
            args.output,
          );
        }

        return { content: [{ type: "text", text: artRes.text }] };
      }

      // view === "overview"
      const session = ctx.store.getSession(canonicalId);
      if (!session) {
        return formatErrorEnvelope("SESSION_NOT_FOUND", `Session "${args.sessionId}" not found.`);
      }
      const artOverview = await readSessionArtifacts(
        {
          sessionId: canonicalId,
          artifactName: args.artifactName,
          includeSubtree: args.includeSubtree === true,
          mode: "overview",
          config: ctx.config,
        },
        { store: ctx.store, adapters: ctx.adapters, tool: "inspect_session" },
      );
      const rel = ctx.store.getSessionRelationship(canonicalId, {
        maxDepth: 1,
        includeAncestors: false,
        includeMandate: args.includeMandate === true,
        inboxProvider: includeInbox ? (id, adapter) => getInboxForSession(id, adapter, ctx.adapters) : undefined,
      });

      if (format === "json") {
        const sessionPayload =
          detailLevel === "full"
            ? mapFullSession(session, args.maxFieldChars)
            : projectFields([session], undefined, "session")[0];
        const payload = {
          session: sessionPayload,
          relationship: rel
            ? {
                rootSessionId: rel.rootSessionId,
                parentId: rel.parent?.id ?? null,
                childIds: rel.children.map((c) => c.id),
                siblingIds: rel.siblings.map((s) => s.id),
                ...(includeInbox && rel.current.inbox ? { inbox: rel.current.inbox } : {}),
              }
            : null,
          artifacts: artOverview.items,
          ...(artOverview.warnings.length > 0 ? { warnings: artOverview.warnings } : {}),
        };
        return finalizeToolOutput(
          ctx,
          "inspect_session",
          payload,
          format,
          `overview_${canonicalId.slice(0, 8)}_${Date.now()}.json`,
          args.output,
        );
      }

      const lines: string[] = [
        `# Session Overview: \`${session.id}\``,
        "",
        `- **Title**: ${truncateField(session.title || "Untitled", maxFieldChars)}`,
        `- **Adapter**: ${session.adapter}`,
        `- **Turns / Steps**: ${session.totalTurns ?? 0} turns, ${session.totalSteps ?? 0} steps`,
        `- **Errors**: ${session.errorCount ?? 0}`,
        `- **Status**: ${session.lifecycle?.status ?? "unknown"}`,
      ];
      if (session.role) lines.push(`- **Role**: ${session.role}`);
      if (session.projectPath) lines.push(`- **Project**: ${session.projectPath}`);
      if (rel) {
        lines.push(`- **Root**: \`${rel.rootSessionId}\``);
        lines.push(`- **Parent**: ${rel.parent ? `\`${rel.parent.id}\`` : "none"}`);
        lines.push(`- **Direct Children**: ${rel.children.length}`);
        if (includeInbox && rel.current.inbox) {
          lines.push(`- **Inbox**: ${rel.current.inbox.pendingCount} pending`);
        }
      }
      lines.push("");
      lines.push("## Artifacts");
      lines.push("");
      if (artOverview.items.length === 0) {
        lines.push("No markdown artifacts found.");
      } else {
        for (const item of artOverview.items) {
          const meta: string[] = [item.status];
          if (item.sizeBytes !== undefined) meta.push(`${item.sizeBytes} bytes`);
          if (item.lineCount !== undefined) meta.push(`${item.lineCount} lines`);
          lines.push(`- \`${item.filename}\` (${meta.join(", ")})`);
        }
      }
      return finalizeToolOutput(
        ctx,
        "inspect_session",
        lines.join("\n"),
        format,
        `overview_${canonicalId.slice(0, 8)}_${Date.now()}.md`,
        args.output,
        args.maxTotalChars,
      );
    }),
  );
}
