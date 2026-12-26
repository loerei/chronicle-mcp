import os from "node:os";
import path from "node:path";
import { SqliteHistoryStore } from "./storage/SqliteHistoryStore.js";
import type { HistoryStore } from "./storage/types.js";

export { parseTimeRange, resolveTimeRange, sanitizeFts5Query, type TimeRangeBounds } from "./storage/filters.js";
export { computeTurnTextHash, initDatabaseSchema } from "./storage/migrations.js";
export { SqliteHistoryStore } from "./storage/SqliteHistoryStore.js";
export {
  type FTSSearchResult,
  type GetSessionRelationshipOptions,
  type GetStepsOptions,
  type GetTurnsOptions,
  type HistoryStore,
  type ListSessionsOptions,
  type OpenDatabaseOptions,
  type SearchHistoryFilter,
  type SearchResult,
  type SessionSaveBatchItem,
  type SqliteHistoryStoreOptions,
  type StepCategory,
  type StepSortMode,
  type ToolUsageStatsOptions,
  type TurnEmbeddingMeta,
  turnEmbeddingKey,
  type VectorInput,
  type VectorSearchResult,
} from "./storage/types.js";

function getDefaultDbPath(): string {
  return path.join(os.homedir(), ".config", "chronicle-mcp", "history.db");
}

let storeInstance: HistoryStore | null = null;

export function setStore(store: HistoryStore): void {
  storeInstance = store;
}

export function getStore(): HistoryStore {
  if (storeInstance) {
    return storeInstance;
  }
  storeInstance = new SqliteHistoryStore(getDefaultDbPath());
  return storeInstance;
}

export function closeStore(): void {
  if (!storeInstance) return;
  const current = storeInstance;
  storeInstance = null;
  current.close();
}
