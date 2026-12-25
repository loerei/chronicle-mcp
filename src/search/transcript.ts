import { checkMessageDeliveryForSession } from "../adapters/index.js";
import {
  type HistoryAdapter,
  type SessionData,
  type StepData,
  ToolDomainError,
  type ToolErrorCode,
  type ToolFilterOptions,
  type TranscriptDetailLevel,
  type TranscriptDialogueLevel,
  type TranscriptExecutionLevel,
  type TranscriptGranularDetail,
  type TranscriptQueryOptions,
  type TurnData,
} from "../adapters/types.js";
import { getStore, type HistoryStore } from "../db.js";
import { logger } from "../logger.js";
import { writeConfinedOutput } from "../output.js";
import { projectFields, truncateField, wrapMarkdownFence } from "../presentation.js";
import type { StepPayloadColumn } from "../storage/types.js";
import { tryFormatPayload } from "./hybrid.js";

export type {
  ToolFilterOptions,
  TranscriptDetailLevel,
  TranscriptDialogueLevel,
  TranscriptExecutionLevel,
  TranscriptGranularDetail,
  TranscriptQueryOptions,
};

export const DEFAULT_COMPACT_FIELD_CHARS = 200;
export const DEFAULT_UNSLICED_MAX_TURNS = 100;

export interface TranscriptEngineDeps {
  store?: HistoryStore;
  adapters?: HistoryAdapter[];
}

export type QueryTranscriptResult =
  | {
      text: string;
      raw?: unknown;
      truncated: boolean;
      charCount: number;
      isError?: false;
      errorCode?: undefined;
    }
  | {
      text: string;
      raw?: unknown;
      truncated: false;
      charCount: 0;
      isError: true;
      errorCode: ToolErrorCode;
    };

export interface ResolvedDetailLevels {
  dialogue: TranscriptDialogueLevel;
  executions: TranscriptExecutionLevel;
  thinking: boolean;
  system: boolean;
}

interface AnnotatedTurn extends TurnData {
  localTurnIndex: number;
  unifiedTurnIndex: number;
  sessionId: string;
  role?: string;
  sessionTitle?: string;
}

interface MatchSnippet {
  source: "user" | "assistant" | "thinking" | "system" | "toolArgs" | "toolResult" | "errorMessage" | "meta";
  stepIndex?: number;
  lineNumber: number;
  snippet: string;
}

