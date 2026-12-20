import { checkMessageDeliveryForSession } from "../adapters/index.js";
import type {
  SessionData,
  StepData,
  TranscriptComponentDetailLevel,
  TranscriptDetailLevel,
  TurnData,
} from "../adapters/types.js";
import type { AppConfig } from "../config.js";
import { getStore } from "../db.js";
import { writeConfinedOutput } from "../output.js";
import { wrapMarkdownFence } from "../presentation.js";
import { tryFormatPayload } from "./hybrid.js";

export interface ToolFilterOptions {
  name?: string | string[];
  server?: string;
  status?: "DONE" | "ERROR" | "PENDING";
  kind?: "mcp" | "command" | "native" | "subagent";
}

export interface TranscriptQueryOptions {
  sessionId?: string;
  turnIndex?: number;
  startTurn?: number;
  endTurn?: number;
  lastTurns?: number;
  detailLevel?: TranscriptDetailLevel;
  dialogueDetailLevel?: TranscriptComponentDetailLevel;
  executionsDetailLevel?: TranscriptComponentDetailLevel;
  thinkingDetailLevel?: TranscriptComponentDetailLevel;
  systemDetailLevel?: TranscriptComponentDetailLevel;
  include?: ("dialogue" | "thinking" | "executions" | "system_events")[];
  filePath?: string;
  toolFilter?: ToolFilterOptions;
  includeSubtree?: boolean;
  includeUndone?: boolean;
  maxResultChars?: number;
  output?: string;
  config?: AppConfig;
}

export interface QueryTranscriptResult {
  text: string;
  raw?: any;
  truncated: boolean;
  charCount: number;
  isError?: boolean;
}

export interface ResolvedDetailLevels {
  dialogue: TranscriptComponentDetailLevel;
  executions: TranscriptComponentDetailLevel;
  thinking: TranscriptComponentDetailLevel;
  system: TranscriptComponentDetailLevel;
}

export function normalizeDetailLevel(options: TranscriptQueryOptions): ResolvedDetailLevels {
  const base = options.detailLevel;
  let dialogue: TranscriptComponentDetailLevel = "compact";
  let executions: TranscriptComponentDetailLevel = "compact";
  let thinking: TranscriptComponentDetailLevel = "compact";
  let system: TranscriptComponentDetailLevel = "compact";

  if (typeof base === "string") {
    if (base === "full") {
      dialogue = "full";
      executions = "full";
      thinking = "full";
      system = "full";
    } else if (base === "summary") {
      dialogue = "summary";
      executions = "summary";
      thinking = "summary";
      system = "summary";
    } else {
      dialogue = "compact";
      executions = "compact";
      thinking = "compact";
      system = "compact";
    }
  } else if (typeof base === "object" && base !== null) {
    if (base.dialogue) dialogue = base.dialogue;
    if (base.executions) executions = base.executions;
    if (base.thinking) {
      thinking = base.thinking;
    } else {
      thinking = executions === "full" ? "full" : "compact";
    }
    if (base.system) system = base.system;
  }

  if (options.dialogueDetailLevel) dialogue = options.dialogueDetailLevel;
  if (options.executionsDetailLevel) executions = options.executionsDetailLevel;
  if (options.thinkingDetailLevel) thinking = options.thinkingDetailLevel;
  if (options.systemDetailLevel) system = options.systemDetailLevel;

  return { dialogue, executions, thinking, system };
}

function formatUserPrompt(prompt: string, detailLevel: TranscriptComponentDetailLevel): string {
  if (detailLevel === "compact") {
    const promptPreview = prompt.length > 200 ? prompt.slice(0, 200) + "..." : prompt;
    return `**User**: ${promptPreview}`;
  }
  return `**User**:\n${prompt}`;
}

function formatAssistantResponse(response: string, detailLevel: TranscriptComponentDetailLevel): string {
  if (detailLevel === "compact") {
    const respPreview = response.length > 200 ? response.slice(0, 200) + "..." : response;
    return `**Assistant**: ${respPreview}`;
  }
  return `**Assistant**:\n${response}`;
}

