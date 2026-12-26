import type {
  ArtifactDescriptor,
  SessionData,
  SessionInbox,
  SessionLifecycle,
  SessionRelationshipResult,
  StepData,
  ToolUsageReport,
  TurnData,
} from "../adapters/types.js";
import type { TimeRangeBounds } from "./filters.js";
import type { OpenDatabaseOptions } from "./pragmas.js";
import type { VectorIndexMode } from "./vector-index.js";

export type { OpenDatabaseOptions };

export interface SqliteHistoryStoreOptions extends OpenDatabaseOptions {
  sq8Threshold?: number;
}

export interface ListSessionsOptions {
  sessionIds?: string[];
  projectPath?: string;
  scope?: "workspace" | "all";
  adapter?: string;
  parentId?: string;
  rootId?: string;
  onlySubagents?: boolean;
  lifecycleStatus?: SessionLifecycle["status"];
  filePath?: string;
  role?: string;
  hasErrors?: boolean;
  timeField?: "active" | "created";
  timeRange?: string | TimeRangeBounds;
  limit?: number;
  offset?: number;
  sortBy?: "active" | "created" | "tokens" | "turns" | "steps" | "errors";
}

export interface ListSessionsResult {
  sessions: SessionData[];
  totalCount: number;
  hasMore: boolean;
  missingSessionIds?: string[];
}

export interface ListProjectsOptions {
  adapter?: string;
  projectPath?: string;
  scope?: "workspace" | "all";
  timeRange?: string | TimeRangeBounds;
  limit?: number;
  offset?: number;
  sortBy?: "active" | "sessions" | "tokens" | "errors" | "path";
}

export interface ProjectSummary {
  projectPath: string | null;
  isActiveProject: boolean;
  sessionCount: number;
  errorSessionCount: number;
  totalTurns: number;
  totalTokens: number;
  lastActiveAt: number;
  adapters: string[];
}

export interface ToolUsageStatsOptions {
  sessionIds?: string[];
  includeSubtree?: boolean;
  adapter?: string;
  serverName?: string;
  toolName?: string;
  minCalls?: number;
  thrashThreshold?: number;
  onlyThrashing?: boolean;
  topN?: number;
  sortBy?: "calls" | "errors" | "failureRate" | "avgDuration" | "maxDuration";
  maxDurationMs?: number | null;
  limit?: number;
  projectPath?: string;
  scope?: "workspace" | "all";
  timeRange?: string | TimeRangeBounds;
}

export interface SessionIdCandidate {
  id: string;
  title: string;
  adapter: string;
  lastActiveAt: number;
}

export interface SessionIdResolution {
  status: "exact" | "prefix" | "ambiguous" | "not_found" | "invalid_prefix";
  id?: string;
  candidates?: SessionIdCandidate[];
}

export interface IndexHealth {
  activeProjectPath: string | null;
  totalSessions: number;
  sessionsByAdapter: Record<string, number>;
  sessionsByLifecycle: Record<string, number>;
  activeTurns: number;
  embeddedTurns: number;
  embeddingCoveragePct: number;
  embeddingModels: Record<string, number>;
  vectorIndexMode: VectorIndexMode;
}

export type StepPayloadColumn = "content" | "thinking" | "toolArgs" | "toolResult";

export interface StepFilterOptions {
  category?: "user" | "agent" | "execution" | "system";
  kind?: "mcp" | "command" | "native" | "subagent";
  type?: string;
  status?: "DONE" | "ERROR" | "PENDING";
  toolName?: string | string[];
  serverName?: string;
  filePath?: string;
  exitCode?: number;
  nonZeroExitOnly?: boolean;
  minDurationMs?: number;
  subagentSessionId?: string;
  timeRange?: string | TimeRangeBounds;
  includeUndone?: boolean;
}

export type QueryStepRow = StepData & { sessionId: string };

export interface QueryStepsOptions extends StepFilterOptions {
  sessionIds?: string[];
  includeSubtree?: boolean;
  sessionLimit?: number;
  adapter?: string;
  projectPath?: string;
  scope?: "workspace" | "all";
  turnIndex?: number;
  startTurn?: number;
  endTurn?: number;
  stepIndex?: number;
  startStep?: number;
  endStep?: number;
  includePayloads?: boolean;
  payloadColumns?: readonly StepPayloadColumn[];
  groupBy?: "none" | "file" | "tool" | "session" | "status";
  sortBy?: "timeDesc" | "timeAsc" | "durationDesc";
  limit?: number;
  offset?: number;
}

export interface QueryStepsGroup {
  key: string;
  count: number;
  errorCount: number;
}

export interface QueryStepsResult {
  steps: QueryStepRow[];
  groups?: QueryStepsGroup[];
  totalCount: number;
  hasMore: boolean;
  missingSessionIds?: string[];
}

