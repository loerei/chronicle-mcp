import {
  type SessionBenchmarkMetrics,
  type SessionData,
  type StepData,
  ToolDomainError,
  type ToolUsageReport,
  type ToolWarningCode,
  type TurnData,
} from "../adapters/types.js";
import { estimateTokensFromText } from "../adapters/utils.js";
import { getStore, type HistoryStore, type ToolUsageStatsOptions } from "../db.js";
import { computeCostSavingsPercent, projectFields } from "../presentation.js";

export interface StepAnalysis {
  minCreatedAt: number;
  maxCreatedAt: number;
  errorStepsCount: number;
  toolCallsCount: number;
  stepContextTokens: number[];
  stepOutputTokens: number[];
  stepThinkingTokens: number[];
}

export interface CachingMetrics {
  cumulativeInputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  estimatedOutputTokens: number;
  lastModelCallIndex: number;
  peakContextSize: number;
  currentContextSize: number;
  checkpointsCount: number;
  checkpointStepIndices: number[];
  cacheWriteTokens: number;
  thinkingTokens: number;
}

export interface BenchmarkEngineDeps {
  store?: HistoryStore;
}

export interface ComputeBenchmarksGroup {
  name: string;
  sessionIds: string[];
}

export interface ComputeBenchmarksOptions {
  sessionIds?: string[];
  groups?: ComputeBenchmarksGroup[];
  includeSubtree?: boolean;
  includeToolBreakdown?: boolean;
  topTools?: number | null;
  fields?: readonly string[] | string;
  format?: "markdown" | "json";
  onSessionSteps?: (sessionId: string, steps: StepData[], analysis?: StepAnalysis) => void;
}

export interface SessionBenchmarksResponse {
  metrics: SessionBenchmarkMetrics[];
  missingSessionIds: string[];
  warnings: Array<{ code: ToolWarningCode; message: string }>;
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

export function analyzeSteps(steps: StepData[]): StepAnalysis {
  let minCreatedAt = Infinity;
  let maxCreatedAt = -Infinity;
  let errorStepsCount = 0;
  let toolCallsCount = 0;
  const stepContextTokens: number[] = [];
  const stepOutputTokens: number[] = [];
  const stepThinkingTokens: number[] = [];

  for (const step of steps) {
    if (typeof step.createdAt === "number" && Number.isFinite(step.createdAt)) {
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
    let outputText = "";
    if (step.category === "user") {
      contextText = step.content || "";
    } else if (step.category === "agent") {
      contextText = (step.content || "") + "\n" + (step.thinking || "");
      outputText = contextText;
    } else if (step.category === "execution") {
      const callText = [step.toolName || "", step.serverName || "", step.filePath || "", step.toolArgs || ""]
        .filter(Boolean)
        .join(" ");
      contextText = [callText, step.toolResult || "", step.errorMessage || ""].filter(Boolean).join(" ");
      outputText = callText;
    } else if (step.category === "system") {
      contextText = step.content || "";
    } else {
      // Legacy structure
      const contentStr = step.content || "";
      const thinkingLegacy = step.thinking || "";
      const toolCallsStr = typeof step.toolCalls === "string" ? step.toolCalls : "";
      const toolArgsStr = typeof step.toolArgs === "string" ? step.toolArgs : "";
      contextText = [contentStr, thinkingLegacy, toolCallsStr, toolArgsStr].filter(Boolean).join(" ");
      outputText = contextText;
    }

    const thinkingStr = step.category === "agent" || step.category === undefined ? step.thinking || "" : "";
    stepContextTokens.push(contextText ? estimateTokensFromText(contextText) : 0);
    stepOutputTokens.push(outputText ? estimateTokensFromText(outputText) : 0);
    stepThinkingTokens.push(thinkingStr ? estimateTokensFromText(thinkingStr) : 0);
  }

  return {
    minCreatedAt,
    maxCreatedAt,
    errorStepsCount,
    toolCallsCount,
    stepContextTokens,
    stepOutputTokens,
    stepThinkingTokens,
  };
}

export function sumTokens(tokens: number[], start: number, end: number): number {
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
    (step.content.startsWith("{{ CHECKPOINT") || step.content.startsWith("# Resuming from a compaction"))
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
    // or a parallel tool call sharing the same stepIndex, they belong to the same model call.
    if (index > 0) {
      const prev = steps[index - 1];
      if (prev.category === "agent") return false;
      if (prev.category === "execution" && prev.stepIndex === step.stepIndex) return false;
    }
    return true;
  }
  return false;
}

export function simulateCaching(
  steps: StepData[],
  stepContextTokens: number[],
  stepOutputTokens: number[],
): CachingMetrics {
  let cumulativeInputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let estimatedOutputTokens = 0;
  let peakContextSize = 0;
  let lastModelCallIndex = -1;
  let runningContextTokens = 0;
  let prevCallContextTokens = 0;
  let hasCallSinceCheckpoint = false;
  let checkpointsCount = 0;
  const checkpointStepIndices: number[] = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (isCheckpointStep(step)) {
      runningContextTokens = stepContextTokens[i] || 0;
      prevCallContextTokens = 0;
      hasCallSinceCheckpoint = false;
      checkpointsCount++;
      checkpointStepIndices.push(step.stepIndex ?? i);
      continue;
    }

    if (!isPlannerModelCall(step, i, steps)) {
      runningContextTokens += stepContextTokens[i] || 0;
      // Parallel execution steps still emit toolArgs as part of the model's output.
      if (step.category === "execution") {
        estimatedOutputTokens += stepOutputTokens[i];
      }
      continue;
    }

    // Read runningContextTokens BEFORE adding step i (matches exclusive prefix sum).
    const currentContextTokens = runningContextTokens;

    cumulativeInputTokens += currentContextTokens;
    if (currentContextTokens > peakContextSize) {
      peakContextSize = currentContextTokens;
    }

    let hit = 0;
    let miss = 0;

    if (!hasCallSinceCheckpoint) {
      miss = currentContextTokens;
    } else {
      hit = Math.min(prevCallContextTokens, currentContextTokens);
      miss = Math.max(0, currentContextTokens - prevCallContextTokens);
    }

    cacheHitTokens += hit;
    cacheMissTokens += miss;
    estimatedOutputTokens += stepOutputTokens[i];

    runningContextTokens += stepContextTokens[i] || 0;
    prevCallContextTokens = runningContextTokens;
    hasCallSinceCheckpoint = true;
    lastModelCallIndex = i;
  }