function errorResult(errorCode: ToolErrorCode, text: string): QueryTranscriptResult {
  return {
    text,
    truncated: false,
    charCount: 0,
    isError: true,
    errorCode,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const VALID_DIALOGUE_LEVELS = new Set<string>(["off", "user", "assistant", "both"]);
const VALID_EXECUTION_LEVELS = new Set<string>(["off", "summary", "args", "result", "error", "both"]);

export function normalizeDetailLevel(options: TranscriptQueryOptions): ResolvedDetailLevels {
  const base = options.detailLevel;

  if (base === undefined || base === "compact") {
    return {
      dialogue: "both",
      executions: "summary",
      thinking: false,
      system: false,
    };
  }

  if (base === "full") {
    return {
      dialogue: "both",
      executions: "both",
      thinking: true,
      system: true,
    };
  }

  if (typeof base === "string") {
    throw new ToolDomainError(
      "INVALID_ARGUMENT",
      `Invalid detailLevel preset "${base}". Use "compact", "full", or an explicit { dialogue, executions, thinking, system } object.`,
    );
  }

  if (!isPlainRecord(base)) {
    throw new ToolDomainError(
      "INVALID_ARGUMENT",
      'detailLevel must be "compact", "full", or a granular { dialogue, executions, thinking, system } object.',
    );
  }

  const dialogue = base.dialogue ?? "both";
  const executions = base.executions ?? "summary";
  const thinking = base.thinking ?? false;
  const system = base.system ?? false;

  if (typeof dialogue !== "string" || !VALID_DIALOGUE_LEVELS.has(dialogue)) {
    throw new ToolDomainError("INVALID_ARGUMENT", `Invalid detailLevel.dialogue "${String(dialogue)}".`);
  }
  if (typeof executions !== "string" || !VALID_EXECUTION_LEVELS.has(executions)) {
    throw new ToolDomainError("INVALID_ARGUMENT", `Invalid detailLevel.executions "${String(executions)}".`);
  }
  if (typeof thinking !== "boolean") {
    throw new ToolDomainError("INVALID_ARGUMENT", "detailLevel.thinking must be a boolean.");
  }
  if (typeof system !== "boolean") {
    throw new ToolDomainError("INVALID_ARGUMENT", "detailLevel.system must be a boolean.");
  }

  const resolvedDialogue = dialogue as TranscriptDialogueLevel;
  const resolvedExecutions = executions as TranscriptExecutionLevel;

  if (resolvedDialogue === "off" && resolvedExecutions === "off" && !thinking && !system) {
    throw new ToolDomainError("INVALID_ARGUMENT", "At least one transcript component must be enabled.");
  }

  return { dialogue: resolvedDialogue, executions: resolvedExecutions, thinking, system };
}

function validateIngressBounds(options: TranscriptQueryOptions): QueryTranscriptResult | null {
  if (options.startTurn !== undefined && (!Number.isSafeInteger(options.startTurn) || options.startTurn === 0)) {
    return errorResult(
      "INVALID_ARGUMENT",
      `startTurn must be a non-zero safe integer, got ${String(options.startTurn)}.`,
    );
  }
  if (options.endTurn !== undefined && (!Number.isSafeInteger(options.endTurn) || options.endTurn === 0)) {
    return errorResult("INVALID_ARGUMENT", `endTurn must be a non-zero safe integer, got ${String(options.endTurn)}.`);
  }
  if (options.turnIndex !== undefined && !Number.isSafeInteger(options.turnIndex)) {
    return errorResult("INVALID_ARGUMENT", `turnIndex must be a safe integer, got ${String(options.turnIndex)}.`);
  }
  if (options.lastTurns !== undefined && !Number.isSafeInteger(options.lastTurns)) {
    return errorResult("INVALID_ARGUMENT", `lastTurns must be a safe integer, got ${String(options.lastTurns)}.`);
  }
  if (options.stepIndex !== undefined && (!Number.isSafeInteger(options.stepIndex) || options.stepIndex < 0)) {
    return errorResult(
      "INVALID_ARGUMENT",
      `stepIndex must be a non-negative safe integer, got ${String(options.stepIndex)}.`,
    );
  }
  if (options.startStep !== undefined && (!Number.isSafeInteger(options.startStep) || options.startStep < 0)) {
    return errorResult(
      "INVALID_ARGUMENT",
      `startStep must be a non-negative safe integer, got ${String(options.startStep)}.`,
    );
  }
  if (options.endStep !== undefined && (!Number.isSafeInteger(options.endStep) || options.endStep < 0)) {
    return errorResult(
      "INVALID_ARGUMENT",
      `endStep must be a non-negative safe integer, got ${String(options.endStep)}.`,
    );
  }
  if (options.startStep !== undefined && options.endStep !== undefined && options.startStep > options.endStep) {
    return errorResult(
      "INVALID_ARGUMENT",
      `startStep (${options.startStep}) must be less than or equal to endStep (${options.endStep}).`,
    );
  }
  if (
    options.maxFieldChars !== undefined &&
    options.maxFieldChars !== null &&
    (!Number.isSafeInteger(options.maxFieldChars) || options.maxFieldChars < 0)
  ) {
    return errorResult(
      "INVALID_ARGUMENT",
      `maxFieldChars must be a non-negative safe integer or null, got ${String(options.maxFieldChars)}.`,
    );
  }
  if (
    options.maxTotalChars !== undefined &&
    options.maxTotalChars !== null &&
    (!Number.isSafeInteger(options.maxTotalChars) || options.maxTotalChars < 0)
  ) {
    return errorResult(
      "INVALID_ARGUMENT",
      `maxTotalChars must be a non-negative safe integer or null, got ${String(options.maxTotalChars)}.`,
    );
  }
  return null;
}

function sliceTurnRange(
  allTurns: AnnotatedTurn[],
  startTurn: number | undefined,
  endTurn: number | undefined,
  includeSubtree: boolean,
): AnnotatedTurn[] {
  const T = allTurns.length;
  if (T === 0) return [];

  if (includeSubtree) {
    const rawStart = startTurn === undefined ? 0 : startTurn < 0 ? T + startTurn : startTurn - 1;
    const rawEnd = endTurn === undefined ? T - 1 : endTurn < 0 ? T + endTurn : endTurn - 1;
    if (rawEnd < 0 || rawStart >= T || rawStart > rawEnd) {
      return [];
    }
    const clampedStart = Math.max(0, rawStart);
    const clampedEnd = Math.min(T - 1, rawEnd);
    return allTurns.slice(clampedStart, clampedEnd + 1);
  }

  // Single-session mode: negative bounds resolve in 0-based positional space before clamping,
  // then map to canonical localTurnIndex before filtering.
  if (endTurn !== undefined && endTurn < 0 && T + endTurn < 0) {
    return [];
  }
  if (startTurn !== undefined && endTurn !== undefined && startTurn < 0 && endTurn < 0 && T + startTurn > T + endTurn) {
    return [];
  }

  let effectiveStart: number;
  if (startTurn === undefined) {
    effectiveStart = allTurns[0].localTurnIndex;
  } else if (startTurn < 0) {
    const clampedIdx = Math.max(0, Math.min(T - 1, T + startTurn));
    effectiveStart = allTurns[clampedIdx].localTurnIndex;
  } else {
    effectiveStart = startTurn;
  }

  let effectiveEnd: number;
  if (endTurn === undefined) {
    effectiveEnd = allTurns[T - 1].localTurnIndex;
  } else if (endTurn < 0) {
    const clampedIdx = Math.max(0, Math.min(T - 1, T + endTurn));
    effectiveEnd = allTurns[clampedIdx].localTurnIndex;
  } else {
    effectiveEnd = endTurn;
  }

  if (effectiveStart > effectiveEnd) {
    return [];
  }

  return allTurns.filter((t) => t.localTurnIndex >= effectiveStart && t.localTurnIndex <= effectiveEnd);
}

function deriveEffectiveMaxFieldChars(options: TranscriptQueryOptions): number {
  if (options.maxFieldChars === 0 || options.maxFieldChars === null) {
    return 0;
  }
  if (typeof options.maxFieldChars === "number") {
    return options.maxFieldChars;
  }
  if (options.detailLevel === undefined || options.detailLevel === "compact") {
    return DEFAULT_COMPACT_FIELD_CHARS;
  }
  return 0;
}

function formatDialogueLine(label: "User" | "Assistant", text: string, maxFieldChars: number): string {
  const formatted = truncateField(text, maxFieldChars);
  if (maxFieldChars > 0 && !formatted.includes("\n") && formatted.length <= maxFieldChars) {
    return `**${label}**: ${formatted}`;
  }
  return `**${label}**:\n${formatted}`;
}

function formatStepMetadataSuffix(step: StepData): string {
  const meta: string[] = [`step ${step.stepIndex}`];
  if ((step.category === "execution" || step.category === undefined) && step.kind) {
    meta.push(`kind: ${step.kind}`);
  }
  if (
    (step.category === "execution" || step.category === undefined) &&
    step.exitCode !== undefined &&
    step.exitCode !== null
  ) {
    meta.push(`exit: ${step.exitCode}`);
  }
  if ((step.category === "execution" || step.category === undefined) && step.subagentSessionId) {
    meta.push(`subagent: ${step.subagentSessionId}`);
  }
  if (step.tokenSource) {
    meta.push(`tokens: ${step.tokenSource}`);
  }
  return meta.length > 0 ? ` [${meta.join(", ")}]` : "";
}

function formatTurnHeader(turn: AnnotatedTurn, targetSessionId: string, includeSubtree: boolean): string {
  const displayTurnIndex = includeSubtree ? turn.unifiedTurnIndex : turn.localTurnIndex;
  const undoneBadge = turn.isUndone ? " [UNDONE]" : "";
  const ctxParts: string[] = [];
  if (includeSubtree || turn.sessionId !== targetSessionId) {
    if (turn.role) ctxParts.push(`Role: ${turn.role}`);
    ctxParts.push(`Session: ${turn.sessionId}`);
    ctxParts.push(`Local Turn: ${turn.localTurnIndex}`);
  }
  const telemetry: string[] = [];
  if (turn.durationMs !== undefined) telemetry.push(`${turn.durationMs}ms`);
  if (turn.toolCount !== undefined) telemetry.push(`${turn.toolCount} tools`);
  if (turn.errorCount !== undefined && turn.errorCount > 0) telemetry.push(`${turn.errorCount} errors`);
  if (turn.inputTokens !== undefined || turn.outputTokens !== undefined || turn.thinkingTokens !== undefined) {
    telemetry.push(`in:${turn.inputTokens ?? 0}/out:${turn.outputTokens ?? 0}/think:${turn.thinkingTokens ?? 0}`);
  }
  const ctxStr = ctxParts.length > 0 ? ` (${ctxParts.join(", ")})` : "";
  const telStr = telemetry.length > 0 ? ` {${telemetry.join(" | ")}}` : "";
  return `### [Turn ${displayTurnIndex}]${undoneBadge}${ctxStr}${telStr}`;
}

function checkDeliveryWithDeps(
  recipientId: string,
  adapterName: string | undefined,
  adapters: HistoryAdapter[] | undefined,
): { isDelivered: boolean; pendingCount: number } | undefined {
  if (adapters) {
    if (adapterName) {
      return adapters.find((a) => a.name === adapterName)?.checkMessageDelivery?.(recipientId);
    }
    for (const adapter of adapters) {
      const res = adapter.checkMessageDelivery?.(recipientId);
      if (res) return res;
    }
    return undefined;
  }
  return checkMessageDeliveryForSession(recipientId, undefined, undefined, adapterName);
}

function formatSendMessageDelivery(
  step: Extract<StepData, { category: "execution" } | { category?: undefined }>,
  store: HistoryStore,
  adapters: HistoryAdapter[] | undefined,
): string | null {
  if (step.toolName !== "send_message" || step.toolArgs === undefined) {
    return null;
  }

  let parsedArgs: unknown;
  if (typeof step.toolArgs === "string") {
    try {
      parsedArgs = JSON.parse(step.toolArgs);
    } catch (e: unknown) {
      logger.warn(
        "transcript.delivery_args_parse_error",
        "Failed to parse send_message toolArgs JSON during delivery verification.",
        {
          tool: "query_transcript",
          code: "DELIVERY_UNVERIFIED",
          error: e,
        },
      );
      return "**Delivery Verification**:\n- **Status**: `DELIVERY_UNVERIFIED` (malformed send_message arguments)";
    }
  } else {
    parsedArgs = step.toolArgs;
  }

  if (!isPlainRecord(parsedArgs)) {
    return "**Delivery Verification**:\n- **Status**: `DELIVERY_UNVERIFIED` (malformed send_message arguments)";
  }

  const rawRecipient = parsedArgs.Recipient ?? parsedArgs.recipient;
  if (typeof rawRecipient !== "string") {
    return null;
  }

  const recipientId = rawRecipient.replace(/^["']|["']$/g, "").trim();
  if (!recipientId) {
    return null;
  }

  const recipientSession = store.getSession(recipientId);
  const delivery = checkDeliveryWithDeps(recipientId, recipientSession?.adapter, adapters);
  if (!delivery) {
    return "**Delivery Verification**:\n- **Status**: `DELIVERY_UNVERIFIED` (adapter does not support inbox verification)";
  }

  const deliveryBadge = delivery.isDelivered
    ? "DELIVERED (consumed by recipient)"
    : `UNDELIVERED (${delivery.pendingCount} message(s) pending in inbox)`;

  let recipientDetails = "";
  if (recipientSession?.lifecycle) {
    const lc = recipientSession.lifecycle;
    recipientDetails = `\n- **Recipient State**: \`${lc.status.toUpperCase()}\` (turns: ${recipientSession.totalTurns ?? 0}${lc.lastToolExecuted ? `, last tool: ${lc.lastToolExecuted}` : ""}${!lc.hasTurnCompletion ? ", incomplete turn" : ""})`;
  }

  return `**Delivery Verification**:\n- **Status**: \`${deliveryBadge}\`${recipientDetails}`;
}

function formatExecutionStep(
  step: Extract<StepData, { category: "execution" } | { category?: undefined }>,
  executionLevel: TranscriptExecutionLevel,
  maxFieldChars: number,
  store: HistoryStore,
  adapters: HistoryAdapter[] | undefined,
): string[] {
  const sName = step.serverName ? `${step.serverName}/` : "";
  const tName = step.toolName || (executionLevel === "summary" ? "execution" : "tool");
  const target = step.filePath ? ` \`${step.filePath}\`` : "";
  const dur = step.toolDurationMs !== undefined ? ` (${step.toolDurationMs}ms)` : "";
  const meta = formatStepMetadataSuffix(step);

  if (executionLevel === "summary") {
    const err = step.errorMessage ? ` - ERROR: ${truncateField(step.errorMessage, maxFieldChars)}` : "";
    return [`- [${sName}${tName}]${target} - ${step.status}${dur}${err}${meta}`];
  }

  if (executionLevel === "error") {
    if (!step.errorMessage && step.status !== "ERROR") {
      return [];
    }
    const err = step.errorMessage ? ` - ERROR: ${truncateField(step.errorMessage, maxFieldChars)}` : "";
    return [`- [${sName}${tName}]${target} - ${step.status}${dur}${err}${meta}`];
  }

  const sections: string[] = [];
  sections.push(`#### Tool Call: \`${sName}${tName}\` (${step.status})${dur}${meta}`);
  if (step.filePath) {
    sections.push(`**File**: \`${step.filePath}\``);
  }
  if ((executionLevel === "args" || executionLevel === "both") && step.toolArgs) {
    sections.push(
      `**Arguments**:\n${wrapMarkdownFence(tryFormatPayload(step.toolArgs, maxFieldChars, { pretty: false }), "json")}`,
    );
  }
  if ((executionLevel === "result" || executionLevel === "both") && step.toolResult) {
    sections.push(
      `**Result**:\n${wrapMarkdownFence(tryFormatPayload(step.toolResult, maxFieldChars, { pretty: false }))}`,
    );
  }
  if (executionLevel === "args" || executionLevel === "both") {
    const deliveryBlock = formatSendMessageDelivery(step, store, adapters);
    if (deliveryBlock) {
      sections.push(deliveryBlock);
    }
  }
  if (step.errorMessage) {
    sections.push(`**Error**: ${truncateField(step.errorMessage, maxFieldChars)}`);
  }
  return sections;
}

function findLiteralMatches(
  text: string,
  needleLower: string,
  source: MatchSnippet["source"],
  stepIndex?: number,
  contextLines = 1,
): MatchSnippet[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(needleLower)) {
      hits.push(i);
    }
  }
  if (hits.length === 0) return [];

  const snippets: MatchSnippet[] = [];
  let winStart = Math.max(0, hits[0] - contextLines);
  let winEnd = Math.min(lines.length - 1, hits[0] + contextLines);
  let firstHitLine = hits[0] + 1;

  for (let h = 1; h < hits.length; h++) {
    const nextStart = Math.max(0, hits[h] - contextLines);
    const nextEnd = Math.min(lines.length - 1, hits[h] + contextLines);
    if (nextStart <= winEnd + 1) {
      winEnd = Math.max(winEnd, nextEnd);
    } else {
      snippets.push({
        source,
        ...(stepIndex !== undefined ? { stepIndex } : {}),
        lineNumber: firstHitLine,
        snippet: lines.slice(winStart, winEnd + 1).join("\n"),
      });
      winStart = nextStart;
      winEnd = nextEnd;
      firstHitLine = hits[h] + 1;
    }
  }

  snippets.push({
    source,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    lineNumber: firstHitLine,
    snippet: lines.slice(winStart, winEnd + 1).join("\n"),
  });

  return snippets;
}

function collectTurnMatches(
  turn: AnnotatedTurn,
  steps: StepData[],
  detail: ResolvedDetailLevels,
  needleLower: string,
): MatchSnippet[] {
  const matches: MatchSnippet[] = [];
  if ((detail.dialogue === "user" || detail.dialogue === "both") && turn.userPrompt) {
    matches.push(...findLiteralMatches(turn.userPrompt, needleLower, "user"));
  }

  for (const step of steps) {
    if (detail.thinking && (step.category === "agent" || step.category === undefined) && step.thinking) {
      matches.push(...findLiteralMatches(step.thinking, needleLower, "thinking", step.stepIndex));
    }
    if (detail.system && step.category === "system" && step.content) {
      matches.push(...findLiteralMatches(step.content, needleLower, "system", step.stepIndex));
    }
    if (detail.executions !== "off" && (step.category === "execution" || step.category === undefined)) {
      if ((detail.executions === "args" || detail.executions === "both") && step.toolArgs) {
        matches.push(...findLiteralMatches(step.toolArgs, needleLower, "toolArgs", step.stepIndex));
      }
      if ((detail.executions === "result" || detail.executions === "both") && step.toolResult) {
        matches.push(...findLiteralMatches(step.toolResult, needleLower, "toolResult", step.stepIndex));
      }
      if (step.errorMessage) {
        matches.push(...findLiteralMatches(step.errorMessage, needleLower, "errorMessage", step.stepIndex));
      }
      if (step.toolName || step.filePath) {
        const metaLine = [step.serverName, step.toolName, step.filePath].filter(Boolean).join(" ");
        matches.push(...findLiteralMatches(metaLine, needleLower, "meta", step.stepIndex, 0));
      }
    }
  }

  if ((detail.dialogue === "assistant" || detail.dialogue === "both") && turn.assistantResponse) {
    matches.push(...findLiteralMatches(turn.assistantResponse, needleLower, "assistant"));
  }
  return matches;
}

export async function queryTranscript(
  options: TranscriptQueryOptions = {},
  deps?: TranscriptEngineDeps,
): Promise<QueryTranscriptResult> {
  const boundsError = validateIngressBounds(options);
  if (boundsError) {
    return boundsError;
  }

  let resolvedDetail: ResolvedDetailLevels;
  try {
    resolvedDetail = normalizeDetailLevel(options);
  } catch (err: unknown) {
    if (err instanceof ToolDomainError) {
      return errorResult(err.code, err.message);
    }
    throw err;
  }

  const store = deps?.store ?? getStore();
  const adapters = deps?.adapters;

  let targetSessionId: string | undefined;
  let resolvedSession: SessionData | null = null;
  let hasFetchedTargetSession = false;

  if (options.sessionId !== undefined) {
    const resolution = store.resolveSessionIdDetailed(options.sessionId);
    if (resolution.status === "not_found") {
      return errorResult("SESSION_NOT_FOUND", `Session "${options.sessionId}" not found.`);
    }
    if (resolution.status === "invalid_prefix") {
      return errorResult(
        "INVALID_SESSION_PREFIX",
        `Invalid session ID or prefix "${options.sessionId}". Provide at least 6 safe characters.`,
      );
    }
    if (resolution.status === "ambiguous") {
      const candidates = (resolution.candidates ?? []).map((c) => `- ${c.id} (${c.adapter}): ${c.title}`).join("\n");
      return errorResult(
        "AMBIGUOUS_SESSION_ID",
        `Session prefix "${options.sessionId}" matches multiple sessions:\n${candidates}`,
      );
    }
    targetSessionId = resolution.id;
    if (targetSessionId) {
      resolvedSession = store.getSession(targetSessionId);
      hasFetchedTargetSession = true;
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

  let allTurns: AnnotatedTurn[] = [];
  const includeSubtree = options.includeSubtree === true;

  if (includeSubtree) {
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
    const resolvedSid = targetSessionId;
    allTurns = turns.map((turn, idx) => ({
      ...turn,
      localTurnIndex: turn.turnIndex,
      unifiedTurnIndex: idx + 1,
      sessionId: resolvedSid,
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

  const isUnlimitedBudget = options.maxTotalChars === 0 || options.maxTotalChars === null;
  const isExplicitFullOrDiskExport = options.detailLevel === "full" || Boolean(options.output) || isUnlimitedBudget;

  let slicedTurns: AnnotatedTurn[] = [];
  let cappedNotice = "";
  let defaultBudgetTruncated = false;

  if (options.turnIndex !== undefined) {
    if (options.turnIndex === 0) {
      slicedTurns = [];
    } else if (options.turnIndex < 0) {
      const resolvedPos = T + options.turnIndex;
      slicedTurns = resolvedPos >= 0 && resolvedPos < T ? [allTurns[resolvedPos]] : [];
    } else if (includeSubtree) {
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
    slicedTurns = sliceTurnRange(allTurns, options.startTurn, options.endTurn, includeSubtree);
  } else if (!hasExplicitSlicing && !isExplicitFullOrDiskExport && T > DEFAULT_UNSLICED_MAX_TURNS) {
    slicedTurns = allTurns.slice(-DEFAULT_UNSLICED_MAX_TURNS);
    defaultBudgetTruncated = true;
    cappedNotice = `\n> [!NOTE]\n> Showing last ${DEFAULT_UNSLICED_MAX_TURNS} of ${T} total turns (default unsliced budget). Pass startTurn/endTurn, turnIndex, lastTurns, or maxTotalChars: 0 to inspect all turns.\n\n`;
  } else {
    slicedTurns = allTurns;
  }

  const order = options.order ?? "chronological";
  if (order === "reverse_chronological") {
    slicedTurns = [...slicedTurns].reverse();
  }

  // Multi-session batch step loading
  const sessionTurnMap = new Map<string, number[]>();
  for (const turn of slicedTurns) {
    let list = sessionTurnMap.get(turn.sessionId);
    if (!list) {
      list = [];
      sessionTurnMap.set(turn.sessionId, list);
    }
    list.push(turn.localTurnIndex);
  }

  const resolvedExportFormat = options.output
    ? (options.format ?? (options.output.trim().toLowerCase().endsWith(".json") ? "json" : "markdown"))
    : undefined;
  const isJsonExport = resolvedExportFormat === "json";

  // Derive minimal payloadColumns strictly from resolved detail levels (even when matchText is set).
  const payloadColumns: StepPayloadColumn[] = [];
  if (resolvedDetail.executions === "args" || resolvedDetail.executions === "both") {
    payloadColumns.push("toolArgs");
  }
  if (resolvedDetail.executions === "result" || resolvedDetail.executions === "both") {
    payloadColumns.push("toolResult");
  }
  if (resolvedDetail.thinking) {
    payloadColumns.push("thinking");
  }
  if (resolvedDetail.system) {
    payloadColumns.push("content");
  }

  const stepLoadOptions = isJsonExport
    ? { includeUndone: options.includeUndone, includePayloads: true as const }
    : payloadColumns.length === 0
      ? { includeUndone: options.includeUndone, includePayloads: false as const }
      : { includeUndone: options.includeUndone, payloadColumns };

  const loadedStepsMap = new Map<string, Map<number, StepData[]>>();
  for (const [sid, turnIndices] of sessionTurnMap.entries()) {
    loadedStepsMap.set(sid, store.getStepsForTurns(sid, turnIndices, stepLoadOptions));
  }

  const maxFieldChars = deriveEffectiveMaxFieldChars(options);
  const maxTotalChars =
    typeof options.maxTotalChars === "number" && options.maxTotalChars > 0 ? options.maxTotalChars : 0;

  const normalizedFilePath = options.filePath ? options.filePath.replaceAll("\\", "/").toLowerCase() : undefined;
  const toolFilter = options.toolFilter;
  const hasStepFilter =
    options.stepIndex !== undefined ||
    options.startStep !== undefined ||
    options.endStep !== undefined ||
    Boolean(normalizedFilePath) ||
    Boolean(toolFilter);
  const matchTextTrimmed = options.matchText?.trim() ?? "";
  const hasMatchText = matchTextTrimmed.length > 0;
  const needleLower = matchTextTrimmed.toLowerCase();
  const omitEmptyTurns = options.omitEmptyTurns ?? (hasStepFilter || hasMatchText);

  const showUser = resolvedDetail.dialogue === "user" || resolvedDetail.dialogue === "both";
  const showAssistant = resolvedDetail.dialogue === "assistant" || resolvedDetail.dialogue === "both";
  const showExecutions = resolvedDetail.executions !== "off";

  const outputSections: string[] = [];
  if (cappedNotice) {
    outputSections.push(cappedNotice);
  }

  const jsonTurns: Array<Record<string, unknown>> = [];
  let truncated = defaultBudgetTruncated;
  let nextTurn: number | undefined;
  let nextStepIndex: number | undefined;
  let usedChars = cappedNotice.length;

  for (let tIdx = 0; tIdx < slicedTurns.length; tIdx++) {
    const turn = slicedTurns[tIdx];
    const displayTurnIndex = includeSubtree ? turn.unifiedTurnIndex : turn.localTurnIndex;
    const sessionSteps = loadedStepsMap.get(turn.sessionId);

    const turnSteps = (sessionSteps?.get(turn.localTurnIndex) || []).filter((step) => {
      if (options.stepIndex !== undefined && step.stepIndex !== options.stepIndex) return false;
      if (options.startStep !== undefined && step.stepIndex < options.startStep) return false;
      if (options.endStep !== undefined && step.stepIndex > options.endStep) return false;

      if (step.category === "execution" && !showExecutions) return false;
      if (step.category === "system" && !resolvedDetail.system) return false;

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
        if (toolFilter.server && step.serverName?.toLowerCase() !== toolFilter.server.toLowerCase()) {
          return false;
        }
        if (toolFilter.status && step.status?.toLowerCase() !== toolFilter.status.toLowerCase()) {
          return false;
        }
        if (toolFilter.kind && step.kind?.toLowerCase() !== toolFilter.kind.toLowerCase()) {
          return false;
        }
      }
      return true;
    });

    const matches = hasMatchText ? collectTurnMatches(turn, turnSteps, resolvedDetail, needleLower) : [];
    if (omitEmptyTurns && ((hasStepFilter && turnSteps.length === 0) || (hasMatchText && matches.length === 0))) {
      continue;
    }

    const turnSections: string[] = [];
    turnSections.push(formatTurnHeader(turn, targetSessionId, includeSubtree));

    if (hasMatchText) {
      if (matches.length > 0) {
        for (const m of matches) {
          const stepTag = m.stepIndex !== undefined ? `, step ${m.stepIndex}` : "";
          turnSections.push(
            `- **Match** (${m.source}${stepTag}, line ${m.lineNumber}):\n${wrapMarkdownFence(truncateField(m.snippet, maxFieldChars))}`,
          );
        }
      }
    } else {
      if (showUser && turn.userPrompt) {
        turnSections.push(formatDialogueLine("User", turn.userPrompt, maxFieldChars));
      }

      const renderedSteps: StepData[] = [];
      let hitMidTurnBudget = false;
      const isCompactExecBullets = resolvedDetail.executions === "summary" || resolvedDetail.executions === "error";
      let execHeaderAdded = false;

      for (let sIdx = 0; sIdx < turnSteps.length; sIdx++) {
        const step = turnSteps[sIdx];
        const stepBlocks: string[] = [];

        if (resolvedDetail.thinking && (step.category === "agent" || step.category === undefined) && step.thinking) {
          const thinkingText = truncateField(step.thinking, maxFieldChars);
          stepBlocks.push(
            `> [!NOTE] Thinking${formatStepMetadataSuffix(step)}\n> ${thinkingText.replaceAll("\n", "\n> ")}`,
          );
        }

        if (step.category === "system" && resolvedDetail.system) {
          const sysType = step.type || "SYSTEM";
          const sysBody = step.content
            ? `\n> ${truncateField(step.content, maxFieldChars).replaceAll("\n", "\n> ")}`
            : "";
          stepBlocks.push(`> [!NOTE] System Event: ${sysType}${formatStepMetadataSuffix(step)}${sysBody}`);
        } else if (
          showExecutions &&
          (step.category === "execution" || (step.category === undefined && step.toolName))
        ) {
          const execLines = formatExecutionStep(step, resolvedDetail.executions, maxFieldChars, store, adapters);
          if (execLines.length > 0) {
            if (isCompactExecBullets && !execHeaderAdded) {
              stepBlocks.push("**Executions**:");
              execHeaderAdded = true;
            }
            stepBlocks.push(...execLines);
          }
        }

        if (stepBlocks.length > 0 && maxTotalChars > 0) {
          const blockTextLen = stepBlocks.join("\n").length + 1;
          const currentTurnLen = turnSections.join("\n").length;
          if (
            usedChars + currentTurnLen + blockTextLen > maxTotalChars &&
            (renderedSteps.length > 0 || jsonTurns.length > 0)
          ) {
            truncated = true;
            nextTurn = displayTurnIndex;
            nextStepIndex = step.stepIndex;
            hitMidTurnBudget = true;
            break;
          }
        }

        if (stepBlocks.length > 0) {
          turnSections.push(...stepBlocks);
        }
        renderedSteps.push(step);
      }

      if (!hitMidTurnBudget && showAssistant && turn.assistantResponse) {
        turnSections.push(formatDialogueLine("Assistant", turn.assistantResponse, maxFieldChars));
      }

      const turnText = turnSections.join("\n");
      if (maxTotalChars > 0 && jsonTurns.length > 0 && usedChars + turnText.length > maxTotalChars) {
        truncated = true;
        nextTurn = displayTurnIndex;
        nextStepIndex = turnSteps[0]?.stepIndex;
        break;
      }

      outputSections.push(turnText, "");
      usedChars += turnText.length + 1;
      jsonTurns.push({
        turnIndex: turn.unifiedTurnIndex,
        localTurnIndex: turn.localTurnIndex,
        sessionId: turn.sessionId,
        role: turn.role,
        isUndone: Boolean(turn.isUndone),
        ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
        ...(turn.toolCount !== undefined ? { toolCount: turn.toolCount } : {}),
        ...(turn.errorCount !== undefined ? { errorCount: turn.errorCount } : {}),
        ...(turn.inputTokens !== undefined ? { inputTokens: turn.inputTokens } : {}),
        ...(turn.outputTokens !== undefined ? { outputTokens: turn.outputTokens } : {}),
        ...(turn.thinkingTokens !== undefined ? { thinkingTokens: turn.thinkingTokens } : {}),
        userPrompt: showUser ? turn.userPrompt : undefined,
        assistantResponse: showAssistant ? turn.assistantResponse : undefined,
        steps: isJsonExport ? sessionSteps?.get(turn.localTurnIndex) || [] : renderedSteps,
      });

      if (hitMidTurnBudget) {
        break;
      }
      continue;
    }

    const matchTurnText = turnSections.join("\n");
    if (maxTotalChars > 0 && jsonTurns.length > 0 && usedChars + matchTurnText.length > maxTotalChars) {
      truncated = true;
      nextTurn = displayTurnIndex;
      nextStepIndex = matches[0]?.stepIndex;
      break;
    }

    outputSections.push(matchTurnText, "");
    usedChars += matchTurnText.length + 1;
    jsonTurns.push({
      turnIndex: turn.unifiedTurnIndex,
      localTurnIndex: turn.localTurnIndex,
      sessionId: turn.sessionId,
      role: turn.role,
      isUndone: Boolean(turn.isUndone),
      matches,
      steps: isJsonExport ? sessionSteps?.get(turn.localTurnIndex) || [] : turnSteps,
    });
  }

  if (nextTurn !== undefined) {
    const cursorParts = [`startTurn=${nextTurn}`];
    if (nextStepIndex !== undefined) cursorParts.push(`startStep=${nextStepIndex}`);
    outputSections.push(
      `> [!NOTE]\n> Transcript truncated at maxTotalChars=${maxTotalChars}. Continue with ${cursorParts.join(", ")} or pass maxTotalChars: 0 for full output.`,
    );
  }

  const formattedText = outputSections.join("\n").trim();

  let projectedTurns: Record<string, unknown>[] = jsonTurns;
  if (options.fields !== undefined) {
    try {
      projectedTurns = projectFields(jsonTurns, options.fields);
    } catch (err: unknown) {
      return errorResult("INVALID_ARGUMENT", err instanceof Error ? err.message : String(err));
    }
  }

  const jsonPayload: Record<string, unknown> = {
    sessionId: targetSessionId,
    includeSubtree: options.includeSubtree,
    detailLevel: options.detailLevel || "compact",
    resolvedDetailLevel: resolvedDetail,
    order,
    turnCount: projectedTurns.length,
    truncated,
    ...(nextTurn !== undefined ? { nextTurn } : {}),
    ...(nextStepIndex !== undefined ? { nextStepIndex } : {}),
    turns: projectedTurns,
  };

  // Export to disk if output option specified (routed through confined output writer)
  if (options.output && resolvedExportFormat) {
    const sanitizedId = (targetSessionId || "query").replace(/[^a-zA-Z0-9_-]/g, "_");
    const resolvedFormat = resolvedExportFormat;
    const isJson = resolvedFormat === "json";
    const defaultFilename = `transcript_${sanitizedId}_${Date.now()}${isJson ? ".json" : ".md"}`;

    const exportPayload = isJson ? jsonPayload : formattedText;

    const writeResult = writeConfinedOutput(exportPayload, options.output, defaultFilename, {
      config: options.config,
      format: resolvedFormat,
      tool: "query_transcript",
    });

    if (!writeResult.ok) {
      return errorResult(writeResult.code, writeResult.error);
    }

    const exportedChars = isJson ? JSON.stringify(jsonPayload).length : formattedText.length;
    return {
      text: writeResult.message,
      truncated,
      charCount: exportedChars,
    };
  }

  if (options.format === "json") {
    const jsonText = JSON.stringify(jsonPayload, null, 2);
    return {
      text: jsonText,
      raw: jsonPayload,
      truncated,
      charCount: jsonText.length,
    };
  }

  return {
    text: formattedText,
    raw: slicedTurns,
    truncated,
    charCount: formattedText.length,
  };
}
