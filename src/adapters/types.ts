export const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export type ToolErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_TIME_RANGE"
  | "SESSION_NOT_FOUND"
  | "INVALID_SESSION_PREFIX"
  | "AMBIGUOUS_SESSION_ID"
  | "NO_ACTIVE_PROJECT"
  | "INVALID_OUTPUT_PATH"
  | "PATH_BLOCKED"
  | "IO_ERROR"
  | "EMBEDDING_UNAVAILABLE"
  | "SYNC_FAILED"
  | "STORE_ERROR";

export class ToolDomainError extends Error {
  readonly code: ToolErrorCode;
  constructor(code: ToolErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ToolDomainError";
    this.code = code;
  }
}

export type ToolWarningCode =
  | "EMBEDDING_FALLBACK_TO_KEYWORD"
  | "TRANSCRIPT_BUDGET_TRUNCATED"
  | "FIELD_TRUNCATED"
  | "MISSING_SESSIONS_SKIPPED"
  | "MIXED_TOKEN_SOURCES"
  | "ARTIFACT_SKIPPED"
  | "SYNC_SKIPPED_COOLDOWN"
  | "SYNC_CANCELLED"
  | "SYNC_PARTIAL_FAILURE"
  | "DELIVERY_UNVERIFIED";

export interface SessionData {
  id: string;
  adapter: string;
  title: string;
  role?: string;
  projectPath?: string | null;
  createdAt: number;
  lastActiveAt?: number;
  parentId?: string | null;
  rootId?: string | null;
  depth?: number;
  totalTurns?: number;
  totalSteps?: number;
  totalTokens?: number;
  errorCount?: number;
  artifacts?: string[];
  filesTouched?: string[];
  firstPrompt: string;
  metadata?: Record<string, any>;
  logMtime?: number;
  logSize?: number;
  lifecycle?: SessionLifecycle;
  turns?: TurnData[];

  /** Transitional property for legacy module compatibility during S1 */
  secondPrompt?: any;
  /** Transitional property for legacy module compatibility during S1 */
  chunks?: any;
  /** Transitional property for legacy module compatibility during S1 */
  steps?: StepData[];
  /** Transitional property for legacy module compatibility during S1 */
  subagentIds?: string[];
}

export interface TurnData {
  turnIndex: number;
  userPrompt: string;
  assistantResponse: string;
  turnSummary?: string;
  turnText?: string;
  turnVector?: Float32Array | number[];
  embeddingModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  toolCount?: number;
  errorCount?: number;
  durationMs?: number;
  isUndone?: boolean;
  createdAt?: number;
  steps?: StepData[];
}

export interface BaseStepFields {
  stepIndex: number;
  turnIndex?: number;
  stepOrder?: number;
  status: string;
  createdAt?: number;
  isUndone?: boolean;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextTokens?: number;
  thinkingTokens?: number;
  outputTokens?: number;
  tokenSource?: "exact" | "estimated";
  // Transitional fields kept until Epic 04 removes legacy tools
  type?: unknown;
  source?: unknown;
  toolCalls?: unknown;
}

export type StepData =
  | (BaseStepFields & { category: "user"; content?: string })
  | (BaseStepFields & { category: "agent"; content?: string; thinking?: string })
  | (BaseStepFields & {
      category: "execution";
      kind?: "mcp" | "command" | "native" | "subagent" | null;
      toolName?: string;
      serverName?: string;
      filePath?: string;
      exitCode?: number;
      errorMessage?: string;
      toolArgs?: string; // stringified JSON
      toolResult?: string; // stringified JSON or text
      toolDurationMs?: number;
      subagentSessionId?: string;
    })
  | (BaseStepFields & { category: "system"; content?: string })
  | (BaseStepFields & {
      category?: undefined;
      kind?: "mcp" | "command" | "native" | "subagent" | null;
      content?: string;
      thinking?: string;
      toolName?: string;
      serverName?: string;
      filePath?: string;
      exitCode?: number;
      errorMessage?: string;
      toolArgs?: string; // stringified JSON
      toolResult?: string; // stringified JSON or text
      toolDurationMs?: number;
      subagentSessionId?: string;
    });

/** Transitional interface for legacy chunk compatibility during S1 */
export interface ChunkData {
  stepIndex: number;
  text: string;
}

export type TranscriptComponentDetailLevel = "compact" | "full" | "summary";

export interface GranularDetailLevel {
  dialogue?: TranscriptComponentDetailLevel;
  executions?: TranscriptComponentDetailLevel;
  thinking?: TranscriptComponentDetailLevel;
  system?: TranscriptComponentDetailLevel;
}

