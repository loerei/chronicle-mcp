import fs from "node:fs";
import path from "node:path";
import type {
  GranularDetailLevel,
  SessionBenchmarkMetrics,
  SessionData,
  StepData,
  ToolUsageReport,
  ToolUsageStatsOptions,
  TranscriptComponentDetailLevel,
  TranscriptDetailLevel,
  TurnData,
} from "./adapters/types.js";
import { type SearchResult as DbSearchResult, getStore, SearchHistoryFilter } from "./db.js";
import { getEmbeddingClient } from "./embeddings.js";

export type { GranularDetailLevel, TranscriptComponentDetailLevel, TranscriptDetailLevel };

import { checkMessageDeliveryForSession } from "./adapters/index.js";
import { estimateTokensFromText, stripAnsi } from "./adapters/utils.js";
import { formatSearchHistoryMarkdown, projectFields } from "./presentation.js";

export type SearchResult = DbSearchResult;

export { SearchHistoryFilter };

export interface SearchHistoryOptions {
  query?: string;
  mode?: "hybrid" | "semantic" | "keyword";
  scope?: "workspace" | "all";
  projectPath?: string;
  filter?: SearchHistoryFilter;
  limit?: number;
  format?: "markdown" | "json";
  detailLevel?: "compact" | "full";
  fields?: string[] | string;
  order?: string[] | string;
  maxSnippetChars?: number;
  output?: string;
}

export interface SearchHistoryResult {
  sessionId: string;
  turnIndex: number;
  title: string;
  role?: string;
  projectPath?: string | null;
  score: number;
  matchedUserPrompt: string;
  matchedAssistantSnippet: string;
  createdAt: number;
  conversationLink: string;
}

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
}

export interface QueryTranscriptResult {
  text: string;
  raw?: any;
  truncated: boolean;
  charCount: number;
}

export function dotProduct(a: number[], b: number[]): number {
  let val = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    val += a[i] * b[i];
  }
  return val;
}

function tryFormatPayload(data: any, maxChars: number): string {
  if (data === undefined || data === null) return "";
  let text = "";
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      text = JSON.stringify(parsed, null, 2);
    } catch {
      text = stripAnsi(data);
    }
  } else {
    try {
      text = JSON.stringify(data, null, 2);
    } catch {
      text = String(data);
    }
  }

  if (maxChars > 0 && text.length > maxChars) {
    return text.slice(0, maxChars) + `\n... [Truncated: output exceeded ${maxChars} characters]`;
  }
  return text;
}

