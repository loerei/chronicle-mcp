import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Variables } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import { getInboxForSession } from "../adapters/index.js";
import { SAFE_SESSION_ID_RE, ToolDomainError } from "../adapters/types.js";
import { readSingleSessionArtifact, validateArtifactFilename } from "../artifacts.js";
import { handleChronicleGuide } from "../guide.js";
import { getAuthorizedExportRoots } from "../output.js";
import { GuideTopicSchema } from "./contracts.js";
import type { ToolContext, WrapResource } from "./register.js";

export const CHRONICLE_INSTRUCTIONS = [
  "Never read raw transcript.jsonl or state.vscdb logs directly; use chronicle-mcp tools.",
  "Session IDs accept >=6-char unique prefixes. scope='workspace' restricts to the active project (default: 'all').",
  "Use output to export large payloads to disk. Skip routine sync_history when autoSyncEnabled=true.",
  "Tools: list_sessions | search_history | query_steps | inspect_session | query_transcript | get_tool_usage_stats | get_session_benchmarks | sync_history.",
  "Guides: chronicle://guide/{topic}.",
].join(" ");

const VALID_GUIDE_TOPICS = GuideTopicSchema.options;

function decodeStrictResourceSegment(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new ToolDomainError("INVALID_ARGUMENT", `Invalid resource ${label}: expected a non-empty string.`);
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ToolDomainError("INVALID_ARGUMENT", `Invalid resource ${label}: malformed percent-encoding.`);
  }
}

function parseResourceSessionId(raw: unknown): string {
  const decoded = decodeStrictResourceSegment(raw, "sessionId");
  if (!SAFE_SESSION_ID_RE.test(decoded)) {
    throw new ToolDomainError(
      "INVALID_ARGUMENT",
      "Invalid resource sessionId: must be 1-128 characters matching [a-zA-Z0-9_-].",
    );
  }
  return decoded;
}

function resolveCanonicalSessionId(ctx: ToolContext, rawSessionId: string): string {
  const resolution = ctx.store.resolveSessionIdDetailed(rawSessionId);
  if (resolution.status === "not_found") {
    throw new ToolDomainError("SESSION_NOT_FOUND", `Session "${rawSessionId}" not found.`);
  }
  if (resolution.status === "invalid_prefix") {
    throw new ToolDomainError(
      "INVALID_SESSION_PREFIX",
      `Invalid session ID or prefix "${rawSessionId}". Provide at least 6 safe characters.`,
    );
  }
  if (resolution.status === "ambiguous") {
    const candidates = (resolution.candidates ?? []).map((c) => `${c.id} (${c.adapter}): ${c.title}`).join(", ");
    throw new ToolDomainError(
      "AMBIGUOUS_SESSION_ID",
      `Session prefix "${rawSessionId}" matches multiple sessions: ${candidates}`,
    );
  }
  if (!resolution.id) {
    throw new ToolDomainError("SESSION_NOT_FOUND", `Session "${rawSessionId}" not found.`);
  }
  return resolution.id;
}

