import type {
  ArtifactDescriptor,
  SessionData,
  SessionInbox,
  SessionRelationshipResult,
  StepData,
  ToolUsageReport,
  ToolUsageStatsOptions,
  TurnData,
} from "../adapters/types.js";

import type { OpenDatabaseOptions } from "./pragmas.js";

export type { OpenDatabaseOptions };

export interface SqliteHistoryStoreOptions extends OpenDatabaseOptions {
  sq8Threshold?: number;
}

export interface ListSessionsOptions {
  projectPath?: string;
  scope?: "workspace" | "all";
  adapter?: string;
  parentId?: string;
  role?: string;
  hasErrors?: boolean;
  timeRange?: string; // "start:end" epoch ms
  limit?: number;
  offset?: number;
  sortBy?: "active" | "created";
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

export interface GetStepsOptions {
  turnIndex?: number;
  stepIndex?: number;
  category?: "user" | "agent" | "execution" | "system";
  kind?: "mcp" | "command" | "native" | "subagent";
  status?: "DONE" | "ERROR" | "PENDING";
  toolName?: string | string[];
  serverName?: string;
  filePath?: string;
  includeUndone?: boolean;
  includePayloads?: boolean;
  limit?: number;
}

export interface VectorSearchResult {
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
  role?: string;
  hasErrors?: boolean;
  onlySubagents?: boolean;
  onlyUserPrompts?: boolean;
  timeRange?: string; // "start:end"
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
  getSession(id: string): SessionData | null;
  listSessions(options?: ListSessionsOptions): SessionData[];
  getTurns(sessionId: string, options?: GetTurnsOptions): TurnData[];
  getTurnEmbeddingsMeta(sessionId: string): Map<string, TurnEmbeddingMeta>;
  getSteps(sessionId: string, options?: GetStepsOptions): StepData[];
  getStepsForTurns(sessionId: string, turnIndices: number[], options?: GetStepsOptions): Map<number, StepData[]>;
  getSubtreeSessionIds(sessionId: string): string[];
  getSessionRelationship(sessionId: string, options?: GetSessionRelationshipOptions): SessionRelationshipResult | null;
  getArtifactDescriptors(sessionId: string, includeSubtree?: boolean, artifactName?: string): ArtifactDescriptor[];
  getToolUsageStats(options?: ToolUsageStatsOptions): ToolUsageReport;
  getSessionLogStats(): Map<string, { logMtime: number; logSize: number }>;
  searchTurnsVector(
    queryVector: VectorInput,
    limit: number,
    options?: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
    },
  ): VectorSearchResult[];
  searchTurnsFTS(
    queryText: string,
    limit: number,
    options?: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
    },
  ): FTSSearchResult[];
  getActiveProjectPath(): string | undefined;
  close(): void;
}