export interface GetTurnsOptions {
  turnIndex?: number;
  startTurn?: number;
  endTurn?: number;
  lastTurns?: number;
  includeUndone?: boolean;
  order?: "chronological" | "reverse_chronological";
  limit?: number;
}

export interface GetStepsOptions extends StepFilterOptions {
  turnIndex?: number;
  stepIndex?: number;
  startStep?: number;
  endStep?: number;
  includePayloads?: boolean;
  payloadColumns?: readonly StepPayloadColumn[];
  limit?: number;
}

export interface VectorSearchResult {
  turnId: number;
  sessionId: string;
  turnIndex: number;
  title: string;
  role?: string;
  projectPath?: string | null;
  similarity: number;
  userPrompt: string;
  assistantSnippet: string;
  createdAt: number;
}

export interface FTSSearchResult {
  turnId: number;
  sessionId: string;
  turnIndex: number;
  title: string;
  role?: string;
  projectPath?: string | null;
  rank: number;
  userPrompt: string;
  assistantSnippet: string;
  createdAt: number;
}

export interface HydratedTurnRow {
  turnId: number;
  sessionId: string;
  turnIndex: number;
  userPrompt: string;
  assistantResponse: string;
  toolCount: number;
  errorCount: number;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  adapter: string | null;
  parentId: string | null;
  rootId: string | null;
  lifecycle: string | null;
}

export type StepCategory = "conversation_steps" | "tool_calls" | "tool_results" | "thinking" | "system_events";

export type StepSortMode = "time_old_to_new" | "time_new_to_old" | "category";

export interface SearchResult {
  sessionId: string;
  adapter: string;
  title: string;
  projectPath?: string | null;
  stepIndex: number | null;
  chunkText: string;
  similarity: number;
}

export interface SearchHistoryFilter {
  adapter?: string;
  sessionId?: string;
  rootId?: string;
  onlyRoot?: boolean;
  role?: string;
  hasErrors?: boolean;
  onlySubagents?: boolean;
  onlyUserPrompts?: boolean;
  timeRange?: string | TimeRangeBounds;
}

export type VectorInput = Float32Array | Buffer | number[];

export interface TurnEmbeddingMeta {
  turnIndex: number;
  isUndone: boolean;
  textHash: string;
  model: string;
  vector: Float32Array;
}

export function turnEmbeddingKey(turnIndex: number, isUndone: boolean): string {
  return `${turnIndex}:${isUndone ? 1 : 0}`;
}

export interface SessionSaveBatchItem {
  session: SessionData;
  turns?: TurnData[];
  steps?: StepData[];
}

export interface GetSessionRelationshipOptions {
  maxDepth?: number;
  includeAncestors?: boolean;
  includeMandate?: boolean;
  inboxProvider?: (sessionId: string, adapter: string) => SessionInbox | undefined;
}

export interface HistoryStore {
  saveSession(session: SessionData, turns?: TurnData[], steps?: StepData[]): void;
  saveSessions(items: readonly SessionSaveBatchItem[]): void;
  resolveSessionIdDetailed(id: string): SessionIdResolution;
  getSession(id: string): SessionData | null;
  listSessions(options?: ListSessionsOptions): SessionData[];
  listSessionsWithCount(options?: ListSessionsOptions): ListSessionsResult;
  listProjects(options?: ListProjectsOptions): ProjectSummary[];
  getIndexHealth(): IndexHealth;
  getTurns(sessionId: string, options?: GetTurnsOptions): TurnData[];
  getTurnEmbeddingsMeta(sessionId: string): Map<string, TurnEmbeddingMeta>;
  getSteps(sessionId: string, options?: GetStepsOptions): StepData[];
  getStepsForTurns(sessionId: string, turnIndices: number[], options?: GetStepsOptions): Map<number, StepData[]>;
  querySteps(options?: QueryStepsOptions): QueryStepsResult;
  getSubtreeSessionIds(sessionId: string): string[];
  getSessionRelationship(sessionId: string, options?: GetSessionRelationshipOptions): SessionRelationshipResult | null;
  getArtifactDescriptors(sessionId: string, includeSubtree?: boolean, artifactName?: string): ArtifactDescriptor[];
  getToolUsageStats(options?: ToolUsageStatsOptions): ToolUsageReport;
  getSessionLogStats(): Map<string, { logMtime: number; logSize: number }>;
  getTurnsByIds(ids: readonly number[]): Map<number, HydratedTurnRow>;
  searchTurnsVector(
    queryVector: VectorInput,
    limit: number,
    options?: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
      hydrateFullText?: boolean;
    },
  ): VectorSearchResult[];
  searchTurnsFTS(
    queryText: string,
    limit: number,
    options?: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
      hydrateFullText?: boolean;
    },
  ): FTSSearchResult[];
  getActiveProjectPath(): string | undefined;
  close(): void;
}
