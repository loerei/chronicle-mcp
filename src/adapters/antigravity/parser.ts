import fs from "node:fs";
import readline from "node:readline";
import type { ChunkData, SessionData, SessionLifecycle, StepData, TurnData } from "../types.js";
import {
  cleanUserRequest,
  estimateTokensFromText,
  extractDirectoryPathsFromCall,
  extractFilePathsFromCall,
  inferProjectPath,
  inferToolKind,
  normalizePayload,
  type ParserToolKind,
  parseToolCallMeta,
} from "../utils.js";

function jsonParse(str: string): any {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function extractProjectPathFromToolCalls(toolCalls: any[]): string | null {
  for (const call of toolCalls) {
    const dirs = extractDirectoryPathsFromCall(call);
    for (const d of dirs) {
      const proj = inferProjectPath(d);
      if (proj) return proj;
    }
    const files = extractFilePathsFromCall(call);
    for (const f of files) {
      const proj = inferProjectPath(f);
      if (proj) return proj;
    }
  }
  return null;
}

function getSessionTitle(sessionId: string, localTitleMap: Map<string, string>, firstPrompt: string): string {
  const existingTitle = localTitleMap.get(sessionId);
  if (existingTitle) return existingTitle;

  const cleanPrompt = firstPrompt.trim();
  if (cleanPrompt) {
    return cleanPrompt.length > 50 ? cleanPrompt.slice(0, 47) + "..." : cleanPrompt;
  }
  return `Session ${sessionId.slice(0, 8)}`;
}

function isSubagentSpawnToolName(toolName: string | undefined): boolean {
  return toolName === "invoke_subagent" || toolName === "spawn_subagent";
}

function parseSubagentMetadata(call: any, subagentIds: string[], currentSessionId?: string): void {
  const args = call.args || call.arguments || call.Arguments || {};
  const toolName = call.name || call.tool_name || call.ToolName || "";

  if (isSubagentSpawnToolName(toolName)) {
    if (Array.isArray(args.Subagents)) {
      for (const sub of args.Subagents) {
        if (sub?.conversationId) {
          const cleanId = String(sub.conversationId)
            .replace(/^["']|["']$/g, "")
            .trim();
          if (cleanId && cleanId !== currentSessionId) {
            subagentIds.push(cleanId);
          }
        }
      }
    }
  }
}

interface PendingToolCall {
  toolName: string;
  serverName?: string;
  kind?: ParserToolKind;
  filePath?: string;
  toolArgs?: string;
  stepIndex: number;
  createdAt?: number;
  isUndone?: boolean;
}

interface InternalTurn {
  turnIndex: number;
  userPrompt: string;
  steps: StepData[];
  pendingCalls: PendingToolCall[];
  isUndone: boolean;
  createdAt?: number;
  stepOrderCounter: number;
}

export interface AntigravityIncrementalParser {
  feedLine(line: string): void;
  finalize(): SessionData | null;
}

/**
 * Creates a streaming incremental line-state machine for Antigravity JSONL transcripts.
 * Processes events strictly in arrival order so step_index rollbacks pop activeStack,
 * mark superseded steps and pending tool calls undone, and restore activeTurn.
 */
export function createAntigravityParser(sessionId: string): AntigravityIncrementalParser {
  let eventCount = 0;
  let projectPath: string | null = null;
  let sessionCreatedAt = 0;
  const localTitleMap = new Map<string, string>();
  const subagentIds: string[] = [];
  const filesTouchedSet = new Set<string>();

  const turns: InternalTurn[] = [];
  let activeTurn: InternalTurn | null = null;
  let turnCounter = 0;

  const activeStack: Array<{ stepIndex: number; turnIndex: number; isUndone: boolean }> = [];

  function findActivePendingIndex(turn: InternalTurn, predicate: (call: PendingToolCall) => boolean): number {
    return turn.pendingCalls.findIndex((c) => !c.isUndone && predicate(c));
  }

  function feedLine(line: string): void {
    if (!line || !line.trim()) return;
    const raw = jsonParse(line);
    if (!raw || typeof raw !== "object") return;

    eventCount += 1;

    const stepIndex = raw.step_index ?? raw.stepIndex ?? 0;
    const stepType = raw.type || "";
    const stepSource = raw.source || "";
    const stepStatus = raw.status || "DONE";
    const parsedTs = raw.created_at ? new Date(raw.created_at).getTime() : NaN;
    const rawCreatedAt = Number.isFinite(parsedTs) ? parsedTs : undefined;

    if (sessionCreatedAt === 0 && rawCreatedAt) {
      sessionCreatedAt = rawCreatedAt;
    }

    // Rollback detection in arrival order: when step_index decreases or repeats,
    // pop activeStack, mark superseded steps and pending tool calls undone, and
    // restore activeTurn to the surviving stack top.
    let didRollback = false;
    while (activeStack.length > 0 && activeStack.at(-1)!.stepIndex >= stepIndex) {
      didRollback = true;
      const popped = activeStack.pop()!;
      popped.isUndone = true;
      for (const t of turns) {
        if (t.turnIndex === popped.turnIndex) {
          for (const s of t.steps) {
            if (s.stepIndex === popped.stepIndex) {
              s.isUndone = true;
            }
          }
          for (const pending of t.pendingCalls) {
            if (pending.stepIndex === popped.stepIndex) {
              pending.isUndone = true;
            }
          }
        }
      }
    }

    if (didRollback) {
      if (activeStack.length > 0) {
        const survivingTurnIndex = activeStack.at(-1)!.turnIndex;
        activeTurn = turns.find((t) => t.turnIndex === survivingTurnIndex) ?? null;
      } else {
        activeTurn = null;
      }
    }

    // Handle USER_INPUT: demarcates a new turn
    if (stepType === "USER_INPUT") {
      const rawContent = raw.content || "";

      if (rawContent.includes("Workspace mapping") || rawContent.includes("active workspaces")) {
        const match =
          rawContent.match(/\\\\[^\s<>"']+/) ||
          rawContent.match(/[a-zA-Z]:\\[^\s<>"']+/) ||
          rawContent.match(/\/(?:Users|home|workspace)\/[^\s<>"']+/);
        if (match) {
          const candidate = match[0].replaceAll("\\", "/");
          projectPath = inferProjectPath(candidate) || candidate;
        }
      }

      const cleanedPrompt = cleanUserRequest(rawContent);

      turnCounter += 1;
      const newTurn: InternalTurn = {
        turnIndex: turnCounter,
        userPrompt: cleanedPrompt,
        steps: [],
        pendingCalls: [],
        isUndone: false,
        createdAt: rawCreatedAt || sessionCreatedAt,
        stepOrderCounter: 1,
      };

      newTurn.steps.push({
        stepIndex,
        turnIndex: turnCounter,
        stepOrder: newTurn.stepOrderCounter++,
        category: "user",
        type: stepType || "USER_INPUT",
        source: stepSource || "USER_EXPLICIT",
        status: "DONE",
        content: cleanedPrompt,
        inputTokens: estimateTokensFromText(cleanedPrompt),
        tokenSource: "estimated",
        createdAt: rawCreatedAt,
        isUndone: false,
      });

      turns.push(newTurn);
      activeTurn = newTurn;
      activeStack.push({ stepIndex, turnIndex: turnCounter, isUndone: false });
      return;
    }

    // If non-USER_INPUT arrives before any turn is created, synthesize Turn 1
    if (!activeTurn) {
      turnCounter += 1;
      activeTurn = {
        turnIndex: turnCounter,
        userPrompt: "",
        steps: [],
        pendingCalls: [],
        isUndone: false,
        createdAt: rawCreatedAt || sessionCreatedAt,
        stepOrderCounter: 1,
      };
      turns.push(activeTurn);
    }

    // Handle CONVERSATION_HISTORY for session titles
    if (stepType === "CONVERSATION_HISTORY") {
      const historyText = raw.content || "";
      const linesInHistory = historyText.split("\n");
      for (const hLine of linesInHistory) {
        const match = /## Conversation\s+([a-fA-F0-9-]+):\s*(.*)/.exec(hLine);
        if (match) {
          localTitleMap.set(match[1].trim(), match[2].trim());
        }
      }
    }

    // Handle CHECKPOINT explicitly as a system event
    if (
      stepType === "CHECKPOINT" ||
      (raw.content &&
        typeof raw.content === "string" &&
        (raw.content.startsWith("{{ CHECKPOINT") || raw.content.startsWith("# Resuming from a compaction")))
    ) {
      activeTurn.steps.push({
        stepIndex,
        turnIndex: activeTurn.turnIndex,
        stepOrder: activeTurn.stepOrderCounter++,
        category: "system",
        type: "CHECKPOINT",
        source: stepSource || "SYSTEM",
        status: "DONE",
        content: normalizePayload(raw.content),
        createdAt: rawCreatedAt,
        isUndone: false,
      });
      activeStack.push({ stepIndex, turnIndex: activeTurn.turnIndex, isUndone: false });
      return;
    }

    // Handle PLANNER_RESPONSE (agent thoughts / dialogue & tool calls)
    if (stepType === "PLANNER_RESPONSE") {
      const content = raw.content || "";
      const thinking = raw.thinking || undefined;
      const toolCalls = Array.isArray(raw.tool_calls) ? raw.tool_calls : [];

      if (!projectPath && toolCalls.length > 0) {
        const extracted = extractProjectPathFromToolCalls(toolCalls);
        if (extracted) projectPath = extracted;
      }

      for (const call of toolCalls) {
        parseSubagentMetadata(call, subagentIds, sessionId);
        const filePaths = extractFilePathsFromCall(call);
        for (const f of filePaths) filesTouchedSet.add(f);
      }

      if (content.trim() || thinking?.trim()) {
        activeTurn.steps.push({
          stepIndex,
          turnIndex: activeTurn.turnIndex,
          stepOrder: activeTurn.stepOrderCounter++,
          category: "agent",
          type: stepType || "PLANNER_RESPONSE",
          source: stepSource || "MODEL",
          status: "DONE",
          content: content || undefined,
          thinking: thinking || undefined,
          outputTokens: content ? estimateTokensFromText(content) : 0,
          thinkingTokens: thinking ? estimateTokensFromText(thinking) : 0,
          tokenSource: "estimated",
          createdAt: rawCreatedAt,
          isUndone: false,
        });
      }

      // Flush any orphaned pending calls from earlier response as PENDING execution steps
      while (activeTurn.pendingCalls.length > 0) {
        const pending = activeTurn.pendingCalls.shift()!;
        activeTurn.steps.push({
          stepIndex: pending.stepIndex,
          turnIndex: activeTurn.turnIndex,
          stepOrder: activeTurn.stepOrderCounter++,
          category: "execution",
          kind: pending.kind,
          status: "PENDING",
          toolName: pending.toolName,
          serverName: pending.serverName,
          filePath: pending.filePath,
          toolArgs: pending.toolArgs,
          createdAt: pending.createdAt,
          isUndone: pending.isUndone || false,
        });
      }

      // Enqueue tool calls into pending queue
      for (const call of toolCalls) {
        const meta = parseToolCallMeta(call);
        activeTurn.pendingCalls.push({
          toolName: meta.toolName,
          serverName: meta.serverName,
          kind: meta.kind,
          filePath: meta.filePath,
          toolArgs: meta.toolArgs,
          stepIndex,
          createdAt: rawCreatedAt,
          isUndone: false,
        });
      }

      activeStack.push({ stepIndex, turnIndex: activeTurn.turnIndex, isUndone: false });
      return;
    }

    // Handle tool execution outputs / error steps
    const hasActivePending = activeTurn.pendingCalls.some((c) => !c.isUndone);
    const isExecutionEvent =
      stepType === "MCP_TOOL" ||
      stepType === "COMMAND" ||
      stepType === "INVOKE_SUBAGENT" ||
      stepType === "TOOL_RESULT" ||
      (hasActivePending &&
        (stepType === "GENERIC" || !stepType) &&
        raw.content &&
        stepType !== "CHECKPOINT" &&
        stepType !== "SYSTEM_MESSAGE") ||
      (stepSource === "SYSTEM" && raw.content && stepType !== "CHECKPOINT" && stepType !== "SYSTEM_MESSAGE");

    if (isExecutionEvent) {
      let matchedCall: PendingToolCall | undefined;

      const eventToolName = raw.tool_name || raw.name || undefined;
      let matchIdx = -1;

      if (eventToolName) {
        matchIdx = findActivePendingIndex(
          activeTurn,
          (c) => c.toolName === eventToolName || eventToolName.endsWith(c.toolName),
        );
      } else if (stepType === "COMMAND") {
        matchIdx = findActivePendingIndex(
          activeTurn,
          (c) => c.kind === "command" || c.toolName === "run_command" || c.toolName === "execute_command",
        );
      } else if (stepType === "MCP_TOOL") {
        matchIdx = findActivePendingIndex(activeTurn, (c) => c.kind === "mcp" || c.kind === "native");
      } else if (stepType === "INVOKE_SUBAGENT") {
        matchIdx = findActivePendingIndex(activeTurn, (c) => c.kind === "subagent");
      } else if (stepType === "GENERIC" || !stepType) {
        if (raw.content && typeof raw.content === "string") {
          if (raw.content.includes("Created the following subagents")) {
            matchIdx = findActivePendingIndex(activeTurn, (c) => isSubagentSpawnToolName(c.toolName));
          } else if (raw.content.includes("File Path:")) {
            const fileIdx = findActivePendingIndex(activeTurn, (c) =>
              Boolean(c.filePath && raw.content.includes(c.filePath)),
            );
            matchIdx =
              fileIdx >= 0
                ? fileIdx
                : findActivePendingIndex(
                    activeTurn,
                    (c) =>
                      c.toolName === "view_file" ||
                      c.toolName === "write_to_file" ||
                      c.toolName === "replace_file_content",
                  );
          } else if (raw.content.includes("Message sent to")) {
            matchIdx = findActivePendingIndex(activeTurn, (c) => c.toolName === "send_message");
          } else if (raw.content.includes("Tool is running as a background task") || raw.content.includes("Timer:")) {
            matchIdx = findActivePendingIndex(activeTurn, (c) => c.toolName === "schedule" || c.kind === "command");
          } else if (raw.content.includes("active subagent(s)")) {
            matchIdx = findActivePendingIndex(activeTurn, (c) => c.toolName === "manage_subagents");
          } else if (
            raw.content.includes("Empty directory") ||
            raw.content.includes("Total lines:") ||
            raw.content.includes("Found ")
          ) {
            matchIdx = findActivePendingIndex(
              activeTurn,
              (c) => c.toolName === "list_dir" || c.toolName === "find_by_name" || c.toolName === "grep_search",
            );
          }
        }
        if (matchIdx < 0) {
          matchIdx = findActivePendingIndex(activeTurn, () => true);
        }
      }

      if (matchIdx >= 0) {
        matchedCall = activeTurn.pendingCalls.splice(matchIdx, 1)[0];
      }

      const toolResult = normalizePayload(raw.content || raw.result || raw.output || undefined);
      let exitCode = 0;
      if (typeof raw.exit_code === "number") {
        exitCode = raw.exit_code;
      } else if (stepStatus === "ERROR") {
        exitCode = 1;
      }

      let errorMessage: string | undefined;
      if (stepStatus === "ERROR") {
        errorMessage =
          raw.error || raw.error_message || (exitCode !== 0 ? `Process exited with code ${exitCode}` : undefined);
      }

      const toolName = matchedCall?.toolName || raw.tool_name || (stepType === "COMMAND" ? "run_command" : "mcp_tool");
      const serverName = matchedCall?.serverName || raw.server_name || undefined;
      const kind = matchedCall?.kind || inferToolKind(toolName, serverName);
      const filePath = matchedCall?.filePath || undefined;
      const toolArgs = matchedCall?.toolArgs || undefined;

      // Restrict subagent linking strictly to subagent-spawning tool calls
      let subagentSessionId: string | undefined;
      const isSpawningToolCall =
        stepType === "INVOKE_SUBAGENT" ||
        isSubagentSpawnToolName(matchedCall?.toolName) ||
        isSubagentSpawnToolName(eventToolName);
      if (isSpawningToolCall && raw.content && typeof raw.content === "string") {
        const regex = /"conversationId"\s*:\s*"([^"]+)"/g;
        for (const match of raw.content.matchAll(regex)) {
          const cleanId = match[1].replace(/^["']|["']$/g, "").trim();
          if (cleanId && cleanId !== sessionId) {
            subagentSessionId = cleanId;
            subagentIds.push(cleanId);
          }
        }
      }

      let toolDurationMs: number | undefined;
      if (matchedCall?.createdAt && rawCreatedAt && rawCreatedAt >= matchedCall.createdAt) {
        toolDurationMs = rawCreatedAt - matchedCall.createdAt;
      }

      activeTurn.steps.push({
        stepIndex,
        turnIndex: activeTurn.turnIndex,
        stepOrder: activeTurn.stepOrderCounter++,
        category: "execution",
        type: stepType || (kind === "command" ? "COMMAND" : "MCP_TOOL"),
        source: stepSource || "SYSTEM",
        kind,
        status: stepStatus === "ERROR" || exitCode !== 0 ? "ERROR" : "DONE",
        toolName,
        serverName,
        filePath,
        exitCode,
        errorMessage,
        toolArgs,
        toolResult,
        toolDurationMs,
        subagentSessionId,
        createdAt: rawCreatedAt,
        isUndone: false,
      });

      activeStack.push({ stepIndex, turnIndex: activeTurn.turnIndex, isUndone: false });
      return;
    }

    // Generic fallback for other system/custom steps
    activeTurn.steps.push({
      stepIndex,
      turnIndex: activeTurn.turnIndex,
      stepOrder: activeTurn.stepOrderCounter++,
      category: "system",
      type: stepType || "SYSTEM_MESSAGE",
      source: stepSource || "SYSTEM",
      status: stepStatus,
      content: normalizePayload(raw.content),
      createdAt: rawCreatedAt,
      isUndone: false,
    });
    activeStack.push({ stepIndex, turnIndex: activeTurn.turnIndex, isUndone: false });
  }

  function finalize(): SessionData | null {
    if (eventCount === 0) {
      return null;
    }

    // Flush any remaining pending tool calls as PENDING execution steps
    for (const t of turns) {
      while (t.pendingCalls.length > 0) {
        const pending = t.pendingCalls.shift()!;
        t.steps.push({
          stepIndex: pending.stepIndex,
          turnIndex: t.turnIndex,
          stepOrder: t.stepOrderCounter++,
          category: "execution",
          kind: pending.kind,
          status: "PENDING",
          toolName: pending.toolName,
          serverName: pending.serverName,
          filePath: pending.filePath,
          toolArgs: pending.toolArgs,
          createdAt: pending.createdAt,
          isUndone: pending.isUndone || false,
        });
      }
    }

    const finalTurns: TurnData[] = [];
    const allStepsFlat: StepData[] = [];
    const chunks: ChunkData[] = [];

    for (const t of turns) {
      const hasActiveSteps = t.steps.some((s) => !s.isUndone);
      const isTurnUndone = t.steps.length > 0 ? !hasActiveSteps : t.isUndone;
      t.isUndone = isTurnUndone;

      // Compute turn assistantResponse, thinking, tokens, toolCount, and errorCount strictly from !isUndone steps
      const activeAgentSteps = t.steps.filter(
        (s): s is Extract<StepData, { category: "agent" }> => !s.isUndone && s.category === "agent",
      );
      const assistantCombined = activeAgentSteps
        .map((s) => s.content)
        .filter((c): c is string => typeof c === "string" && c.length > 0)
        .join("\n")
        .trim();
      const thinkingCombined = activeAgentSteps
        .map((s) => s.thinking)
        .filter((c): c is string => typeof c === "string" && c.length > 0)
        .join("\n");

      const turnText = [t.userPrompt, assistantCombined].filter(Boolean).join(" ").trim();

      const inputTokens = estimateTokensFromText(t.userPrompt);
      const outputTokens = estimateTokensFromText(assistantCombined);
      const thinkingTokens = estimateTokensFromText(thinkingCombined);

      const executionSteps = t.steps.filter(
        (s): s is Extract<StepData, { category: "execution" }> => !s.isUndone && s.category === "execution",
      );
      const toolCount = executionSteps.length;
      const errorCount = executionSteps.filter((s) => s.status === "ERROR" || (s.exitCode && s.exitCode !== 0)).length;

      const stepTimestamps = t.steps
        .filter((s) => !s.isUndone)
        .map((s) => s.createdAt)
        .filter((ts): ts is number => typeof ts === "number" && !Number.isNaN(ts));
      const durationMs =
        stepTimestamps.length >= 2 ? Math.max(0, Math.max(...stepTimestamps) - Math.min(...stepTimestamps)) : 0;

      const turnObj: TurnData = {
        turnIndex: t.turnIndex,
        userPrompt: t.userPrompt,
        assistantResponse: assistantCombined,
        turnSummary: t.userPrompt.length > 120 ? t.userPrompt.slice(0, 117) + "..." : t.userPrompt,
        turnText,
        inputTokens,
        outputTokens,
        thinkingTokens,
        toolCount,
        errorCount,
        durationMs,
        isUndone: isTurnUndone,
        createdAt: t.createdAt || sessionCreatedAt,
        steps: t.steps,
      };

      finalTurns.push(turnObj);
      allStepsFlat.push(...t.steps);

      if (!isTurnUndone && (t.userPrompt || assistantCombined)) {
        chunks.push({
          stepIndex: t.steps[0]?.stepIndex ?? t.turnIndex,
          text: `User: ${t.userPrompt}\nAssistant: ${assistantCombined}`,
        });
      }
    }

    const activeTurns = finalTurns.filter((t) => !t.isUndone);
    const activeSteps = allStepsFlat.filter((s) => !s.isUndone);

    const totalTurns = activeTurns.length;
    const totalSteps = activeSteps.length;
    const totalTokens = activeTurns.reduce(
      (sum, t) => sum + (t.inputTokens || 0) + (t.outputTokens || 0) + (t.thinkingTokens || 0),
      0,
    );

    const firstPrompt = activeTurns[0]?.userPrompt || finalTurns[0]?.userPrompt || "";
    const secondPrompt = activeTurns[1]?.userPrompt || finalTurns[1]?.userPrompt || "";
    const title = getSessionTitle(sessionId, localTitleMap, firstPrompt);

    const allTimestamps = allStepsFlat
      .map((s) => s.createdAt)
      .filter((ts): ts is number => typeof ts === "number" && !Number.isNaN(ts));
    const lastActiveAt = allTimestamps.length > 0 ? Math.max(...allTimestamps) : sessionCreatedAt || Date.now();

    const lifecycleSteps = activeSteps.length > 0 ? activeSteps : allStepsFlat;
    const lifecycleTurns = activeTurns.length > 0 ? activeTurns : finalTurns;

    let lifecycle: SessionLifecycle = {
      status: "completed",
      hasTurnCompletion: true,
      lastStepIndex: lifecycleSteps.length > 0 ? lifecycleSteps[lifecycleSteps.length - 1].stepIndex : undefined,
    };

    if (lifecycleSteps.length > 0) {
      const lastStep = lifecycleSteps[lifecycleSteps.length - 1];
      const lastTurn = lifecycleTurns[lifecycleTurns.length - 1];
      const hasDialogue = Boolean(lastTurn?.assistantResponse && lastTurn.assistantResponse.trim());

      if (lastStep.category === "execution") {
        lifecycle = {
          status: "interrupted_mid_turn",
          hasTurnCompletion: false,
          lastStepIndex: lastStep.stepIndex,
          lastToolExecuted: lastStep.toolName,
        };
      } else if (lastStep.category === "user" || !hasDialogue) {
        lifecycle = {
          status: "interrupted_mid_turn",
          hasTurnCompletion: false,
          lastStepIndex: lastStep.stepIndex,
          lastToolExecuted: lastStep.category === undefined ? lastStep.toolName : undefined,
        };
      }
    }

    return {
      id: sessionId,
      adapter: "antigravity",
      title,
      projectPath,
      createdAt: sessionCreatedAt,
      lastActiveAt,
      totalTurns,
      totalSteps,
      totalTokens,
      firstPrompt,
      secondPrompt,
      artifacts: [],
      filesTouched: Array.from(filesTouchedSet),
      turns: finalTurns,
      steps: allStepsFlat,
      chunks,
      subagentIds: Array.from(new Set(subagentIds)),
      lifecycle,
    };
  }

  return { feedLine, finalize };
}

/**
 * Synchronous Antigravity JSONL parser backed by `createAntigravityParser`.
 */
export function parseAntigravity(sessionId: string, jsonlContent: string): SessionData | null {
  if (!jsonlContent) return null;
  const parser = createAntigravityParser(sessionId);
  const lines = jsonlContent.split("\n");
  for (const line of lines) {
    parser.feedLine(line);
  }
  return parser.finalize();
}

/**
 * Streaming Antigravity JSONL file parser with deterministic stream cleanup.
 */
export async function parseAntigravityFile(sessionId: string, filePath: string): Promise<SessionData | null> {
  const parser = createAntigravityParser(sessionId);
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      parser.feedLine(line);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return parser.finalize();
}