  const currentContextSize = runningContextTokens;

  return {
    cumulativeInputTokens,
    cacheHitTokens,
    cacheMissTokens,
    estimatedOutputTokens,
    lastModelCallIndex,
    peakContextSize,
    currentContextSize,
    checkpointsCount,
    checkpointStepIndices,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
  };
}

function getQualifyingExactSteps(steps: StepData[]): StepData[] {
  return steps.filter(
    (s) =>
      s.tokenSource === "exact" &&
      (s.contextTokens !== undefined ||
        s.inputTokens !== undefined ||
        s.cacheReadTokens !== undefined ||
        s.cacheWriteTokens !== undefined),
  );
}

function computeExactUsageMetrics(steps: StepData[], exactSteps: StepData[]): CachingMetrics {
  let cumulativeInputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let estimatedOutputTokens = 0;
  let cacheWriteTokens = 0;
  let thinkingTokens = 0;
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
    cacheWriteTokens += cacheWrite;
    thinkingTokens += thinking;

    if (context > peakContextSize) {
      peakContextSize = context;
    }
    currentContextSize = context + output + thinking;
  }

  if (currentContextSize > peakContextSize) {
    peakContextSize = currentContextSize;
  }

  const checkpointStepIndices: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (isCheckpointStep(steps[i])) {
      checkpointStepIndices.push(steps[i].stepIndex ?? i);
    }
  }

  return {
    cumulativeInputTokens,
    cacheHitTokens,
    cacheMissTokens,
    estimatedOutputTokens,
    lastModelCallIndex: exactSteps.length - 1,
    peakContextSize,
    currentContextSize,
    checkpointsCount: checkpointStepIndices.length,
    checkpointStepIndices,
    cacheWriteTokens,
    thinkingTokens,
  };
}

interface ComputedSingleResult {
  metrics: SessionBenchmarkMetrics;
  analysis?: StepAnalysis;
  hasExactSteps: boolean;
}

