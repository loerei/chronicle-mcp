import type { ChunkData, SessionData, StepData, TurnData } from "../types.js";
import {
  cleanUserRequest,
  estimateTokensFromText,
  extractFilePathsFromCall,
  normalizeFileUriOrPath,
  normalizePayload,
} from "../utils.js";

function getComposerTitle(composerId: string, composerState: any, firstPrompt: string): string {
  const existingTitle = composerState?.name || composerState?.title;
  if (existingTitle) return existingTitle;

  if (firstPrompt) {
    return firstPrompt.length > 50 ? firstPrompt.slice(0, 50) + "..." : firstPrompt;
  }
  return `Composer ${composerId.slice(0, 8)}`;
}

function isUserBubble(msg: any): boolean {
  return Boolean(msg && (msg.type === 1 || msg.type === "user" || msg.sender === "user"));
}

function isAiBubble(msg: any): boolean {
  return Boolean(msg && (msg.type === 2 || msg.type === "ai" || msg.sender === "ai" || msg.sender === "assistant"));
}

function safeTimestamp(value: unknown, fallback: number): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "string" || value instanceof Date) {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function mapCursorToolStatus(rawStatus: unknown, hasError: boolean): "DONE" | "PENDING" | "ERROR" {
  const normalized = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  if (normalized === "completed" || normalized === "success" || normalized === "done" || normalized === "succeeded") {
    return "DONE";
  }
  if (
    normalized === "pending" ||
    normalized === "running" ||
    normalized === "in_progress" ||
    normalized === "in-progress" ||
    normalized === "queued" ||
    normalized === "streaming"
  ) {
    return "PENDING";
  }
  if (
    normalized === "error" ||
    normalized === "failed" ||
    normalized === "failure" ||
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "aborted" ||
    normalized === "timeout" ||
    normalized === "rejected"
  ) {
    return "ERROR";
  }
  return hasError ? "ERROR" : "DONE";
}

function parseToolParams(rawParams: unknown): {
  parsedArgs: Record<string, unknown> | null;
  toolArgs: string | undefined;
} {
  if (rawParams === undefined || rawParams === null) {
    return { parsedArgs: null, toolArgs: undefined };
  }
  if (typeof rawParams === "string") {
    try {
      const parsed = JSON.parse(rawParams);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { parsedArgs: parsed as Record<string, unknown>, toolArgs: normalizePayload(parsed) };
      }
      return { parsedArgs: null, toolArgs: normalizePayload(parsed) };
    } catch {
      return { parsedArgs: null, toolArgs: normalizePayload(rawParams) };
    }
  }
  if (typeof rawParams === "object" && !Array.isArray(rawParams)) {
    return { parsedArgs: rawParams as Record<string, unknown>, toolArgs: normalizePayload(rawParams) };
  }
  return { parsedArgs: null, toolArgs: normalizePayload(rawParams) };
}