export async function searchHistory(
  optionsOrQueryVector: SearchHistoryOptions | number[] | Float32Array,
  legacyLimit = 5,
  legacyOptions: {
    projectPath?: string;
    scope?: "workspace" | "all";
    filter?: SearchHistoryFilter;
  } = {},
): Promise<any> {
  const store = getStore();

  // Handle legacy signature (queryVector, limit, options)
  if (Array.isArray(optionsOrQueryVector) || optionsOrQueryVector instanceof Float32Array) {
    const results = store.searchTurnsVector(optionsOrQueryVector, legacyLimit, legacyOptions);
    return results.map(
      (r): DbSearchResult => ({
        sessionId: r.sessionId,
        adapter: "",
        title: r.title,
        projectPath: r.projectPath,
        stepIndex: r.turnIndex,
        chunkText: r.userPrompt,
        similarity: r.similarity,
      }),
    );
  }

  const options: SearchHistoryOptions = optionsOrQueryVector || {};
  const query = options.query ? options.query.trim() : "";
  if (!query) {
    if (options.format === "markdown") {
      return `No matching history turns found for "${query}".`;
    }
    return [];
  }

  const mode = options.mode || "hybrid";
  const limit =
    typeof options.limit === "number" && !Number.isNaN(options.limit)
      ? Math.max(1, Math.min(Math.floor(options.limit), 100))
      : 10;
  const maxSnippetChars =
    typeof options.maxSnippetChars === "number" && !Number.isNaN(options.maxSnippetChars)
      ? Math.max(20, Math.min(Math.floor(options.maxSnippetChars), 500))
      : 120;
  const candidateLimit = Math.max(limit * 3, 20);
  const projectPath = options.projectPath;
  const scope = options.scope;
  const filter = options.filter;

  let candidates: SearchHistoryResult[] = [];

  if (mode === "keyword") {
    const ftsResults = store.searchTurnsFTS(query, candidateLimit, {
      projectPath,
      scope,
      filter,
    });
    candidates = ftsResults.map((r, idx) => ({
      sessionId: r.sessionId,
      turnIndex: r.turnIndex,
      title: r.title,
      role: r.role,
      projectPath: r.projectPath,
      score: 1 / (60 + idx + 1),
      matchedUserPrompt: r.userPrompt,
      matchedAssistantSnippet: r.assistantSnippet,
      createdAt: r.createdAt,
      conversationLink: `conversation://${r.sessionId}`,
    }));
  } else if (mode === "semantic") {
    const [queryVec] = await getEmbeddingClient().embed([query]);
    const vecResults = store.searchTurnsVector(queryVec, candidateLimit, {
      projectPath,
      scope,
      filter,
    });
    candidates = vecResults.map((r) => ({
      sessionId: r.sessionId,
      turnIndex: r.turnIndex,
      title: r.title,
      role: r.role,
      projectPath: r.projectPath,
      score: r.similarity,
      matchedUserPrompt: r.userPrompt,
      matchedAssistantSnippet: r.assistantSnippet,
      createdAt: r.createdAt,
      conversationLink: `conversation://${r.sessionId}`,
    }));
  } else {
    // mode === "hybrid" (Default)
    const ftsResults = store.searchTurnsFTS(query, candidateLimit, {
      projectPath,
      scope,
      filter,
    });
    let vecResults: any[] = [];
    try {
      const [queryVec] = await getEmbeddingClient().embed([query]);
      vecResults = store.searchTurnsVector(queryVec, candidateLimit, {
        projectPath,
        scope,
        filter,
      });
    } catch (e: any) {
      console.error("[Chronicle Search] Embedding generation fallback to keyword-only:", e?.message || String(e));
    }

    const rrfScores = new Map<string, { item: any; rrfScore: number }>();

    // Reciprocal Rank Fusion: RRF(d) = sum 1 / (k + rank), k = 60
    ftsResults.forEach((r, idx) => {
      const key = `${r.sessionId}:${r.turnIndex}`;
      const rank = idx + 1;
      const score = 1 / (60 + rank);
      rrfScores.set(key, { item: r, rrfScore: score });
    });

    vecResults.forEach((r, idx) => {
      const key = `${r.sessionId}:${r.turnIndex}`;
      const rank = idx + 1;
      const score = 1 / (60 + rank);
      if (rrfScores.has(key)) {
        rrfScores.get(key)!.rrfScore += score;
      } else {
        rrfScores.set(key, { item: r, rrfScore: score });
      }
    });

    candidates = Array.from(rrfScores.values()).map(({ item, rrfScore }) => ({
      sessionId: item.sessionId,
      turnIndex: item.turnIndex,
      title: item.title,
      role: item.role,
      projectPath: item.projectPath,
      score: rrfScore,
      matchedUserPrompt: item.userPrompt,
      matchedAssistantSnippet: item.assistantSnippet,
      createdAt: item.createdAt,
      conversationLink: `conversation://${item.sessionId}`,
    }));
  }

  // Deterministic tie-breaking
  candidates.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
    const timeDiff = b.createdAt - a.createdAt;
    if (timeDiff !== 0) return timeDiff;
    const sessDiff = a.sessionId.localeCompare(b.sessionId);
    if (sessDiff !== 0) return sessDiff;
    return a.turnIndex - b.turnIndex;
  });

  const slicedCandidates = candidates.slice(0, limit);

  if (options.format === "markdown") {
    return formatSearchHistoryMarkdown(query, slicedCandidates, mode, maxSnippetChars);
  }

  if (options.format === "json") {
    if (options.fields || options.order) {
      return projectFields(slicedCandidates, options.fields ?? options.order, "search");
    }
    if (options.detailLevel === "compact") {
      return projectFields(slicedCandidates, undefined, "search");
    }
    return slicedCandidates;
  }

  if (options.fields || options.order) {
    return projectFields(slicedCandidates, options.fields ?? options.order, "search");
  }

  return slicedCandidates;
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
    sections.push(`**Arguments**:\n\`\`\`json\n${tryFormatPayload(step.toolArgs, maxResultChars)}\n\`\`\``);
  }
  if (step.toolResult) {
    sections.push(`**Result**:\n\`\`\`\n${tryFormatPayload(step.toolResult, maxResultChars)}\n\`\`\``);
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
    } else if (options.turnIndex <= T) {
      slicedTurns = [allTurns[options.turnIndex - 1]];
    } else {
      slicedTurns = [];
    }
  } else if (options.lastTurns !== undefined) {
    if (options.lastTurns <= 0) {
      slicedTurns = [];
    } else {
      slicedTurns = allTurns.slice(-Math.min(T, options.lastTurns));
    }
  } else if (options.startTurn !== undefined || options.endTurn !== undefined) {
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
    const unifiedIndex = turn.unifiedTurnIndex;

    let header = `### [Turn ${unifiedIndex}]`;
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

    // Render Executions / Thinking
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

        if (step.category === "execution" || (step.category === undefined && step.toolName)) {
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

      if (turnSteps.length > 0) {
        outputSections.push("**Executions**:");
        for (const step of turnSteps) {
          const isExecLike = step.category === "execution" || step.category === undefined;
          const sName = isExecLike && step.serverName ? `${step.serverName}/` : "";
          const tName = (isExecLike ? step.toolName : undefined) || step.category;
          const target = isExecLike && step.filePath ? ` \`${step.filePath}\`` : "";
          const dur = isExecLike && step.toolDurationMs !== undefined ? ` (${step.toolDurationMs}ms)` : "";
          const err = isExecLike && step.errorMessage ? ` - ERROR: ${step.errorMessage.slice(0, 100)}` : "";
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

  // Export to disk if output option specified
  if (options.output) {
    try {
      const rawPath = options.output;
      let targetPath = path.resolve(rawPath);

      const isDir = (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) || !path.extname(targetPath);

      if (isDir) {
        const sanitizedId = (targetSessionId || "query").replace(/[^a-zA-Z0-9_-]/g, "_");
        const ext = rawPath.endsWith(".json") ? ".json" : ".md";
        fs.mkdirSync(targetPath, { recursive: true });
        targetPath = path.join(targetPath, `transcript_${sanitizedId}_${Date.now()}${ext}`);
      } else {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      }

      if (targetPath.endsWith(".json")) {
        const exportData = {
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
        };
        fs.writeFileSync(targetPath, JSON.stringify(exportData, null, 2), "utf8");
      } else {
        fs.writeFileSync(targetPath, formattedText, "utf8");
      }

      return {
        text: `Transcript successfully exported to: ${targetPath} (${formattedText.length} characters)`,
        truncated: false,
        charCount: formattedText.length,
      };
    } catch (err: any) {
      return {
        text: `Error exporting transcript: ${err?.message || String(err)}`,
        truncated: false,
        charCount: 0,
      };
    }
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

interface StepAnalysis {
  minCreatedAt: number;
  maxCreatedAt: number;
  errorStepsCount: number;
  toolCallsCount: number;
  stepContextTokens: number[];
  stepThinkingTokens: number[];
}

function countToolCalls(toolCalls: unknown): number {
  if (typeof toolCalls !== "string" || !toolCalls) return 0;
  try {
    const parsed = JSON.parse(toolCalls);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function analyzeSteps(steps: StepData[]): StepAnalysis {
  let minCreatedAt = Infinity;
  let maxCreatedAt = -Infinity;
  let errorStepsCount = 0;
  let toolCallsCount = 0;
  const stepContextTokens: number[] = [];
  const stepThinkingTokens: number[] = [];

  for (const step of steps) {
    if (step.createdAt !== undefined) {
      minCreatedAt = Math.min(minCreatedAt, step.createdAt);
      maxCreatedAt = Math.max(maxCreatedAt, step.createdAt);
    }

    if (step.status === "ERROR") {
      errorStepsCount++;
    }

    if (step.category === "execution" || (step.category === undefined && step.toolName !== undefined)) {
      toolCallsCount++;
    } else {
      toolCallsCount += countToolCalls(step.type === "PLANNER_RESPONSE" ? step.toolCalls : undefined);
    }

    let contextText = "";
    if (step.category === "user") {
      contextText = step.content || "";
    } else if (step.category === "agent") {
      contextText = (step.content || "") + "\n" + (step.thinking || "");
    } else if (step.category === "execution") {
      contextText = [
        step.toolName || "",
        step.serverName || "",
        step.filePath || "",
        step.toolArgs || "",
        step.toolResult || "",
        step.errorMessage || "",
      ]
        .filter(Boolean)
        .join(" ");
    } else if (step.category === "system") {
      contextText = step.content || "";
    } else {
      // Legacy structure
      const contentStr = step.content || "";
      const toolCallsStr = typeof step.toolCalls === "string" ? step.toolCalls : "";
      contextText = contentStr + toolCallsStr;
    }

    const thinkingStr = step.category === "agent" || step.category === undefined ? step.thinking || "" : "";
    stepContextTokens.push(contextText ? estimateTokensFromText(contextText) : 0);
    stepThinkingTokens.push(thinkingStr ? estimateTokensFromText(thinkingStr) : 0);
  }

  return { minCreatedAt, maxCreatedAt, errorStepsCount, toolCallsCount, stepContextTokens, stepThinkingTokens };
}

interface CachingMetrics {
  cumulativeInputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  estimatedOutputTokens: number;
  lastModelCallIndex: number;
  peakContextSize: number;
  currentContextSize: number;
  checkpointsCount: number;
}

function sumTokens(tokens: number[], start: number, end: number): number {
  let sum = 0;
  for (let i = start; i < end; i++) {
    sum += tokens[i];
  }
  return sum;
}

export function isCheckpointStep(step: StepData): boolean {
  if (step.type === "CHECKPOINT") return true;
  if (
    step.category === "system" &&
    step.content &&
    (step.content.startsWith("{{ CHECKPOINT") ||
      step.content.includes("CHECKPOINT") ||
      step.content.startsWith("# Resuming from a compaction"))
  ) {
    return true;
  }
  return false;
}

export function isConversationalStep(step: StepData): boolean {
  if (step.category === "user") return true;
  if (step.source === "USER_EXPLICIT" || step.type === "USER_INPUT") return true;
  return false;
}

export function isPlannerResponseStep(step: StepData): boolean {
  if (step.category === "agent") return true;
  if (step.type === "PLANNER_RESPONSE") return true;
  if (step.source === "MODEL" && !step.category && (!step.type || step.type === "PLANNER_RESPONSE")) return true;
  return false;
}

function isPlannerModelCall(step: StepData, index: number, steps: StepData[]): boolean {
  if (step.type === "PLANNER_RESPONSE" || step.source === "MODEL") return true;
  if (step.category === "agent") return true;
  if (step.category === "execution") {
    // If previous step was an agent step (dialogue/thoughts) within the same model response,
    // they share the same model call. Otherwise, sequential tool calls are distinct model invocations.
    if (index > 0 && steps[index - 1].category === "agent") {
      return false;
    }
    return true;
  }
  return false;
}

function simulateCaching(steps: StepData[], stepContextTokens: number[], stepThinkingTokens: number[]): CachingMetrics {
  let cumulativeInputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let estimatedOutputTokens = 0;
  let peakContextSize = 0;
  let lastModelCallIndex = -1;
  let activeStartIndex = 0;
  let checkpointsCount = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (isCheckpointStep(step)) {
      activeStartIndex = i;
      checkpointsCount++;
      continue;
    }

    if (!isPlannerModelCall(step, i, steps)) continue;

    // The context size presented to the model at step i is all accumulated preceding active steps
    const currentContextTokens = Math.max(
      stepContextTokens[activeStartIndex] || 0,
      sumTokens(stepContextTokens, activeStartIndex, i),
    );

    cumulativeInputTokens += currentContextTokens;
    if (currentContextTokens > peakContextSize) {
      peakContextSize = currentContextTokens;
    }

    let hit = 0;
    let miss = 0;

    if (lastModelCallIndex === -1 || lastModelCallIndex < activeStartIndex) {
      miss = currentContextTokens;
    } else {
      const prevContextTokens = Math.max(
        stepContextTokens[activeStartIndex] || 0,
        sumTokens(stepContextTokens, activeStartIndex, lastModelCallIndex + 1),
      );
      hit = Math.min(prevContextTokens, currentContextTokens);
      miss = Math.max(0, currentContextTokens - prevContextTokens);
    }

    cacheHitTokens += hit;
    cacheMissTokens += miss;
    estimatedOutputTokens += stepContextTokens[i] + stepThinkingTokens[i];

    lastModelCallIndex = i;
  }

  const currentContextSize = sumTokens(stepContextTokens, activeStartIndex, steps.length);

  return {
    cumulativeInputTokens,
    cacheHitTokens,
    cacheMissTokens,
    estimatedOutputTokens,
    lastModelCallIndex,
    peakContextSize,
    currentContextSize,
    checkpointsCount,
  };
}

function computeExactUsageMetrics(steps: StepData[], exactSteps: StepData[]): CachingMetrics {
  let cumulativeInputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let estimatedOutputTokens = 0;
  let peakContextSize = 0;
  let currentContextSize = 0;

  for (const step of exactSteps) {
    const input = step.inputTokens ?? 0;
    const cacheRead = step.cacheReadTokens ?? 0;
    const cacheWrite = step.cacheWriteTokens ?? 0;
    const context = step.contextTokens ?? input + cacheRead + cacheWrite;
    const output = step.outputTokens ?? 0;
    const thinking = step.thinkingTokens ?? 0;

    cumulativeInputTokens += context;
    cacheHitTokens += cacheRead;
    cacheMissTokens += input + cacheWrite;
    estimatedOutputTokens += output + thinking;

    if (context > peakContextSize) {
      peakContextSize = context;
    }
    currentContextSize = context + output + thinking;
  }

  if (currentContextSize > peakContextSize) {
    peakContextSize = currentContextSize;
  }

  const checkpointsCount = steps.filter(isCheckpointStep).length;

  return {
    cumulativeInputTokens,
    cacheHitTokens,
    cacheMissTokens,
    estimatedOutputTokens,
    lastModelCallIndex: exactSteps.length - 1,
    peakContextSize,
    currentContextSize,
    checkpointsCount,
  };
}

function computeSingleSessionMetrics(sessionId: string, session: any, steps: StepData[]): SessionBenchmarkMetrics {
  const hasDetailedSteps = steps.length > 0;

  let totalSteps = steps.length;
  let toolCallsCount = 0;
  let durationMs: number | null = null;
  let cumulativeInputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let cacheHitRate = 0;
  let estimatedCostSavings = 0;
  let peakContextSize = 0;
  let currentContextSize = 0;
  let checkpointsCount = 0;
  let estimatedOutputTokens = 0;
  let errorStepsCount = 0;

  if (hasDetailedSteps) {
    const analysis = analyzeSteps(steps);
    errorStepsCount = analysis.errorStepsCount;
    toolCallsCount = analysis.toolCallsCount;
    const { stepContextTokens, stepThinkingTokens } = analysis;

    const exactSteps = steps.filter(
      (s) =>
        s.tokenSource === "exact" &&
        (s.contextTokens !== undefined ||
          s.inputTokens !== undefined ||
          s.cacheReadTokens !== undefined ||
          s.cacheWriteTokens !== undefined),
    );
    const cache =
      exactSteps.length > 0
        ? computeExactUsageMetrics(steps, exactSteps)
        : simulateCaching(steps, stepContextTokens, stepThinkingTokens);
    cumulativeInputTokens = cache.cumulativeInputTokens;
    cacheHitTokens = cache.cacheHitTokens;
    cacheMissTokens = cache.cacheMissTokens;
    estimatedOutputTokens = cache.estimatedOutputTokens;
    peakContextSize = cache.peakContextSize;
    currentContextSize = cache.currentContextSize;
    checkpointsCount = cache.checkpointsCount;
    const lastModelCallIndex = cache.lastModelCallIndex;

    if (lastModelCallIndex === -1) {
      const total = stepContextTokens.reduce((a, b) => a + b, 0);
      cacheMissTokens = total;
      cumulativeInputTokens = total;
      peakContextSize = total;
      currentContextSize = total;
    }

    if (cumulativeInputTokens > 0) {
      cacheHitRate = (cacheHitTokens / cumulativeInputTokens) * 100;
      estimatedCostSavings = (1 - (cacheMissTokens + 0.1 * cacheHitTokens) / cumulativeInputTokens) * 100;
    }

    if (analysis.minCreatedAt !== Infinity && analysis.maxCreatedAt !== -Infinity) {
      durationMs = analysis.maxCreatedAt - analysis.minCreatedAt;
    }
  } else {
    // Fallback
    const chunks = session.chunks || [];
    totalSteps = chunks.length || (session.totalSteps ?? 0);
    let fullChunksText = "";
    for (const chunk of chunks) {
      fullChunksText += (chunk.text || "") + "\n";
    }

    if (fullChunksText) {
      const total = estimateTokensFromText(fullChunksText);
      cacheMissTokens = Math.ceil(total * 0.6);
      estimatedOutputTokens = Math.ceil(total * 0.4);
      cumulativeInputTokens = cacheMissTokens;
      peakContextSize = total;
      currentContextSize = total;
    }
  }

  return {
    sessionId,
    title: session.title,
    totalSteps,
    toolCallsCount,
    durationMs,
    cumulativeInputTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheHitRate,
    estimatedCostSavings,
    peakContextSize,
    currentContextSize,
    checkpointsCount,
    estimatedOutputTokens,
    errorStepsCount,
    hasDetailedSteps,
  };
}

export async function computeSessionBenchmarks(sessionIds: string[]): Promise<SessionBenchmarkMetrics[]> {
  const store = getStore();
  const metricsList: SessionBenchmarkMetrics[] = [];

  for (const sessionId of sessionIds) {
    const session = store.getSession(sessionId);
    if (!session) {
      continue;
    }

    const turns = store.getTurns(session.id, { includeUndone: false });
    const steps = store.getSteps(session.id, { includeUndone: false });

    const metrics = computeSingleSessionMetrics(session.id, session, steps);
    if (turns.length > 0) {
      metrics.totalTurns = turns.length;
      let cumOutput = 0;
      let cumThinking = 0;
      let toolCnt = 0;
      let errCnt = 0;
      let totalDur = 0;

      for (const turn of turns) {
        cumOutput += turn.outputTokens ?? 0;
        cumThinking += turn.thinkingTokens ?? 0;
        toolCnt += turn.toolCount ?? 0;
        errCnt += turn.errorCount ?? 0;
        totalDur += turn.durationMs ?? 0;
      }

      if (metrics.cumulativeInputTokens === 0) {
        let cumInput = 0;
        for (const turn of turns) {
          cumInput += turn.inputTokens ?? 0;
        }
        if (cumInput > 0) {
          metrics.cumulativeInputTokens = cumInput;
          metrics.peakContextSize = cumInput;
          metrics.currentContextSize = cumInput;
          metrics.cacheHitTokens = Math.max(0, cumInput - (turns[0].inputTokens ?? 0));
          metrics.cacheMissTokens = cumInput - metrics.cacheHitTokens;
          metrics.cacheHitRate = (metrics.cacheHitTokens / cumInput) * 100;
          metrics.estimatedCostSavings =
            (1 - (metrics.cacheMissTokens + 0.1 * metrics.cacheHitTokens) / cumInput) * 100;
        }
      }

      if (cumOutput + cumThinking > 0) {
        metrics.estimatedOutputTokens = Math.max(metrics.estimatedOutputTokens, cumOutput + cumThinking);
      }
      if (toolCnt > 0) {
        metrics.toolCallsCount = Math.max(metrics.toolCallsCount, toolCnt);
      }
      if (errCnt > 0) {
        metrics.errorStepsCount = Math.max(metrics.errorStepsCount, errCnt);
      }
      if (totalDur > 0 && !metrics.durationMs) {
        metrics.durationMs = totalDur;
      }
    }
    metricsList.push(metrics);
  }

  return metricsList;
}

export async function getToolUsageStats(options: ToolUsageStatsOptions = {}): Promise<ToolUsageReport> {
  const store = getStore();
  return store.getToolUsageStats(options);
}

export interface StepContextPoint {
  stepIndex: number;
  type: string;
  source: string;
  tokens: number;
  cumulativeContextSize: number;
  cumulativeOutputTokens: number;
  isConversational: boolean;
  isCheckpoint: boolean;
  contentPreview: string;
  createdAt?: number;
}

export function generateInteractiveContextChartHtml(
  sessionId: string,
  sessionTitle: string,
  steps: StepData[],
): string {
  if (!steps || steps.length === 0) {
    return `<!DOCTYPE html><html><body><h1>No steps recorded for session: ${sessionId}</h1></body></html>`;
  }

  const analysis = analyzeSteps(steps);
  const { stepContextTokens, stepThinkingTokens } = analysis;

  const points: StepContextPoint[] = [];
  let activeStartIndex = 0;
  let currentContextSize = 0;
  let runningOutputTokens = 0;
  let checkpointCount = 0;
  let conversationalCount = 0;
  let peakContextSize = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const tokens = stepContextTokens[i] || 0;
    const isCheckpoint = isCheckpointStep(step);
    const isConversational = isConversationalStep(step);
    const isPlannerResponse = isPlannerResponseStep(step);

    if (isCheckpoint) {
      activeStartIndex = i;
      checkpointCount++;
    }
    if (isConversational) {
      conversationalCount++;
    }
    if (isPlannerResponse) {
      runningOutputTokens += tokens + (stepThinkingTokens[i] || 0);
    }

    currentContextSize = sumTokens(stepContextTokens, activeStartIndex, i + 1);
    if (currentContextSize > peakContextSize) {
      peakContextSize = currentContextSize;
    }

    const contentRaw =
      step.category === "user" || step.category === "system"
        ? step.content || ""
        : step.category === "agent"
          ? step.content || step.thinking || ""
          : step.category === "execution"
            ? step.toolResult || step.toolArgs || ""
            : step.content || step.thinking || step.toolResult || step.toolArgs || "";
    const previewStr = contentRaw
      .slice(0, 150)
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");

    let tag = step.category ? step.category.toUpperCase() : typeof step.type === "string" ? step.type : "STEP";
    if (isCheckpoint) tag = "CHECKPOINT";
    if (isConversational) tag = "USER";
    if (step.category === "execution" && step.toolName) tag = `TOOL (${step.toolName})`;

    points.push({
      stepIndex: step.stepIndex ?? i,
      type: tag,
      source: typeof step.source === "string" ? step.source : step.category || "N/A",
      tokens,
      cumulativeContextSize: currentContextSize,
      cumulativeOutputTokens: runningOutputTokens,
      isConversational,
      isCheckpoint,
      contentPreview: previewStr,
      createdAt: step.createdAt,
    });
  }

  const stepSpacing = 24;
  const paddingLeft = 75;
  const paddingRight = 40;
  const paddingTop = 40;
  const paddingBottom = 45;
  const chartHeight = 520;
  const innerHeight = chartHeight - paddingTop - paddingBottom;

  const totalWidth = Math.max(1200, paddingLeft + paddingRight + points.length * stepSpacing);
  const innerWidth = totalWidth - paddingLeft - paddingRight;

  const maxValTokens = Math.max(peakContextSize, runningOutputTokens);
  const rawMax = Math.max(10000, maxValTokens * 1.1);
  const majorUnit = rawMax >= 200000 ? 50000 : 10000;
  const maxVal = Math.ceil(rawMax / majorUnit) * majorUnit;
  const minorStep = maxVal > 300000 ? 5000 : 1000;

  function getX(idx: number): number {
    if (points.length <= 1) return paddingLeft + innerWidth / 2;
    return paddingLeft + (idx / (points.length - 1)) * innerWidth;
  }

  function getY(val: number): number {
    return paddingTop + innerHeight - (val / maxVal) * innerHeight;
  }

  let yGridHtml = "";
  let stickyYGridLabelsHtml = "";

  for (let val = 0; val <= maxVal; val += minorStep) {
    const yPos = getY(val);
    const is100k = val > 0 && val % 100000 === 0;
    const is10k = val % 10000 === 0;

    let strokeColor = "rgba(42, 48, 60, 0.25)";
    let strokeWidth = "0.5";
    let dashArray = "1 3";

    if (is100k) {
      strokeColor = "rgba(167, 139, 250, 0.5)";
      strokeWidth = "1.5";
      dashArray = "4 4";
    } else if (is10k) {
      strokeColor = "rgba(99, 102, 241, 0.35)";
      strokeWidth = "1";
      dashArray = "2 4";
    }

    yGridHtml += `<line x1="${paddingLeft}" y1="${yPos}" x2="${totalWidth - paddingRight}" y2="${yPos}" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-dasharray="${dashArray}"/>\n`;

    if (is100k || is10k || val === 0) {
      const labelText = val === 0 ? "0 tok" : `${val / 1000}k tok`;
      let textColor = "#6e7681";
      if (is100k) {
        textColor = "#c4b5fd";
      } else if (is10k) {
        textColor = "#8b949e";
      }
      const fontWeight = is100k ? "bold" : "normal";

      stickyYGridLabelsHtml += `<text x="${paddingLeft - 12}" y="${yPos + 4}" fill="${textColor}" font-size="10" font-weight="${fontWeight}" text-anchor="end" font-family="sans-serif">${labelText}</text>\n`;
    }
  }

  const polylineCoords = points
    .map((p, idx) => `${getX(idx).toFixed(1)},${getY(p.cumulativeContextSize).toFixed(1)}`)
    .join(" ");
  const outputPolylineCoords = points
    .map((p, idx) => `${getX(idx).toFixed(1)},${getY(p.cumulativeOutputTokens).toFixed(1)}`)
    .join(" ");
  const firstX = getX(0).toFixed(1);
  const lastX = getX(points.length - 1).toFixed(1);
  const baselineY = (chartHeight - paddingBottom).toFixed(1);
  const areaPolygonCoords = `${firstX},${baselineY} ${polylineCoords} ${lastX},${baselineY}`;
  const outputAreaPolygonCoords = `${firstX},${baselineY} ${outputPolylineCoords} ${lastX},${baselineY}`;

  let checkpointsHtml = "";
  let dataPointsHtml = "";
  let interactiveNodesHtml = "";
  let xAxisLabelsHtml = "";
  let checkpointNum = 0;

  points.forEach((p, idx) => {
    const cx = getX(idx);
    const cy = getY(p.cumulativeContextSize);

    if (p.isCheckpoint) {
      checkpointNum++;
      checkpointsHtml += `
        <g class="checkpoint-group" data-step="${p.stepIndex}">
          <line x1="${cx}" y1="${paddingTop}" x2="${cx}" y2="${chartHeight - paddingBottom}" stroke="#ef4444" stroke-width="2" stroke-dasharray="4 4"/>
          <rect x="${cx - 45}" y="${paddingTop - 25}" width="90" height="20" rx="4" fill="#ef4444" opacity="0.9"/>
          <text x="${cx}" y="${paddingTop - 11}" fill="#ffffff" font-size="11" font-weight="bold" text-anchor="middle" font-family="sans-serif">CHECKPOINT ${checkpointNum}</text>
        </g>`;
    }

    let fillColor = "#6366f1";
    let radius = 3;
    let pointClass = "point-normal";
    let hitClass = "hit-target";

    if (p.isConversational) {
      fillColor = "#10b981";
      radius = 5;
      pointClass = "point-conversational";
      hitClass += " hit-target-conversational";
    } else if (p.isCheckpoint) {
      fillColor = "#ef4444";
      radius = 6;
      pointClass = "point-checkpoint";
    }

    dataPointsHtml += `<circle class="${pointClass}" cx="${cx}" cy="${cy}" r="${radius}" fill="${fillColor}" stroke="#161b22" stroke-width="1.5"/>\n`;

    interactiveNodesHtml += `
      <circle class="${hitClass}" cx="${cx}" cy="${cy}" r="12" fill="transparent" 
        data-idx="${idx}"
      />\n`;

    if (idx % 5 === 0 || p.isConversational || p.isCheckpoint || idx === points.length - 1) {
      let labelColor = "#8b949e";
      let guideColor = "rgba(42, 48, 60, 0.7)";

      if (p.isCheckpoint) {
        labelColor = "#ef4444";
      } else if (p.isConversational) {
        labelColor = "#10b981";
        guideColor = "rgba(16, 185, 129, 0.4)";
      }

      if (!p.isCheckpoint) {
        xAxisLabelsHtml += `<line x1="${cx}" y1="${cy + 4}" x2="${cx}" y2="${chartHeight - 24}" stroke="${guideColor}" stroke-dasharray="2 3" stroke-width="1"/>\n`;
      }

      xAxisLabelsHtml += `<text x="${cx}" y="${chartHeight - 12}" fill="${labelColor}" font-size="10" text-anchor="middle" font-family="sans-serif">#${p.stepIndex}</text>\n`;
    }
  });

  function formatStepFullContent(step: StepData): string {
    if (!step) return "";
    const parts: string[] = [];

    if (step.category === "execution" || step.category === undefined) {
      if (step.toolName) {
        parts.push(`Tool: ${step.toolName}${step.serverName ? ` (${step.serverName})` : ""}`);
      }
      if (step.filePath) {
        parts.push(`File: ${step.filePath}`);
      }
      if (step.status) {
        parts.push(
          `Status: ${step.status}${step.exitCode !== undefined && step.exitCode !== null ? ` (exit: ${step.exitCode})` : ""}`,
        );
      }
      if (step.toolDurationMs) {
        parts.push(`Duration: ${step.toolDurationMs}ms`);
      }
      if (step.errorMessage) {
        parts.push(`Error: ${step.errorMessage}`);
      }
      if (step.toolArgs) {
        const argsStr = typeof step.toolArgs === "string" ? step.toolArgs : JSON.stringify(step.toolArgs, null, 2);
        parts.push(`\n--- Tool Arguments ---\n${argsStr}`);
      }
      if (step.toolResult) {
        const resStr = typeof step.toolResult === "string" ? step.toolResult : JSON.stringify(step.toolResult, null, 2);
        parts.push(`\n--- Tool Result ---\n${resStr}`);
      }
    } else if (step.status) {
      parts.push(`Status: ${step.status}`);
    }
    if ((step.category === "agent" || step.category === undefined) && step.thinking) {
      parts.push(`\n--- Thinking ---\n${step.thinking}`);
    }
    if (step.category !== "execution" && step.content) {
      parts.push(`\n--- Content ---\n${step.content}`);
    }

    const combined = parts.join("\n").trim();
    if (combined) {
      return combined.slice(0, 8000);
    }
    return "";
  }

  const pointsDataJson = JSON.stringify(
    points.map((p, idx) => ({
      idx,
      cx: Number(getX(idx).toFixed(1)),
      cy: Number(getY(p.cumulativeContextSize).toFixed(1)),
      stepIndex: p.stepIndex,
      type: p.type,
      source: p.source,
      tokens: p.tokens,
      context: p.cumulativeContextSize,
      outputContext: p.cumulativeOutputTokens,
      isCkpt: p.isCheckpoint,
      isConv: p.isConversational,
      preview: p.contentPreview,
      fullContent: formatStepFullContent(steps[idx]),
      createdAt: p.createdAt ? new Date(p.createdAt).toLocaleString() : "N/A",
    })),
  );
  const pointsDataB64 = Buffer.from(pointsDataJson, "utf-8").toString("base64");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Context Window Timeline - ${sessionId}</title>
  <style>
    :root {
      --bg-color: #0d1117;
      --card-bg: #161b22;
      --border-color: #30363d;
      --text-main: #c9d1d9;
      --text-muted: #8b949e;
      --accent-purple: #8b5cf6;
      --accent-cyan: #10b981;
      --accent-red: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: var(--bg-color);
      color: var(--text-main);
      padding: 24px;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
      background: var(--card-bg);
      padding: 16px 24px;
      border-radius: 8px;
      border: 1px solid var(--border-color);
    }
    .header h1 { font-size: 20px; font-weight: 600; color: #f0f6fc; }
    .stats-row { display: flex; gap: 16px; font-size: 13px; color: var(--text-muted); }
    .stat-badge {
      background: #21262d;
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid var(--border-color);
    }
    .stat-badge strong { color: #f0f6fc; font-weight: 600; }
    .controls-bar {
      display: flex;
      gap: 20px;
      margin-bottom: 16px;
      font-size: 13px;
      align-items: center;
    }
    .control-item { display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
    .dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
    .dot-conv { background-color: var(--accent-cyan); }
    .dot-ckpt { background-color: var(--accent-red); }
    .dot-line { background-color: #6366f1; }
    .dot-output { background-color: #ef4444; }
    
    /* Custom Scrollbar */
    ::-webkit-scrollbar {
      height: 8px;
      width: 8px;
    }
    ::-webkit-scrollbar-track {
      background: #161b22;
      border-radius: 4px;
    }
    ::-webkit-scrollbar-thumb {
      background: #30363d;
      border-radius: 4px;
      border: 2px solid #161b22;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: #484f58;
    }

    .chart-viewport {
      width: 100%;
      overflow-x: auto;
      background: var(--card-bg);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      position: relative;
      padding: 0;
      margin: 0;
    }
    .sticky-y-axis {
      position: sticky;
      left: 0;
      top: 0;
      z-index: 15;
      width: ${paddingLeft}px;
      height: ${chartHeight}px;
      float: left;
      margin-right: -${paddingLeft}px;
      pointer-events: auto;
      background: linear-gradient(90deg, rgba(22, 27, 34, 0.95) 0%, rgba(22, 27, 34, 0.85) 75%, rgba(22, 27, 34, 0) 100%);
    }
    .control-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid var(--border-color);
      padding: 5px 12px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
      font-weight: 500;
      margin-left: 12px;
      transition: background 0.15s ease;
    }
    .control-btn:hover {
      background: #30363d;
      color: #ffffff;
      border-color: #8b949e;
    }
    .chart-viewport svg {
      display: block;
    }
    .hit-target { cursor: pointer; }
    .hit-target:hover { stroke: #ffffff; stroke-width: 2px; }

    #tooltip {
      position: fixed;
      display: none;
      pointer-events: none;
      background: #1f242c;
      border: 1px solid #484f58;
      border-radius: 6px;
      padding: 12px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.6);
      z-index: 9999;
      width: 290px;
      font-size: 12px;
    }
    #tooltip .title { font-weight: 600; font-size: 13px; color: #f0f6fc; margin-bottom: 6px; }
    #tooltip .row { display: flex; justify-content: space-between; margin-bottom: 4px; color: var(--text-muted); }
    #tooltip .row span { color: #f0f6fc; font-weight: 500; }
    #tooltip .hint { margin-top: 6px; font-size: 10px; color: #8b949e; border-top: 1px solid var(--border-color); padding-top: 4px; }

    #pinned-card {
      position: fixed;
      display: none;
      top: 80px;
      right: 24px;
      width: 480px;
      max-height: calc(100vh - 120px);
      background: #161b22;
      border: 1px solid #484f58;
      border-radius: 8px;
      box-shadow: 0 12px 32px rgba(0,0,0,0.8);
      z-index: 10000;
      flex-direction: column;
      overflow: hidden;
    }
    #pinned-card.active { display: flex; }
    .pinned-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 12px 16px;
      background: #21262d;
      border-bottom: 1px solid var(--border-color);
    }
    .pinned-header h3 { font-size: 14px; font-weight: 600; color: #f0f6fc; }
    .pinned-close {
      background: transparent;
      border: none;
      color: var(--text-muted);
      font-size: 20px;
      cursor: pointer;
      line-height: 1;
    }
    .pinned-close:hover { color: #ffffff; }
    .pinned-body {
      padding: 16px;
      overflow-y: auto;
      font-size: 12px;
    }
    .pinned-body .row { display: flex; justify-content: space-between; margin-bottom: 6px; color: var(--text-muted); }
    .pinned-body .row span { color: #f0f6fc; font-weight: 600; }
    .pinned-content {
      margin-top: 12px;
      padding: 12px;
      background: #0d1117;
      border: 1px solid var(--border-color);
      border-radius: 6px;
      color: #c9d1d9;
      font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace;
      font-size: 11px;
      white-space: pre-wrap;
      max-height: 320px;
      overflow-y: auto;
      line-height: 1.5;
    }
    .pinned-badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 12px;
      font-size: 10px;
      font-weight: 600;
      background: #8b5cf6;
      color: #ffffff;
      margin-left: 8px;
    }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>Context Window Timeline</h1>
      <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px;">Session: <code>${sessionTitle || sessionId}</code></div>
    </div>
    <div class="stats-row">
      <div class="stat-badge">Total Steps: <strong>${points.length}</strong></div>
      <div class="stat-badge">Peak Context: <strong>${peakContextSize.toLocaleString()} tokens</strong></div>
      <div class="stat-badge">Total Output: <strong>${runningOutputTokens.toLocaleString()} tokens</strong></div>
      <div class="stat-badge">Checkpoints: <strong>${checkpointCount}</strong></div>
      <div class="stat-badge">Conversational Turns: <strong>${conversationalCount}</strong></div>
    </div>
  </div>

  <div class="controls-bar">
    <label class="control-item"><input type="checkbox" id="toggle-line" checked /> <span class="dot dot-line"></span> Context Window Area</label>
    <label class="control-item"><input type="checkbox" id="toggle-output" checked /> <span class="dot dot-output"></span> Cumulative Output Area</label>
    <label class="control-item"><input type="checkbox" id="toggle-conv" checked /> <span class="dot dot-conv"></span> Conversational Steps (User)</label>
    <label class="control-item"><input type="checkbox" id="toggle-ckpt" checked /> <span class="dot dot-ckpt"></span> Checkpoint Markers</label>
    <div style="display: flex; gap: 8px; align-items: center; margin-left: auto;">
      <span class="stat-badge" id="zoom-badge" style="font-size: 11px;">Zoom: 100% X | 100% Y</span>
      <button id="btn-zoom-in" class="control-btn" title="Zoom In Both Axes">+</button>
      <button id="btn-zoom-out" class="control-btn" title="Zoom Out Both Axes">-</button>
      <button id="btn-reset-view" class="control-btn" title="Reset View Zoom">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
          <path d="M3 3v5h5"/>
        </svg>
        Reset View
      </button>
    </div>
  </div>

  <div class="chart-viewport" id="viewport">
    <div class="sticky-y-axis">
      <svg width="${paddingLeft}" height="${chartHeight}">
        ${stickyYGridLabelsHtml}
      </svg>
    </div>
    <svg width="${totalWidth}" height="${chartHeight}" id="svg-chart">
      <defs>
        <linearGradient id="area-gradient" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#6366f1" stop-opacity="0.45"/>
          <stop offset="100%" stop-color="#6366f1" stop-opacity="0.03"/>
        </linearGradient>
        <linearGradient id="output-area-gradient" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#ef4444" stop-opacity="0.40"/>
          <stop offset="100%" stop-color="#ef4444" stop-opacity="0.03"/>
        </linearGradient>
      </defs>
      <g id="layer-ygrid">${yGridHtml}</g>
      <polygon id="output-area" fill="url(#output-area-gradient)" points="${outputAreaPolygonCoords}" />
      <polyline id="output-line" fill="none" stroke="#ef4444" stroke-width="2" stroke-dasharray="3 3" points="${outputPolylineCoords}" />
      <polygon id="context-area" fill="url(#area-gradient)" points="${areaPolygonCoords}" />
      <polyline id="context-line" fill="none" stroke="#6366f1" stroke-width="2.5" points="${polylineCoords}" />
      <g id="layer-checkpoints">${checkpointsHtml}</g>
      <g id="layer-xaxis">${xAxisLabelsHtml}</g>
      <g id="layer-points">
        ${dataPointsHtml}
        <circle id="pinned-pulse" cx="-100" cy="-100" r="10" fill="none" stroke="#10b981" stroke-width="2.5" style="display:none; pointer-events:none;">
          <animate attributeName="r" values="8;16;8" dur="1.8s" repeatCount="indefinite"/>
          <animate attributeName="stroke-opacity" values="1;0.2;1" dur="1.8s" repeatCount="indefinite"/>
        </circle>
      </g>
      <g id="layer-targets">${interactiveNodesHtml}</g>
    </svg>
  </div>
  <div id="tooltip"></div>

  <div id="pinned-card">
    <div class="pinned-header">
      <div style="display:flex; align-items:center;">
        <h3 id="pinned-title">Step Detail</h3>
        <span class="pinned-badge">PINNED</span>
      </div>
      <button class="pinned-close" id="btn-close-pinned">&times;</button>
    </div>
    <div class="pinned-body">
      <div class="row">Context Window: <span id="pinned-context">-</span></div>
      <div class="row">Cumulative Output: <span id="pinned-output">-</span></div>
      <div class="row">Step Tokens: <span id="pinned-tokens">-</span></div>
      <div class="row">Source: <span id="pinned-source">-</span></div>
      <div class="row">Created At: <span id="pinned-created">-</span></div>
      <div id="pinned-content" class="pinned-content"></div>
    </div>
  </div>

  <script>
    const pointsDataB64 = "${pointsDataB64}";
    const pointsData = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(pointsDataB64), c => c.charCodeAt(0))));
    const tooltip = document.getElementById('tooltip');
    const viewport = document.getElementById('viewport');
    const pinnedCard = document.getElementById('pinned-card');

    let scaleX = 1.0;
    let scaleY = 1.0;
    let currentPositions = [];

    const baseStepSpacing = ${stepSpacing};
    const paddingLeft = ${paddingLeft};
    const paddingRight = ${paddingRight};
    const paddingTop = ${paddingTop};
    const paddingBottom = ${paddingBottom};
    const baseChartHeight = ${chartHeight};
    const maxVal = ${maxVal};
    const minorStep = ${minorStep};

    function renderChart() {
      const currentStepSpacing = baseStepSpacing * scaleX;
      const totalWidth = Math.max(1200, paddingLeft + paddingRight + pointsData.length * currentStepSpacing);
      const innerWidth = totalWidth - paddingLeft - paddingRight;

      const chartHeight = Math.max(350, Math.round(baseChartHeight * scaleY));
      const innerHeight = chartHeight - paddingTop - paddingBottom;

      function getX(idx) {
        if (pointsData.length <= 1) return paddingLeft + innerWidth / 2;
        return paddingLeft + (idx / (pointsData.length - 1)) * innerWidth;
      }

      function getY(val) {
        return paddingTop + innerHeight - (val / maxVal) * innerHeight;
      }

      const svgChart = document.getElementById('svg-chart');
      svgChart.setAttribute('width', totalWidth);
      svgChart.setAttribute('height', chartHeight);

      const stickyAxis = document.querySelector('.sticky-y-axis');
      const stickySvg = stickyAxis.querySelector('svg');
      stickyAxis.style.height = chartHeight + 'px';
      stickySvg.setAttribute('height', chartHeight);

      let yGridHtml = '';
      let stickyYGridLabelsHtml = '';

      for (let val = 0; val <= maxVal; val += minorStep) {
        const yPos = getY(val);
        const is100k = val > 0 && val % 100000 === 0;
        const is10k = val % 10000 === 0;

        let strokeColor = 'rgba(42, 48, 60, 0.25)';
        let strokeWidth = '0.5';
        let dashArray = '1 3';

        if (is100k) {
          strokeColor = 'rgba(167, 139, 250, 0.5)';
          strokeWidth = '1.5';
          dashArray = '4 4';
        } else if (is10k) {
          strokeColor = 'rgba(99, 102, 241, 0.35)';
          strokeWidth = '1';
          dashArray = '2 4';
        }

        yGridHtml += '<line x1="' + paddingLeft + '" y1="' + yPos + '" x2="' + (totalWidth - paddingRight) + '" y2="' + yPos + '" stroke="' + strokeColor + '" stroke-width="' + strokeWidth + '" stroke-dasharray="' + dashArray + '"/>';

        if (is100k || is10k || val === 0) {
          const labelText = val === 0 ? '0 tok' : (val / 1000) + 'k tok';
          const textColor = is100k ? '#c4b5fd' : (is10k ? '#8b949e' : '#6e7681');
          const fontWeight = is100k ? 'bold' : 'normal';

          stickyYGridLabelsHtml += '<text x="' + (paddingLeft - 12) + '" y="' + (yPos + 4) + '" fill="' + textColor + '" font-size="10" font-weight="' + fontWeight + '" text-anchor="end" font-family="sans-serif">' + labelText + '</text>';
        }
      }

      stickySvg.innerHTML = stickyYGridLabelsHtml;

      currentPositions = pointsData.map((p, idx) => ({
        cx: getX(idx),
        cy: getY(p.context)
      }));

      const polylineCoords = currentPositions.map(p => p.cx.toFixed(1) + ',' + p.cy.toFixed(1)).join(' ');
      const outputPolylineCoords = currentPositions.map((p, idx) => p.cx.toFixed(1) + ',' + getY(pointsData[idx].outputContext).toFixed(1)).join(' ');
      const firstX = currentPositions[0].cx.toFixed(1);
      const lastX = currentPositions[currentPositions.length - 1].cx.toFixed(1);
      const baselineY = (chartHeight - paddingBottom).toFixed(1);
      const areaPolygonCoords = firstX + ',' + baselineY + ' ' + polylineCoords + ' ' + lastX + ',' + baselineY;
      const outputAreaPolygonCoords = firstX + ',' + baselineY + ' ' + outputPolylineCoords + ' ' + lastX + ',' + baselineY;

      document.getElementById('context-area').setAttribute('points', areaPolygonCoords);
      document.getElementById('context-line').setAttribute('points', polylineCoords);
      document.getElementById('output-area').setAttribute('points', outputAreaPolygonCoords);
      document.getElementById('output-line').setAttribute('points', outputPolylineCoords);

      let checkpointsHtml = '';
      let checkpointNum = 0;
      let xAxisLabelsHtml = '';
      let dataPointsHtml = '';
      let interactiveNodesHtml = '';

      pointsData.forEach((p, idx) => {
        const cx = currentPositions[idx].cx;
        const cy = currentPositions[idx].cy;

        if (p.isCkpt) {
          checkpointNum++;
          checkpointsHtml += '<g class="checkpoint-group" data-step="' + p.stepIndex + '">' +
            '<line x1="' + cx + '" y1="' + paddingTop + '" x2="' + cx + '" y2="' + (chartHeight - paddingBottom) + '" stroke="#ef4444" stroke-width="2" stroke-dasharray="4 4"/>' +
            '<rect x="' + (cx - 45) + '" y="' + (paddingTop - 25) + '" width="90" height="20" rx="4" fill="#ef4444" opacity="0.9"/>' +
            '<text x="' + cx + '" y="' + (paddingTop - 11) + '" fill="#ffffff" font-size="11" font-weight="bold" text-anchor="middle" font-family="sans-serif">CHECKPOINT ' + checkpointNum + '</text>' +
            '</g>';
        }

        let fillColor = '#6366f1';
        let radius = 3;
        let pointClass = 'point-normal';
        let hitClass = 'hit-target';

        if (p.isConv) {
          fillColor = '#10b981';
          radius = 5;
          pointClass = 'point-conversational';
          hitClass += ' hit-target-conversational';
        } else if (p.isCkpt) {
          fillColor = '#ef4444';
          radius = 6;
          pointClass = 'point-checkpoint';
        }

        dataPointsHtml += '<circle class="' + pointClass + '" cx="' + cx + '" cy="' + cy + '" r="' + radius + '" fill="' + fillColor + '" stroke="#161b22" stroke-width="1.5"/>';

        interactiveNodesHtml += '<circle class="' + hitClass + '" cx="' + cx + '" cy="' + cy + '" r="12" fill="transparent" data-idx="' + idx + '"/>';

        if (idx % 5 === 0 || p.isConv || p.isCkpt || idx === pointsData.length - 1) {
          let labelColor = '#8b949e';
          let guideColor = 'rgba(42, 48, 60, 0.7)';

          if (p.isCkpt) {
            labelColor = '#ef4444';
          } else if (p.isConv) {
            labelColor = '#10b981';
            guideColor = 'rgba(16, 185, 129, 0.4)';
          }

          if (!p.isCkpt) {
            xAxisLabelsHtml += '<line x1="' + cx + '" y1="' + (cy + 4) + '" x2="' + cx + '" y2="' + (chartHeight - 24) + '" stroke="' + guideColor + '" stroke-dasharray="2 3" stroke-width="1"/>';
          }

          xAxisLabelsHtml += '<text x="' + cx + '" y="' + (chartHeight - 12) + '" fill="' + labelColor + '" font-size="10" text-anchor="middle" font-family="sans-serif">#' + p.stepIndex + '</text>';
        }
      });

      document.getElementById('layer-ygrid').innerHTML = yGridHtml;
      document.getElementById('layer-checkpoints').innerHTML = checkpointsHtml;
      document.getElementById('layer-xaxis').innerHTML = xAxisLabelsHtml;
      document.getElementById('layer-points').innerHTML = dataPointsHtml + '<circle id="pinned-pulse" cx="-100" cy="-100" r="10" fill="none" stroke="#10b981" stroke-width="2.5" style="display:none; pointer-events:none;"><animate attributeName="r" values="8;16;8" dur="1.8s" repeatCount="indefinite"/><animate attributeName="stroke-opacity" values="1;0.2;1" dur="1.8s" repeatCount="indefinite"/></circle>';
      document.getElementById('layer-targets').innerHTML = interactiveNodesHtml;

      const badge = document.getElementById('zoom-badge');
      if (badge) {
        badge.textContent = 'Zoom: ' + Math.round(scaleX * 100) + '% X | ' + Math.round(scaleY * 100) + '% Y';
      }

      attachHitTargetListeners();
    }

    function updatePinnedCard(idx) {
      const p = pointsData[idx];
      const pos = currentPositions[idx];
      if (!p || !pos) return;

      let tagStr = p.type;
      if (p.isCkpt) tagStr += ' (CHECKPOINT)';
      if (p.isConv) tagStr += ' (USER)';

      document.getElementById('pinned-title').textContent = 'Step #' + p.stepIndex + ' - ' + tagStr;
      document.getElementById('pinned-context').textContent = p.context.toLocaleString() + ' tokens';
      document.getElementById('pinned-output').textContent = (p.outputContext || 0).toLocaleString() + ' tokens';
      document.getElementById('pinned-tokens').textContent = p.tokens.toLocaleString() + ' tokens';
      document.getElementById('pinned-source').textContent = p.source || 'N/A';
      document.getElementById('pinned-created').textContent = p.createdAt;

      const contentEl = document.getElementById('pinned-content');
      contentEl.textContent = p.fullContent || '(No text content)';

      const pulse = document.getElementById('pinned-pulse');
      if (pulse) {
        pulse.setAttribute('cx', pos.cx);
        pulse.setAttribute('cy', pos.cy);
        pulse.style.display = 'block';
      }

      pinnedCard.classList.add('active');
    }

    function closePinnedCard() {
      pinnedCard.classList.remove('active');
      const pulse = document.getElementById('pinned-pulse');
      if (pulse) pulse.style.display = 'none';
    }

    function attachHitTargetListeners() {
      document.querySelectorAll('.hit-target').forEach(node => {
        const idx = Number(node.getAttribute('data-idx'));
        const p = pointsData[idx];

        node.addEventListener('mouseenter', (e) => {
          if (!p) return;
          let tagStr = p.type;
          if (p.isCkpt) tagStr += ' (CHECKPOINT)';
          if (p.isConv) tagStr += ' (USER)';

          tooltip.innerHTML =
            '<div class="title">Step #' + p.stepIndex + ' - ' + tagStr + '</div>' +
            '<div class="row">Context Window: <span>' + p.context.toLocaleString() + ' tokens</span></div>' +
            '<div class="row">Cumulative Output: <span>' + (p.outputContext || 0).toLocaleString() + ' tokens</span></div>' +
            '<div class="row">Step Tokens: <span>' + p.tokens.toLocaleString() + ' tokens</span></div>' +
            '<div class="row">Source: <span>' + (p.source || 'N/A') + '</span></div>' +
            '<div class="hint">(Click point to pin & expand full content)</div>';

          tooltip.style.display = 'block';
        });

        node.addEventListener('mousemove', (e) => {
          const tooltipWidth = 290;
          const tooltipHeight = tooltip.offsetHeight || 160;

          let left = e.clientX + 15;
          if (left + tooltipWidth > window.innerWidth - 10) {
            left = e.clientX - tooltipWidth - 15;
          }

          let top = e.clientY + 15;
          if (top + tooltipHeight > window.innerHeight - 10) {
            top = e.clientY - tooltipHeight - 15;
          }

          tooltip.style.left = Math.max(10, left) + 'px';
          tooltip.style.top = Math.max(10, top) + 'px';
        });

        node.addEventListener('mouseleave', () => {
          tooltip.style.display = 'none';
        });

        node.addEventListener('click', (e) => {
          e.stopPropagation();
          updatePinnedCard(idx);
        });
      });
    }

    document.getElementById('btn-close-pinned').addEventListener('click', closePinnedCard);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closePinnedCard();
    });

    // Window wheel navigation and zoom listener
    window.addEventListener('wheel', (e) => {
      const target = e.target;
      if (!target) return;
      const insideViewport = target.closest('#viewport') || target.closest('.sticky-y-axis') || target.closest('#svg-chart');
      if (!insideViewport) return;

      // If CTRL or META key is held down -> Perform Chart Zoom
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault(); // Prevent native browser page zoom inside chart

        const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
        if (!delta) return;

        const zoomFactor = delta < 0 ? 1.15 : 0.85;

        const isYAxisZone = target.closest('.sticky-y-axis');
        const viewportRect = viewport.getBoundingClientRect();
        const isXAxisZone = target.closest('#layer-xaxis') || (e.clientY > viewportRect.bottom - 45);

        if (isYAxisZone) {
          scaleY = Math.max(0.2, Math.min(8.0, scaleY * zoomFactor));
        } else if (isXAxisZone) {
          scaleX = Math.max(0.2, Math.min(8.0, scaleX * zoomFactor));
        } else {
          scaleX = Math.max(0.2, Math.min(8.0, scaleX * zoomFactor));
          scaleY = Math.max(0.2, Math.min(8.0, scaleY * zoomFactor));
        }

        renderChart();
        return;
      }

      // Default Scroll or Shift+Scroll -> Horizontal scrolling across steps
      const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY;
      if (delta !== 0) {
        e.preventDefault();
        viewport.scrollLeft += delta;
      }
    }, { passive: false });

    // Click Zoom buttons
    document.getElementById('btn-zoom-in').addEventListener('click', () => {
      scaleX = Math.min(8.0, scaleX * 1.25);
      scaleY = Math.min(8.0, scaleY * 1.25);
      renderChart();
    });

    document.getElementById('btn-zoom-out').addEventListener('click', () => {
      scaleX = Math.max(0.2, scaleX / 1.25);
      scaleY = Math.max(0.2, scaleY / 1.25);
      renderChart();
    });

    // Reset View button
    document.getElementById('btn-reset-view').addEventListener('click', () => {
      scaleX = 1.0;
      scaleY = 1.0;
      renderChart();
    });

    document.getElementById('toggle-line').addEventListener('change', (e) => {
      const display = e.target.checked ? 'block' : 'none';
      document.getElementById('context-area').style.display = display;
      document.getElementById('context-line').style.display = display;
    });
    document.getElementById('toggle-output').addEventListener('change', (e) => {
      const display = e.target.checked ? 'block' : 'none';
      document.getElementById('output-area').style.display = display;
      document.getElementById('output-line').style.display = display;
    });
    document.getElementById('toggle-conv').addEventListener('change', (e) => {
      const display = e.target.checked ? 'block' : 'none';
      document.querySelectorAll('.point-conversational, .hit-target-conversational').forEach(el => el.style.display = display);
    });
    document.getElementById('toggle-ckpt').addEventListener('change', (e) => {
      document.getElementById('layer-checkpoints').style.display = e.target.checked ? 'block' : 'none';
    });

    // Initial render
    renderChart();
  </script>
</body>
</html>`;
}