function formatFullExecutionStep(
  step: Extract<StepData, { category: "execution" } | { category?: undefined }>,
  maxResultChars: number,
  store: any,
): string[] {
  const sections: string[] = [];
  const sName = step.serverName ? `${step.serverName}/` : "";
  const tName = step.toolName || "tool";
  sections.push(`#### Tool Call: \`${sName}${tName}\` (${step.status})`);
  if (step.filePath) {
    sections.push(`**File**: \`${step.filePath}\``);
  }
  if (step.toolArgs) {
    sections.push(`**Arguments**:\n${wrapMarkdownFence(tryFormatPayload(step.toolArgs, maxResultChars), "json")}`);
  }
  if (step.toolResult) {
    sections.push(`**Result**:\n${wrapMarkdownFence(tryFormatPayload(step.toolResult, maxResultChars))}`);
  }
  if (step.toolName === "send_message" && step.toolArgs) {
    let recipientId = "";
    try {
      const parsedArgs = typeof step.toolArgs === "string" ? JSON.parse(step.toolArgs) : step.toolArgs;
      recipientId = parsedArgs.Recipient || parsedArgs.recipient || "";
      recipientId = String(recipientId)
        .replace(/^["']|["']$/g, "")
        .trim();
    } catch {}

    if (recipientId) {
      const recipientSession = store.getSession(recipientId);
      const delivery = checkMessageDeliveryForSession(recipientId, undefined, undefined, recipientSession?.adapter) ?? {
        isDelivered: true,
        pendingCount: 0,
      };
      const deliveryBadge = delivery.isDelivered
        ? "DELIVERED (consumed by recipient)"
        : `UNDELIVERED (${delivery.pendingCount} message(s) pending in inbox)`;

      let recipientDetails = "";
      if (recipientSession?.lifecycle) {
        const lc = recipientSession.lifecycle;
        recipientDetails = `\n- **Recipient State**: \`${lc.status.toUpperCase()}\` (turns: ${recipientSession.totalTurns ?? 0}${lc.lastToolExecuted ? `, last tool: ${lc.lastToolExecuted}` : ""}${!lc.hasTurnCompletion ? ", incomplete turn" : ""})`;
      }

      sections.push(`**Delivery Verification**:\n- **Status**: \`${deliveryBadge}\`${recipientDetails}`);
    }
  }
  if (step.errorMessage) {
    sections.push(`**Error**: ${step.errorMessage}`);
  }
  return sections;
}

export async function queryTranscript(options: TranscriptQueryOptions = {}): Promise<QueryTranscriptResult> {
  const store = getStore();

  let targetSessionId = options.sessionId;
  let resolvedSession: SessionData | null = null;
  let hasFetchedTargetSession = false;
  if (targetSessionId) {
    resolvedSession = store.getSession(targetSessionId);
    hasFetchedTargetSession = true;
    if (resolvedSession) {
      targetSessionId = resolvedSession.id;
    }
  } else {
    const activeProject = store.getActiveProjectPath();
    if (activeProject) {
      const recentWorkspaceSessions = store.listSessions({
        projectPath: activeProject,
        scope: "workspace",
        limit: 1,
      });
      if (recentWorkspaceSessions.length > 0) {
        resolvedSession = recentWorkspaceSessions[0];
        targetSessionId = resolvedSession.id;
      }
    }
    if (!targetSessionId) {
      const globalRecent = store.listSessions({ limit: 1 });
      if (globalRecent.length > 0) {
        resolvedSession = globalRecent[0];
        targetSessionId = resolvedSession.id;
      }
    }
  }

  if (!targetSessionId) {
    return {
      text: "No active or indexed sessions found in the workspace.",
      truncated: false,
      charCount: 0,
    };
  }

  interface AnnotatedTurn extends TurnData {
    localTurnIndex: number;
    unifiedTurnIndex: number;
    sessionId: string;
    role?: string;
    sessionTitle?: string;
  }

  let allTurns: AnnotatedTurn[] = [];

  if (options.includeSubtree === true) {
    const subtreeIds = store.getSubtreeSessionIds(targetSessionId);
    for (const sid of subtreeIds) {
      const sess =
        sid === targetSessionId && (hasFetchedTargetSession || resolvedSession !== null)
          ? resolvedSession
          : store.getSession(sid);
      const turns = store.getTurns(sid, {
        includeUndone: options.includeUndone,
      });
      for (const turn of turns) {
        allTurns.push({
          ...turn,
          localTurnIndex: turn.turnIndex,
          unifiedTurnIndex: 0,
          sessionId: sid,
          role: sess?.role,
          sessionTitle: sess?.title,
        });
      }
    }
    // Stable composite tie-breaking
    allTurns.sort((a, b) => {
      const timeDiff = (a.createdAt ?? 0) - (b.createdAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      const sessDiff = a.sessionId.localeCompare(b.sessionId);
      if (sessDiff !== 0) return sessDiff;
      return a.turnIndex - b.turnIndex;
    });
    for (let i = 0; i < allTurns.length; i++) {
      allTurns[i].unifiedTurnIndex = i + 1;
    }
  } else {
    const sess =
      hasFetchedTargetSession || resolvedSession !== null ? resolvedSession : store.getSession(targetSessionId);
    const turns = store.getTurns(targetSessionId, {
      includeUndone: options.includeUndone,
    });
    allTurns = turns.map((turn, idx) => ({
      ...turn,
      localTurnIndex: turn.turnIndex,
      unifiedTurnIndex: idx + 1,
      sessionId: targetSessionId!,
      role: sess?.role,
      sessionTitle: sess?.title,
    }));
  }

  const T = allTurns.length;
  if (T === 0) {
    return {
      text: `Session "${targetSessionId}" has 0 indexed turns.`,
      truncated: false,
      charCount: 0,
    };
  }

  const hasExplicitSlicing =
    options.turnIndex !== undefined ||
    options.startTurn !== undefined ||
    options.endTurn !== undefined ||
    options.lastTurns !== undefined;

  const resolvedDetail = normalizeDetailLevel(options);
  const isExplicitFullOrDiskExport =
    options.detailLevel === "full" ||
    resolvedDetail.dialogue === "full" ||
    resolvedDetail.executions === "full" ||
    Boolean(options.output);

  let slicedTurns: AnnotatedTurn[] = [];
  let cappedNotice = "";

  if (options.turnIndex !== undefined) {
    if (options.turnIndex === 0) {
      slicedTurns = [];
    } else if (options.turnIndex < 0) {
      const resolvedTurn = T + 1 + options.turnIndex;
      if (resolvedTurn >= 1 && resolvedTurn <= T) {
        slicedTurns = [allTurns[resolvedTurn - 1]];
      } else {
        slicedTurns = [];
      }
    } else if (options.includeSubtree === true) {
      slicedTurns = options.turnIndex <= T ? [allTurns[options.turnIndex - 1]] : [];
    } else {
      slicedTurns = allTurns.filter((t) => t.localTurnIndex === options.turnIndex);
    }
  } else if (options.lastTurns !== undefined) {
    if (options.lastTurns <= 0) {
      slicedTurns = [];
    } else {
      slicedTurns = allTurns.slice(-Math.min(T, options.lastTurns));
    }
  } else if (options.startTurn !== undefined || options.endTurn !== undefined) {
    if (options.includeSubtree === true) {
      let start = 1;
      if (options.startTurn !== undefined) {
        start = options.startTurn < 0 ? Math.max(1, T + 1 + options.startTurn) : Math.max(1, options.startTurn);
      }
      let end = T;
      if (options.endTurn !== undefined) {
        end = options.endTurn < 0 ? Math.min(T, Math.max(1, T + 1 + options.endTurn)) : Math.min(T, options.endTurn);
      }

      if (start <= end) {
        slicedTurns = allTurns.slice(start - 1, end);
      } else {
        slicedTurns = [];
      }
    } else {
      const maxCanonical = Math.max(...allTurns.map((t) => t.localTurnIndex));
      let start = 1;
      if (options.startTurn !== undefined) {
        start = options.startTurn < 0 ? Math.max(1, T + 1 + options.startTurn) : Math.max(1, options.startTurn);
      }
      let end = maxCanonical;
      if (options.endTurn !== undefined) {
        end = options.endTurn < 0 ? Math.max(1, T + 1 + options.endTurn) : options.endTurn;
      }

      if (start <= end) {
        slicedTurns = allTurns.filter((t) => t.localTurnIndex >= start && t.localTurnIndex <= end);
      } else {
        slicedTurns = [];
      }
    }
  } else if (!hasExplicitSlicing && !isExplicitFullOrDiskExport && T > 100) {
    slicedTurns = allTurns.slice(-100);
    cappedNotice = `\n> [!NOTE]\n> Transcript automatically capped to the last 100 turns. Specify turnIndex or startTurn/endTurn to inspect earlier turns.\n\n`;
  } else {
    slicedTurns = allTurns;
  }

  // Multi-Session Batch Step Loading
  const sessionTurnMap = new Map<string, number[]>();
  for (const turn of slicedTurns) {
    if (!sessionTurnMap.has(turn.sessionId)) {
      sessionTurnMap.set(turn.sessionId, []);
    }
    sessionTurnMap.get(turn.sessionId)!.push(turn.localTurnIndex);
  }

  const hasDialogue = !options.include || options.include.includes("dialogue");
  const hasThinking = !options.include || options.include.includes("thinking");
  const hasExecutions = !options.include || options.include.includes("executions");
  const hasSystem = !options.include || options.include.includes("system_events");

  const needsStepPayloads =
    resolvedDetail.executions === "full" ||
    (hasThinking && resolvedDetail.thinking === "full") ||
    (hasSystem && resolvedDetail.system === "full") ||
    Boolean(options.output?.endsWith(".json"));

  const loadedStepsMap = new Map<string, Map<number, StepData[]>>();
  for (const [sid, turnIndices] of sessionTurnMap.entries()) {
    const sMap = store.getStepsForTurns(sid, turnIndices, {
      includeUndone: options.includeUndone,
      includePayloads: needsStepPayloads,
    });
    loadedStepsMap.set(sid, sMap);
  }

  const maxResultChars =
    typeof options.maxResultChars === "number" && options.maxResultChars > 0 ? options.maxResultChars : 2500;

  const normalizedFilePath = options.filePath ? options.filePath.replaceAll("\\", "/").toLowerCase() : undefined;

  const toolFilter = options.toolFilter;

  const outputSections: string[] = [];

  if (cappedNotice) {
    outputSections.push(cappedNotice);
  }

  for (const turn of slicedTurns) {
    const displayTurnIndex = options.includeSubtree === true ? turn.unifiedTurnIndex : turn.localTurnIndex;

    let header = `### [Turn ${displayTurnIndex}]`;
    if (options.includeSubtree === true || turn.sessionId !== targetSessionId) {
      const roleStr = turn.role ? `Role: ${turn.role}, ` : "";
      header += ` (${roleStr}Session: ${turn.sessionId}, Local Turn: ${turn.localTurnIndex})`;
    }
    outputSections.push(header);

    if (hasDialogue && turn.userPrompt) {
      outputSections.push(formatUserPrompt(turn.userPrompt, resolvedDetail.dialogue));
    }

    const sessionSteps = loadedStepsMap.get(turn.sessionId);
    const turnSteps = (sessionSteps?.get(turn.localTurnIndex) || []).filter((step) => {
      if (step.category === "execution" && !hasExecutions) return false;
      if (step.category === "system" && !hasSystem) return false;

      if (normalizedFilePath) {
        if (step.category !== "execution" && step.category !== undefined) return false;
        if (!step.filePath) return false;
        const stepFp = step.filePath.replaceAll("\\", "/").toLowerCase();
        if (!stepFp.includes(normalizedFilePath)) return false;
      }

      if (toolFilter) {
        if (step.category !== "execution" && step.category !== undefined) return false;
        if (toolFilter.name) {
          if (!step.toolName) return false;
          const targetNames = Array.isArray(toolFilter.name)
            ? toolFilter.name.map((n) => n.toLowerCase())
            : [toolFilter.name.toLowerCase()];
          if (!targetNames.includes(step.toolName.toLowerCase())) return false;
        }
        if (toolFilter.server) {
          if (step.serverName?.toLowerCase() !== toolFilter.server.toLowerCase()) {
            return false;
          }
        }
        if (toolFilter.status) {
          if (step.status?.toLowerCase() !== toolFilter.status.toLowerCase()) {
            return false;
          }
        }
        if (toolFilter.kind) {
          if (step.kind?.toLowerCase() !== toolFilter.kind.toLowerCase()) {
            return false;
          }
        }
      }
      return true;
    });

    // Render Executions / Thinking / System Events
    const execOnlySteps = turnSteps.filter(
      (step): step is Extract<StepData, { category: "execution" } | { category?: undefined }> =>
        step.category === "execution" || (step.category === undefined && Boolean(step.toolName)),
    );
    if (resolvedDetail.executions === "full") {
      for (const step of turnSteps) {
        const thinkingText = step.category === "agent" || step.category === undefined ? step.thinking : undefined;
        if (
          thinkingText &&
          hasThinking &&
          resolvedDetail.thinking !== "summary" &&
          resolvedDetail.thinking !== "compact"
        ) {
          outputSections.push(`> [!NOTE] Thinking\n> ${thinkingText.replaceAll("\n", "\n> ")}`);
        }

        if (step.category === "system" && hasSystem && resolvedDetail.system === "full") {
          const sysType = step.type || "SYSTEM";
          const sysBody = step.content ? `\n> ${step.content.replaceAll("\n", "\n> ")}` : "";
          outputSections.push(`> [!NOTE] System Event: ${sysType}${sysBody}`);
        } else if (step.category === "execution" || (step.category === undefined && step.toolName)) {
          outputSections.push(...formatFullExecutionStep(step, maxResultChars, store));
        }
      }
    } else if (resolvedDetail.executions === "compact") {
      if (hasThinking && resolvedDetail.thinking === "full") {
        for (const step of turnSteps) {
          const thinkingText = step.category === "agent" || step.category === undefined ? step.thinking : undefined;
          if (thinkingText) {
            outputSections.push(`> [!NOTE] Thinking\n> ${thinkingText.replaceAll("\n", "\n> ")}`);
          }
        }
      }

      if (hasExecutions && execOnlySteps.length > 0) {
        outputSections.push("**Executions**:");
        for (const step of execOnlySteps) {
          const sName = step.serverName ? `${step.serverName}/` : "";
          const tName = step.toolName || "execution";
          const target = step.filePath ? ` \`${step.filePath}\`` : "";
          const dur = step.toolDurationMs !== undefined ? ` (${step.toolDurationMs}ms)` : "";
          const err = step.errorMessage ? ` - ERROR: ${step.errorMessage.slice(0, 100)}` : "";
          outputSections.push(`- [${sName}${tName}]${target} - ${step.status}${dur}${err}`);
        }
      }
    } else {
      // resolvedDetail.executions === "summary"
      if (hasThinking && resolvedDetail.thinking === "full") {
        for (const step of turnSteps) {
          const thinkingText = step.category === "agent" || step.category === undefined ? step.thinking : undefined;
          if (thinkingText) {
            outputSections.push(`> [!NOTE] Thinking\n> ${thinkingText.replaceAll("\n", "\n> ")}`);
          }
        }
      }
    }

    if (hasDialogue && turn.assistantResponse) {
      outputSections.push(formatAssistantResponse(turn.assistantResponse, resolvedDetail.dialogue));
    }
    outputSections.push("");
  }

  const formattedText = outputSections.join("\n").trim();

  // Export to disk if output option specified (routed through confined output writer)
  if (options.output) {
    const sanitizedId = (targetSessionId || "query").replace(/[^a-zA-Z0-9_-]/g, "_");
    const isJson = options.output.trim().toLowerCase().endsWith(".json");
    const defaultFilename = `transcript_${sanitizedId}_${Date.now()}${isJson ? ".json" : ".md"}`;

    const exportPayload = isJson
      ? {
          sessionId: targetSessionId,
          includeSubtree: options.includeSubtree,
          detailLevel: options.detailLevel || "compact",
          resolvedDetailLevel: resolvedDetail,
          turnCount: slicedTurns.length,
          turns: slicedTurns.map((t) => ({
            turnIndex: t.unifiedTurnIndex,
            localTurnIndex: t.localTurnIndex,
            sessionId: t.sessionId,
            role: t.role,
            userPrompt: t.userPrompt,
            assistantResponse: t.assistantResponse,
            steps: loadedStepsMap.get(t.sessionId)?.get(t.localTurnIndex) || [],
          })),
        }
      : formattedText;

    const writeResult = writeConfinedOutput(exportPayload, options.output, defaultFilename, {
      config: options.config,
      tool: "query_transcript",
    });

    if (!writeResult.ok) {
      return {
        text: writeResult.error,
        truncated: false,
        charCount: 0,
        isError: true,
      };
    }

    return {
      text: `Transcript successfully exported to: ${writeResult.targetPath} (${formattedText.length} characters)`,
      truncated: false,
      charCount: formattedText.length,
    };
  }

  return {
    text: formattedText,
    raw: slicedTurns,
    truncated: false,
    charCount: formattedText.length,
  };
}

export async function getSessionDetailsFromDb(
  sessionId: string,
  options: {
    includeToolCalls?: boolean;
    includeCallResults?: boolean;
    startStep?: number;
    endStep?: number;
    excludeContent?: boolean;
    conversationStepsOnly?: boolean;
    reverseSteps?: boolean;
    startConversationStep?: number;
    endConversationStep?: number;
    includeUndone?: boolean;
  } = {},
): Promise<any> {
  const store = getStore();
  const session = store.getSession(sessionId);
  if (!session) return null;

  const includeSteps = !!(options.includeToolCalls || options.includeCallResults || options.conversationStepsOnly);
  let fetchedSteps = includeSteps
    ? store.getSteps(session.id, {
        includeUndone: options.includeUndone,
        includePayloads: !options.excludeContent,
      })
    : [];

  const { startStep, endStep, startConversationStep, endConversationStep } = options;
  if (startStep !== undefined) {
    fetchedSteps = fetchedSteps.filter((s) => s.stepIndex >= startStep);
  }
  if (endStep !== undefined) {
    fetchedSteps = fetchedSteps.filter((s) => s.stepIndex <= endStep);
  }
  if (options.conversationStepsOnly) {
    fetchedSteps = fetchedSteps.filter((s) => s.category === "user" || s.category === "agent");
  }

  const dbChunks: Array<{ step_index: number; chunk_text: string }> = [];

  // Query all steps (without payloads) for this session to build the absolute conversation_step_index mapping
  const allConvSteps = store.getSteps(session.id, {
    includeUndone: options.includeUndone,
    includePayloads: false,
  });
  const sortedConvSteps = [...allConvSteps].sort((a, b) => a.stepIndex - b.stepIndex);
  const convStepIndexMap = new Map<number, number>();
  sortedConvSteps.forEach((step, idx) => {
    convStepIndexMap.set(step.stepIndex, idx + 1);
  });

  if (startConversationStep !== undefined) {
    fetchedSteps = fetchedSteps.filter((s) => (convStepIndexMap.get(s.stepIndex) ?? 0) >= startConversationStep);
  }
  if (endConversationStep !== undefined) {
    fetchedSteps = fetchedSteps.filter(
      (s) => (convStepIndexMap.get(s.stepIndex) ?? Number.MAX_SAFE_INTEGER) <= endConversationStep,
    );
  }
  if (options.reverseSteps) {
    fetchedSteps = [...fetchedSteps].reverse();
  }

  const dbSteps = fetchedSteps.map((s) => ({
    step_index: s.stepIndex,
    type: s.type,
    source: s.source,
    status: s.status,
    content: s.category !== "execution" ? s.content : undefined,
    thinking: s.category === "agent" || s.category === undefined ? s.thinking : undefined,
    tool_calls: s.toolCalls,
    created_at: s.createdAt,
    is_undone: Boolean(s.isUndone || (s as any).is_undone),
    conversation_step_index: convStepIndexMap.get(s.stepIndex) ?? null,
  }));

  return {
    id: session.id,
    adapter: session.adapter,
    title: session.title,
    project_path: session.projectPath,
    created_at: session.createdAt,
    first_prompt: session.firstPrompt,
    second_prompt: session.secondPrompt,
    parent_id: session.parentId || null,
    chunks: dbChunks,
    steps: dbSteps,
  };
}