export function registerChronicleResources(mcpServer: McpServer, ctx: ToolContext, wrapResource: WrapResource): void {
  // 1. chronicle://guide/{topic}
  mcpServer.registerResource(
    "chronicle_guide",
    new ResourceTemplate("chronicle://guide/{topic}", {
      list: async () => ({
        resources: VALID_GUIDE_TOPICS.map((topic) => ({
          uri: `chronicle://guide/${topic}`,
          name: `chronicle_guide_${topic}`,
          description: `Chronicle MCP workflow guide for topic "${topic}".`,
          mimeType: "text/markdown",
        })),
      }),
      complete: {
        topic: (value) => VALID_GUIDE_TOPICS.filter((t) => t.startsWith(value.toLowerCase())),
      },
    }),
    {
      description: `Workflow guide markdown for Chronicle MCP. Valid topics: ${VALID_GUIDE_TOPICS.join(", ")}.`,
      mimeType: "text/markdown",
    },
    wrapResource(
      "guide",
      async (uri: URL, variables: Variables) => {
        const topic = decodeStrictResourceSegment(variables.topic, "topic").toLowerCase();
        const parsed = GuideTopicSchema.safeParse(topic);
        if (!parsed.success) {
          throw new ToolDomainError(
            "INVALID_ARGUMENT",
            `Invalid guide topic "${topic}". Valid topics: ${VALID_GUIDE_TOPICS.join(", ")}.`,
          );
        }
        const res = handleChronicleGuide({ topic: parsed.data });
        const rawText = res?.content?.[0]?.text ?? "";
        let markdown = rawText;
        try {
          const payload = JSON.parse(rawText) as { content?: unknown };
          if (typeof payload.content === "string") {
            markdown = payload.content;
          }
        } catch {
          // Fallback to raw text if guide returned plain markdown.
        }
        return {
          contents: [
            {
              uri: uri.toString(),
              mimeType: "text/markdown",
              text: markdown,
            },
          ],
        };
      },
      { skipStartupWait: true },
    ),
  );

  // 2. chronicle://status
  mcpServer.registerResource(
    "chronicle_status",
    "chronicle://status",
    {
      description: "Index health, non-sensitive server configuration, and authorized export roots.",
      mimeType: "application/json",
    },
    wrapResource("status", async (uri) => {
      const health = ctx.store.getIndexHealth();
      const statusPayload = {
        health,
        config: {
          autoSync: ctx.config.autoSync,
          autoSyncCooldownMs: ctx.config.autoSyncCooldownMs,
          forceFullSync: ctx.config.forceFullSync,
          disableStatCache: ctx.config.disableStatCache,
          enableGuideTool: ctx.config.enableGuideTool,
        },
        authorizedExportRoots: getAuthorizedExportRoots(ctx.config, [], ctx.adapters),
      };
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(statusPayload, null, 2),
          },
        ],
      };
    }),
  );

  // 3. chronicle://sessions/{sessionId}/artifacts/{filename}
  mcpServer.registerResource(
    "session_artifact",
    new ResourceTemplate("chronicle://sessions/{sessionId}/artifacts/{filename}", {
      list: undefined,
    }),
    {
      description: "Read a single top-level markdown artifact (<=512 KB) for a session by exact filename.",
      mimeType: "text/markdown",
    },
    wrapResource("artifact", async (uri: URL, variables: Variables) => {
      const rawSessionId = parseResourceSessionId(variables.sessionId);
      const rawFilename = decodeStrictResourceSegment(variables.filename, "filename");
      const filenameValidation = validateArtifactFilename(rawFilename);
      if (!filenameValidation.ok) {
        throw new ToolDomainError(filenameValidation.code, filenameValidation.error);
      }
      const canonicalId = resolveCanonicalSessionId(ctx, rawSessionId);
      const readRes = await readSingleSessionArtifact(canonicalId, filenameValidation.filename, {
        store: ctx.store,
        adapters: ctx.adapters,
        tool: "resource:artifact",
      });
      if (!readRes.ok) {
        throw new ToolDomainError(readRes.code, readRes.error);
      }
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "text/markdown",
            text: readRes.content,
          },
        ],
      };
    }),
  );

  // 4. chronicle://sessions/{sessionId}/inbox
  mcpServer.registerResource(
    "session_inbox",
    new ResourceTemplate("chronicle://sessions/{sessionId}/inbox", {
      list: undefined,
    }),
    {
      description: "Inspect undelivered inbox messages for a session (returns supported: false if unavailable).",
      mimeType: "application/json",
    },
    wrapResource("inbox", async (uri: URL, variables: Variables) => {
      const rawSessionId = parseResourceSessionId(variables.sessionId);
      const canonicalId = resolveCanonicalSessionId(ctx, rawSessionId);
      const session = ctx.store.getSession(canonicalId);
      const inbox = getInboxForSession(canonicalId, session?.adapter, ctx.adapters);
      const payload = inbox
        ? {
            sessionId: canonicalId,
            adapter: session?.adapter ?? null,
            supported: true,
            pendingCount: inbox.pendingCount,
            undelivered: inbox.undelivered,
          }
        : {
            sessionId: canonicalId,
            adapter: session?.adapter ?? null,
            supported: false,
            pendingCount: 0,
            undelivered: [],
          };
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }),
  );
}