export type TranscriptDetailLevel = TranscriptComponentDetailLevel | GranularDetailLevel;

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
  include?: Array<"dialogue" | "thinking" | "executions" | "system_events">;
  filePath?: string;
  toolFilter?: ToolFilterOptions;
  includeSubtree?: boolean;
  maxResultChars?: number;
  query?: string;
  includeUndone?: boolean;
  order?: "chronological" | "reverse_chronological";
  limit?: number;
  output?: string;

  /** Transitional property for legacy query compatibility */
  startStep?: number;
  /** Transitional property for legacy query compatibility */
  endStep?: number;
}

export interface SearchHistoryResult {
  sessionId: string;
  turnIndex: number;
  title: string;
  role?: string;
  projectPath?: string | null;
  score: number;
  matchedUserPrompt?: string;
  matchedAssistantSnippet?: string;
  createdAt: number;
  conversationLink: string;
}

export interface GetSessionArtifactsOptions {
  sessionId: string;
  artifactName?: string;
  includeSubtree?: boolean;
  output?: string;
}

export type SessionLifecycle =
  | { status: "completed"; hasTurnCompletion: true; lastStepIndex?: number; lastToolExecuted?: string }
  | {
      status: "interrupted_mid_turn" | "in_flight" | "orphaned";
      hasTurnCompletion: false;
      lastStepIndex?: number;
      lastToolExecuted?: string;
    };

export interface SessionInboxItem {
  id: string;
  sender?: string;
  timestamp?: string;
  content?: string;
}

export interface SessionInbox {
  pendingCount: number;
  undelivered: SessionInboxItem[];
}

export interface SessionRelationshipNode {
  id: string;
  adapter: string;
  title: string;
  role?: string;
  projectPath?: string | null;
  createdAt: number;
  lastActiveAt?: number;
  parentId?: string | null;
  rootId?: string | null;
  depth?: number;
  totalTurns?: number;
  mandate?: string;
  artifacts?: string[];
  children?: SessionRelationshipNode[];
  lifecycle?: SessionLifecycle;
  inbox?: SessionInbox;
}

export interface SessionRelationshipResult {
  sessionId: string;
  rootSessionId: string;
  parent: SessionRelationshipNode | null;
  ancestors: SessionRelationshipNode[];
  current: SessionRelationshipNode;
  children: SessionRelationshipNode[];
  siblings: SessionRelationshipNode[];
}

export interface DiscoverSessionsOptions {
  onProgress?: (event: { current: number; total: number; detail?: string }) => void;
  signal?: AbortSignal;
  cachedStats?: Map<string, { logMtime: number; logSize: number }>;
  force?: boolean;
}

export interface HistoryAdapter {
  name: string;
  discoverSessions(options?: DiscoverSessionsOptions): Promise<SessionData[]>;
  getInbox?(sessionId: string): SessionInbox;
  checkMessageDelivery?(
    recipientId: string,
    messageId?: string,
    senderId?: string,
  ): { isDelivered: boolean; pendingCount: number };
  discoverArtifacts?(sessionId: string): string[];
  formatSessionUri?(sessionId: string): string;
  getSessionArtifactDir?(sessionId: string): string | null;
  getArtifactBaseDir?(): string;
}

export interface SessionBenchmarkMetrics {
  sessionId: string;
  title: string;
  totalTurns?: number;
  totalSteps: number;
  toolCallsCount: number;
  durationMs: number | null;
  cumulativeInputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheHitRate: number;
  estimatedCostSavings: number;
  peakContextSize: number;
  currentContextSize: number;
  checkpointsCount: number;
  estimatedOutputTokens: number;
  errorStepsCount: number;
  hasDetailedSteps: boolean;
  adapter?: string;
  role?: string;
  projectPath?: string | null;
  tokenSource?: "exact" | "estimated" | "mixed" | "none";
  cacheWriteTokens?: number;
  thinkingTokens?: number;
  undoneStepCount?: number;
  checkpointStepIndices?: number[];
  topTools?: PerToolStat[];
}

export interface ArtifactDescriptor {
  sessionId: string;
  filename: string;
}

export interface PerToolStat {
  serverName: string;
  toolName: string;
  totalCalls: number;
  errorCount: number;
  successCount: number;
  pendingCount: number;
  failureRate: number;
  avgDurationMs: number;
  maxDurationMs: number | null;
  distinctSessions: number;
}

export interface ThrashingTool {
  sessionId: string;
  turnIndex: number;
  serverName: string;
  toolName: string;
  consecutiveFailures: number;
  sampleError?: string;
}

export interface ToolUsageReport {
  summary: {
    totalTools: number;
    totalCalls: number;
    totalErrors: number;
    overallFailureRate: number;
  };
  tools: PerToolStat[];
  thrashingTools: ThrashingTool[];
}