export function parseCursorComposer(composerId: string, composerState: any): SessionData | null {
  if (!Array.isArray(composerState?.conversation)) {
    return null;
  }

  const conversation = composerState.conversation;
  const turns: TurnData[] = [];
  const allSteps: StepData[] = [];
  const chunks: ChunkData[] = [];
  const filesTouchedSet = new Set<string>();

  let turnCounter = 0;
  let stepIndexCounter = 0;
  const defaultCreatedAt = safeTimestamp(composerState.createdAt, Date.now());

  for (let i = 0; i < conversation.length; i++) {
    const msg = conversation[i];
    if (!isUserBubble(msg)) continue;

    turnCounter += 1;
    const userText = cleanUserRequest(typeof msg.text === "string" ? msg.text : "");
    const createdAt = safeTimestamp(msg.createdAt, defaultCreatedAt);
    const inputTokens = estimateTokensFromText(userText);

    const turnSteps: StepData[] = [];
    turnSteps.push({
      stepIndex: stepIndexCounter++,
      turnIndex: turnCounter,
      stepOrder: 1,
      category: "user",
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      content: userText,
      inputTokens,
      tokenSource: "estimated",
      createdAt,
      isUndone: false,
    });

    const assistantResponses: string[] = [];
    const thinkingBlocks: string[] = [];
    let stepOrderCounter = 2;

    while (i + 1 < conversation.length && isAiBubble(conversation[i + 1])) {
      i += 1;
      const aiMsg = conversation[i];
      const bubbleText = typeof aiMsg.text === "string" ? aiMsg.text : "";
      const bubbleThinking =
        typeof aiMsg.thinking === "string"
          ? aiMsg.thinking
          : typeof aiMsg.thinking?.text === "string"
            ? aiMsg.thinking.text
            : undefined;
      const bubbleCreatedAt = safeTimestamp(aiMsg.createdAt, createdAt);

      if (bubbleText) {
        assistantResponses.push(bubbleText);
      }
      if (bubbleThinking) {
        thinkingBlocks.push(bubbleThinking);
      }

      if (bubbleText.trim() || bubbleThinking?.trim()) {
        turnSteps.push({
          stepIndex: stepIndexCounter++,
          turnIndex: turnCounter,
          stepOrder: stepOrderCounter++,
          category: "agent",
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          status: "DONE",
          content: bubbleText || undefined,
          thinking: bubbleThinking || undefined,
          outputTokens: estimateTokensFromText(bubbleText),
          thinkingTokens: estimateTokensFromText(bubbleThinking),
          tokenSource: "estimated",
          createdAt: bubbleCreatedAt,
          isUndone: false,
        });
      }

      if (aiMsg.toolFormerData) {
        const toolData = aiMsg.toolFormerData;
        const toolName = typeof toolData.name === "string" && toolData.name ? toolData.name : "tool";
        const isCommand = toolName === "execute_command" || toolName === "run_command";
        const kind = isCommand ? "command" : "mcp";
        const hasError = Boolean(toolData.error);
        const status = mapCursorToolStatus(toolData.status, hasError);
        const toolResult = normalizePayload(toolData.result ?? toolData.error);
        const { parsedArgs, toolArgs } = parseToolParams(toolData.params);

        let filePath: string | undefined;
        if (parsedArgs) {
          const extracted = extractFilePathsFromCall({ name: toolName, args: parsedArgs });
          if (extracted.length > 0) {
            filePath = extracted[0];
            for (const f of extracted) {
              filesTouchedSet.add(f);
            }
          }
        }

        turnSteps.push({
          stepIndex: stepIndexCounter++,
          turnIndex: turnCounter,
          stepOrder: stepOrderCounter++,
          category: "execution",
          type: isCommand ? "COMMAND" : "MCP_TOOL",
          source: "SYSTEM",
          kind,
          status,
          toolName,
          filePath,
          toolArgs,
          toolResult,
          errorMessage: status === "ERROR" ? normalizePayload(toolData.error) : undefined,
          createdAt: bubbleCreatedAt,
          isUndone: false,
        });
      }
    }

    const assistantText = assistantResponses.join("\n").trim();
    const assistantThinking = thinkingBlocks.join("\n");
    const turnText = [userText, assistantText].filter(Boolean).join(" ").trim();
    const outputTokens = estimateTokensFromText(assistantText);
    const thinkingTokens = estimateTokensFromText(assistantThinking);

    const executionSteps = turnSteps.filter((s) => s.category === "execution");
    const toolCount = executionSteps.length;
    const errorCount = executionSteps.filter((s) => s.status === "ERROR").length;

    const turnTimestamps = turnSteps
      .map((s) => s.createdAt)
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    const durationMs =
      turnTimestamps.length >= 2 ? Math.max(0, Math.max(...turnTimestamps) - Math.min(...turnTimestamps)) : 0;

    turns.push({
      turnIndex: turnCounter,
      userPrompt: userText,
      assistantResponse: assistantText,
      turnSummary: userText.length > 120 ? userText.slice(0, 117) + "..." : userText,
      turnText,
      inputTokens,
      outputTokens,
      thinkingTokens,
      toolCount,
      errorCount,
      durationMs,
      isUndone: false,
      createdAt,
      steps: turnSteps,
    });

    allSteps.push(...turnSteps);
    chunks.push({
      stepIndex: turnSteps[0].stepIndex,
      text: `User: ${userText}\nAssistant: ${assistantText}`,
    });
  }

  const firstPrompt = turns[0]?.userPrompt || "";
  const secondPrompt = turns[1]?.userPrompt || "";
  const title = getComposerTitle(composerId, composerState, firstPrompt);

  const projectPath =
    typeof composerState.workspacePath === "string" ? normalizeFileUriOrPath(composerState.workspacePath) : null;

  const totalTurns = turns.length;
  const totalSteps = allSteps.length;
  const totalTokens = turns.reduce(
    (sum, t) => sum + (t.inputTokens || 0) + (t.outputTokens || 0) + (t.thinkingTokens || 0),
    0,
  );

  const stepTimestamps = allSteps
    .map((s) => s.createdAt)
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  const lastActiveAt = stepTimestamps.length > 0 ? Math.max(...stepTimestamps) : defaultCreatedAt;

  return {
    id: composerId,
    adapter: "cursor",
    title,
    projectPath,
    createdAt: defaultCreatedAt,
    lastActiveAt,
    totalTurns,
    totalSteps,
    totalTokens,
    firstPrompt,
    secondPrompt,
    artifacts: [],
    filesTouched: Array.from(filesTouchedSet),
    turns,
    steps: allSteps,
    chunks,
    lifecycle: {
      status: "completed",
      hasTurnCompletion: true,
    },
  };
}