function computeSingleSessionMetrics(sessionId: string, session: SessionData, steps: StepData[]): ComputedSingleResult {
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
  let checkpointStepIndices: number[] = [];
  let estimatedOutputTokens = 0;
  let cacheWriteTokens = 0;
  let thinkingTokens = 0;
  let errorStepsCount = 0;
  let tokenSource: "exact" | "estimated" | "mixed" | "none" = "none";
  let exactStepCount = 0;
  let estimatedStepCount = 0;
  let analysis: StepAnalysis | undefined;
  let hasExactSteps = false;

  if (hasDetailedSteps) {
    analysis = analyzeSteps(steps);
    errorStepsCount = analysis.errorStepsCount;
    toolCallsCount = analysis.toolCallsCount;
    const { stepContextTokens, stepOutputTokens } = analysis;

    const exactSteps = getQualifyingExactSteps(steps);
    const explicitEstimatedCount = steps.filter((s) => s.tokenSource === "estimated").length;
    hasExactSteps = exactSteps.length > 0;

    if (exactSteps.length > 0) {
      exactStepCount = exactSteps.length;
      estimatedStepCount = explicitEstimatedCount;
      tokenSource = explicitEstimatedCount > 0 ? "mixed" : "exact";
    } else {
      exactStepCount = 0;
      estimatedStepCount = steps.length;
      tokenSource = "estimated";
    }

    const cache =
      exactSteps.length > 0
        ? computeExactUsageMetrics(steps, exactSteps)
        : simulateCaching(steps, stepContextTokens, stepOutputTokens);
    cumulativeInputTokens = cache.cumulativeInputTokens;
    cacheHitTokens = cache.cacheHitTokens;
    cacheMissTokens = cache.cacheMissTokens;
    estimatedOutputTokens = cache.estimatedOutputTokens;
    cacheWriteTokens = cache.cacheWriteTokens;
    thinkingTokens = cache.thinkingTokens;
    peakContextSize = cache.peakContextSize;
    currentContextSize = cache.currentContextSize;
    checkpointsCount = cache.checkpointsCount;
    checkpointStepIndices = cache.checkpointStepIndices;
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
      estimatedCostSavings = computeCostSavingsPercent(cumulativeInputTokens, cacheHitTokens, cacheMissTokens);
    }

    if (analysis.minCreatedAt !== Infinity && analysis.maxCreatedAt !== -Infinity) {
      durationMs = analysis.maxCreatedAt - analysis.minCreatedAt;
    }
  } else {
    // Fallback
    const chunks = Array.isArray(session.chunks) ? session.chunks : [];
    totalSteps = chunks.length || (session.totalSteps ?? 0);
    let fullChunksText = "";
    for (const chunk of chunks) {
      fullChunksText += (chunk?.text || "") + "\n";
    }

    if (fullChunksText) {
      const total = estimateTokensFromText(fullChunksText);
      cacheMissTokens = Math.ceil(total * 0.6);
      estimatedOutputTokens = Math.ceil(total * 0.4);
      cumulativeInputTokens = cacheMissTokens;
      peakContextSize = total;
      currentContextSize = total;
      tokenSource = "estimated";
    }
  }

  return {
    analysis,
    hasExactSteps,
    metrics: {
      sessionId,
      title: session.title,
      adapter: session.adapter,
      role: session.role,
      projectPath: session.projectPath ?? null,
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
      checkpointStepIndices,
      estimatedOutputTokens,
      cacheWriteTokens,
      thinkingTokens,
      errorStepsCount,
      hasDetailedSteps,
      tokenSource,
      exactStepCount,
      estimatedStepCount,
    },
  };
}

function mergeSystemOverlay(metadataSteps: StepData[], systemSteps: StepData[]): StepData[] {
  if (systemSteps.length === 0) return metadataSteps;
  const systemByKey = new Map<string, StepData>();
  for (const sys of systemSteps) {
    systemByKey.set(`${sys.stepOrder ?? -1}:${sys.stepIndex}`, sys);
  }
  return metadataSteps.map((step) => {
    if (step.category === "system" && step.type !== "CHECKPOINT") {
      const overlaid = systemByKey.get(`${step.stepOrder ?? -1}:${step.stepIndex}`);
      if (overlaid) {
        return overlaid;
      }
    }
    return step;
  });
}

