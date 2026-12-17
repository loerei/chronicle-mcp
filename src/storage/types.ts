import type {
  ArtifactDescriptor,
  ChunkData,
  SessionData,
  SessionRelationshipResult,
  StepData,
  ToolUsageReport,
  ToolUsageStatsOptions,
  TurnData,
} from "../adapters/types.js";

export type { OpenDatabaseOptions } from "./pragmas.js";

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

export interface SessionEmbeddings {
  summary?: number[];
  chunks: Map<number, number[]>; // maps stepIndex -> chunkVector
}

export type StepCategory = "conversation_steps" | "tool_calls" | "tool_results" | "thinking" | "system_events";

export type StepSortMode = "time_old_to_new" | "time_new_to_old" | "category";

export interface QueryOptions {
  sessionId?: string;
  parentId?: string | null;
  adapter?: string;
  projectPath?: string;
  scope?: "workspace" | "all";
  stepIndex?: number;
  startStep?: number;
  endStep?: number;
  stepQuery?: string;
  stepType?: string;
  stepStatus?: string;
  includeSteps?: boolean;
  includeUndone?: boolean;
  limit?: number;
  toolName?: string | string[];
  serverName?: string;
  excludeContent?: boolean;
  timeRange?: string; // Format: "start:end"
  sortBy?: "created" | "active";
  conversationStepsOnly?: boolean;
  reverseSteps?: boolean;
  startConversationStep?: number;
  endConversationStep?: number;
  includeToolResults?: boolean;
  categories?: StepCategory[];
  category?: "user" | "agent" | "execution" | "system";
  kind?: "mcp" | "command" | "native" | "subagent" | null;
  filePath?: string;
  status?: string;
  sort?: StepSortMode;
}

export interface QueryResult {
  sessions: SessionData[];
  steps: StepData[];
  chunks: ChunkData[];
}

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

export interface HistoryStore {
  saveSession(session: SessionData, turns?: TurnData[], steps?: StepData[]): void;
  getSession(id: string): SessionData | null;
  listSessions(options?: ListSessionsOptions): SessionData[];
  getTurns(sessionId: string, options?: GetTurnsOptions): TurnData[];
  getSteps(sessionId: string, options?: GetStepsOptions): StepData[];
  getStepsForTurns(sessionId: string, turnIndices: number[], options?: GetStepsOptions): Map<number, StepData[]>;
  getSubtreeSessionIds(sessionId: string): string[];
  getSessionRelationship(
    sessionId: string,
    maxDepth?: number,
    includeAncestors?: boolean,
    includeMandate?: boolean,
  ): SessionRelationshipResult | null;
  getArtifactDescriptors(sessionId: string, includeSubtree?: boolean, artifactName?: string): ArtifactDescriptor[];
  getArtifacts(sessionId: string, includeSubtree?: boolean, artifactName?: string): string[];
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

  /** Transitional compatibility shim */
  save(session: SessionData, embeddings?: SessionEmbeddings): void;
  /** Transitional compatibility shim */
  query(options: QueryOptions): QueryResult;
  /** Transitional compatibility shim */
  search(
    queryVector: number[],
    limit: number,
    options?: { projectPath?: string; scope?: "workspace" | "all" },
  ): SearchResult[];
}