function applyTurnRollups(metrics: SessionBenchmarkMetrics, activeTurns: TurnData[], hasExactSteps: boolean): void {
  if (activeTurns.length === 0) return;

  metrics.totalTurns = activeTurns.length;
  let cumOutput = 0;
  let cumThinking = 0;
  let toolCnt = 0;
  let errCnt = 0;
  let totalDur = 0;

  for (const turn of activeTurns) {
    cumOutput += turn.outputTokens ?? 0;
    cumThinking += turn.thinkingTokens ?? 0;
    toolCnt += turn.toolCount ?? 0;
    errCnt += turn.errorCount ?? 0;
    totalDur += turn.durationMs ?? 0;
  }

  if (metrics.cumulativeInputTokens === 0) {
    let cumInput = 0;
    for (const turn of activeTurns) {
      cumInput += turn.inputTokens ?? 0;
    }
    if (cumInput > 0) {
      metrics.cumulativeInputTokens = cumInput;
      metrics.peakContextSize = cumInput;
      metrics.currentContextSize = cumInput;
      metrics.cacheHitTokens = Math.max(0, cumInput - (activeTurns[0].inputTokens ?? 0));
      metrics.cacheMissTokens = cumInput - metrics.cacheHitTokens;
      metrics.cacheHitRate = (metrics.cacheHitTokens / cumInput) * 100;
      metrics.estimatedCostSavings = computeCostSavingsPercent(
        cumInput,
        metrics.cacheHitTokens,
        metrics.cacheMissTokens,
      );
      if (metrics.tokenSource === "none") {
        metrics.tokenSource = "estimated";
      }
    }
  }

  if (cumOutput + cumThinking > 0) {
    metrics.estimatedOutputTokens = Math.max(metrics.estimatedOutputTokens, cumOutput + cumThinking);
    if (metrics.tokenSource === "none") {
      metrics.tokenSource = "estimated";
    }
  }
  if (!hasExactSteps) {
    metrics.thinkingTokens = cumThinking;
    metrics.cacheWriteTokens = 0;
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

function loadAndComputeForSession(
  store: HistoryStore,
  session: SessionData,
  onSessionSteps?: ComputeBenchmarksOptions["onSessionSteps"],
): SessionBenchmarkMetrics {
  const allTurns = store.getTurns(session.id, { includeUndone: true });
  const activeTurns = allTurns.filter((t) => !t.isUndone);
  const undoneTurnCount = allTurns.length - activeTurns.length;

  let activeSteps: StepData[];
  let undoneStepCount = 0;

  if (onSessionSteps !== undefined) {
    // Metadata-only undone count avoids decompressing undone step payloads.
    const allMetadataSteps = store.getSteps(session.id, { includeUndone: true, includePayloads: false });
    undoneStepCount = allMetadataSteps.filter((s) => s.isUndone).length;
    activeSteps = store.getSteps(session.id, { includeUndone: false });
  } else {
    const allMetadataSteps = store.getSteps(session.id, { includeUndone: true, includePayloads: false });
    const metadataSteps = allMetadataSteps.filter((s) => !s.isUndone);
    undoneStepCount = allMetadataSteps.length - metadataSteps.length;
    const exactSteps = getQualifyingExactSteps(metadataSteps);

    if (exactSteps.length > 0) {
      const hasNonCheckpointSystem = metadataSteps.some((s) => s.category === "system" && s.type !== "CHECKPOINT");
      if (!hasNonCheckpointSystem) {
        activeSteps = metadataSteps;
      } else {
        const systemSteps = store.getSteps(session.id, {
          includeUndone: false,
          category: "system",
          payloadColumns: ["content"],
        });
        activeSteps = mergeSystemOverlay(metadataSteps, systemSteps);
      }
    } else {
      activeSteps = store.getSteps(session.id, { includeUndone: false });
    }
  }

  const { metrics, analysis, hasExactSteps } = computeSingleSessionMetrics(session.id, session, activeSteps);
  metrics.undoneTurnCount = undoneTurnCount;
  metrics.undoneStepCount = undoneStepCount;
  applyTurnRollups(metrics, activeTurns, hasExactSteps);

  if (onSessionSteps !== undefined) {
    onSessionSteps(session.id, activeSteps, analysis);
  }

  return metrics;
}

function rollupSubtreeMetrics(rootSession: SessionData, items: SessionBenchmarkMetrics[]): SessionBenchmarkMetrics {
  let totalTurns = 0;
  let totalSteps = 0;
  let toolCallsCount = 0;
  let errorStepsCount = 0;
  let cumulativeInputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let estimatedOutputTokens = 0;
  let cacheWriteTokens = 0;
  let thinkingTokens = 0;
  let peakContextSize = 0;
  let currentContextSize = 0;
  let checkpointsCount = 0;
  let undoneTurnCount = 0;
  let undoneStepCount = 0;
  let exactStepCount = 0;
  let estimatedStepCount = 0;
  let durationSum = 0;
  let hasDuration = false;
  let hasDetailedSteps = false;
  const checkpointStepIndices: number[] = [];

  let hasExact = false;
  let hasEstimated = false;
  let hasMixed = false;

  for (const m of items) {
    totalTurns += m.totalTurns ?? 0;
    totalSteps += m.totalSteps;
    toolCallsCount += m.toolCallsCount;
    errorStepsCount += m.errorStepsCount;
    cumulativeInputTokens += m.cumulativeInputTokens;
    cacheHitTokens += m.cacheHitTokens;
    cacheMissTokens += m.cacheMissTokens;
    estimatedOutputTokens += m.estimatedOutputTokens;
    cacheWriteTokens += m.cacheWriteTokens ?? 0;
    thinkingTokens += m.thinkingTokens ?? 0;
    if (m.peakContextSize > peakContextSize) peakContextSize = m.peakContextSize;
    currentContextSize += m.currentContextSize;
    checkpointsCount += m.checkpointsCount;
    if (m.checkpointStepIndices) checkpointStepIndices.push(...m.checkpointStepIndices);
    undoneTurnCount += m.undoneTurnCount ?? 0;
    undoneStepCount += m.undoneStepCount ?? 0;
    exactStepCount += m.exactStepCount ?? 0;
    estimatedStepCount += m.estimatedStepCount ?? 0;
    if (m.durationMs !== null) {
      durationSum += m.durationMs;
      hasDuration = true;
    }
    if (m.hasDetailedSteps) hasDetailedSteps = true;
    if (m.tokenSource === "exact") hasExact = true;
    else if (m.tokenSource === "estimated") hasEstimated = true;
    else if (m.tokenSource === "mixed") hasMixed = true;
  }

  let tokenSource: "exact" | "estimated" | "mixed" | "none" = "none";
  if (hasMixed || (hasExact && hasEstimated)) tokenSource = "mixed";
  else if (hasExact) tokenSource = "exact";
  else if (hasEstimated) tokenSource = "estimated";

  const cacheHitRate = cumulativeInputTokens > 0 ? (cacheHitTokens / cumulativeInputTokens) * 100 : 0;
  const estimatedCostSavings = computeCostSavingsPercent(cumulativeInputTokens, cacheHitTokens, cacheMissTokens);

  return {
    sessionId: rootSession.id,
    title: rootSession.title,
    adapter: rootSession.adapter,
    role: rootSession.role,
    projectPath: rootSession.projectPath ?? null,
    totalTurns,
    totalSteps,
    toolCallsCount,
    durationMs: hasDuration ? durationSum : null,
    cumulativeInputTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheHitRate,
    estimatedCostSavings,
    peakContextSize,
    currentContextSize,
    checkpointsCount,
    checkpointStepIndices,
    estimatedOutputTokens,
    cacheWriteTokens,
    thinkingTokens,
    errorStepsCount,
    hasDetailedSteps,
    tokenSource,
    exactStepCount,
    estimatedStepCount,
    undoneTurnCount,
    undoneStepCount,
    subtreeSessionCount: items.length,
  };
}

function collectRawSessionIds(options: ComputeBenchmarksOptions): string[] {
  const raw: string[] = [];
  if (Array.isArray(options.sessionIds)) {
    raw.push(...options.sessionIds);
  }
  if (Array.isArray(options.groups)) {
    for (const g of options.groups) {
      if (Array.isArray(g.sessionIds)) {
        raw.push(...g.sessionIds);
      }
    }
  }
  return raw;
}

export async function computeSessionBenchmarks(
  options: ComputeBenchmarksOptions,
  deps?: BenchmarkEngineDeps,
): Promise<SessionBenchmarksResponse>;
export async function computeSessionBenchmarks(
  sessionIds: string[],
  deps?: BenchmarkEngineDeps,
): Promise<SessionBenchmarkMetrics[]>;
export async function computeSessionBenchmarks(
  sessionIdsOrOptions: string[] | ComputeBenchmarksOptions,
  deps?: BenchmarkEngineDeps,
): Promise<SessionBenchmarkMetrics[] | SessionBenchmarksResponse> {
  const store = deps?.store ?? getStore();
  const isLegacyArray = Array.isArray(sessionIdsOrOptions);
  const options: ComputeBenchmarksOptions = isLegacyArray ? { sessionIds: sessionIdsOrOptions } : sessionIdsOrOptions;

  const rawIds = collectRawSessionIds(options);
  const seenCanonical = new Set<string>();
  const resolvedIds: string[] = [];
  const missingSessionIds: string[] = [];
  const seenMissing = new Set<string>();

  for (const rawId of rawIds) {
    const resolution = store.resolveSessionIdDetailed(rawId);
    if (resolution.status === "ambiguous") {
      const candidates = (resolution.candidates ?? []).map((c) => `${c.id} (${c.adapter}: ${c.title})`).join(", ");
      throw new ToolDomainError(
        "AMBIGUOUS_SESSION_ID",
        `Session prefix "${rawId}" matches multiple sessions: ${candidates}`,
      );
    }
    if (resolution.status === "not_found" || resolution.status === "invalid_prefix" || !resolution.id) {
      if (!seenMissing.has(rawId)) {
        seenMissing.add(rawId);
        missingSessionIds.push(rawId);
      }
      continue;
    }
    if (!seenCanonical.has(resolution.id)) {
      seenCanonical.add(resolution.id);
      resolvedIds.push(resolution.id);
    }
  }

  const metricsList: SessionBenchmarkMetrics[] = [];
  const topToolsLimit = typeof options.topTools === "number" && options.topTools > 0 ? options.topTools : undefined;

  for (const canonicalId of resolvedIds) {
    const session = store.getSession(canonicalId);
    if (!session) {
      if (!seenMissing.has(canonicalId)) {
        seenMissing.add(canonicalId);
        missingSessionIds.push(canonicalId);
      }
      continue;
    }

    let metrics: SessionBenchmarkMetrics;
    if (options.includeSubtree === true) {
      const subtreeIds = store.getSubtreeSessionIds(canonicalId);
      const subtreeMetrics: SessionBenchmarkMetrics[] = [];
      for (const sid of subtreeIds) {
        const subSession = sid === canonicalId ? session : store.getSession(sid);
        if (!subSession) continue;
        subtreeMetrics.push(loadAndComputeForSession(store, subSession, options.onSessionSteps));
      }
      metrics =
        subtreeMetrics.length > 0
          ? rollupSubtreeMetrics(session, subtreeMetrics)
          : {
              ...loadAndComputeForSession(store, session, options.onSessionSteps),
              subtreeSessionCount: 1,
            };
    } else {
      metrics = loadAndComputeForSession(store, session, options.onSessionSteps);
    }

    if (options.includeToolBreakdown === true) {
      const report = store.getToolUsageStats({
        sessionIds: [canonicalId],
        includeSubtree: options.includeSubtree === true,
        ...(topToolsLimit !== undefined ? { topN: topToolsLimit } : {}),
      });
      metrics.topTools = report.tools;
    }

    metricsList.push(metrics);
  }

  if (isLegacyArray) {
    return metricsList;
  }

  const warnings: Array<{ code: ToolWarningCode; message: string }> = [];
  if (missingSessionIds.length > 0 && metricsList.length > 0) {
    warnings.push({
      code: "MISSING_SESSIONS_SKIPPED",
      message: `Skipped ${missingSessionIds.length} missing session(s): ${missingSessionIds.join(", ")}.`,
    });
  }

  let hasExact = false;
  let hasEstimated = false;
  let hasMixed = false;
  for (const m of metricsList) {
    if (m.tokenSource === "exact") hasExact = true;
    else if (m.tokenSource === "estimated") hasEstimated = true;
    else if (m.tokenSource === "mixed") hasMixed = true;
  }
  if (hasMixed || (hasExact && hasEstimated)) {
    warnings.push({
      code: "MIXED_TOKEN_SOURCES",
      message: "Benchmark comparison mixes exact provider-reported tokens with estimated token counts.",
    });
  }

  const finalMetrics =
    options.fields !== undefined
      ? (projectFields(metricsList, options.fields, "benchmark") as SessionBenchmarkMetrics[])
      : metricsList;

  return {
    metrics: finalMetrics,
    missingSessionIds,
    warnings,
  };
}

export async function getToolUsageStats(
  options: ToolUsageStatsOptions = {},
  deps?: BenchmarkEngineDeps,
): Promise<ToolUsageReport> {
  const store = deps?.store ?? getStore();
  return store.getToolUsageStats(options);
}
