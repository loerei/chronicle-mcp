import type { HistoryAdapter, SessionData, TurnData } from "./adapters/types.js";
import { DEFAULT_AUTO_SYNC_COOLDOWN_MS } from "./config.js";
import { computeTurnTextHash } from "./db.js";
import { DEFAULT_EMBEDDING_MODEL, type EmbeddingClient } from "./embeddings.js";
import { getErrorMessage, logger } from "./logger.js";
import {
  type HistoryStore,
  type SessionSaveBatchItem,
  type TurnEmbeddingMeta,
  turnEmbeddingKey,
} from "./storage/types.js";

export const PERSIST_BATCH_SIZE = 25;
export { DEFAULT_AUTO_SYNC_COOLDOWN_MS };

export interface SyncDependencies {
  store: HistoryStore;
  adapters: readonly HistoryAdapter[];
  embeddingClient: EmbeddingClient;
  now?: () => number; // defaults to () => performance.now()
}

export interface SyncOptions {
  force?: boolean;
  forceFullSync?: boolean;
  disableStatCache?: boolean;
  isAutoSync?: boolean; // true only for --auto-sync / CHRONICLE_AUTO_SYNC tool pre-hooks
  cooldownMs?: number; // default: 5000 when isAutoSync is true; 0 for explicit sync_history
  signal?: AbortSignal;
  onProgress?: (event: { current: number; total: number; detail?: string }) => void;
}

export interface SyncResult {
  scannedCount: number;
  indexedCount: number;
  unchangedCount: number;
  failedCount: number;
  skippedDueToCooldown: boolean;
  cancelled: boolean;
}

type SyncStoreSubset = Pick<HistoryStore, "saveSession" | "getSession" | "getTurns" | "getSteps"> &
  Partial<Pick<HistoryStore, "getTurnEmbeddingsMeta">>;

interface PrepareResult {
  item?: SessionSaveBatchItem;
  failed: boolean;
  unchanged: boolean;
  cancelled?: boolean;
}

let activeSync: { promise: Promise<SyncResult>; isForce: boolean } | null = null;
let lastAutoSyncMs: number | null = null;

export function resetSyncState(): void {
  activeSync = null;
  lastAutoSyncMs = null;
}

function makeCancelledResult(scannedCount = 0, indexedCount = 0, unchangedCount = 0, failedCount = 0): SyncResult {
  return {
    scannedCount,
    indexedCount,
    unchangedCount,
    failedCount,
    skippedDueToCooldown: false,
    cancelled: true,
  };
}

async function ensureTurnVectors(
  session: SessionData,
  turns: TurnData[],
  store: SyncStoreSubset,
  embeddingClient?: EmbeddingClient,
  signal?: AbortSignal,
): Promise<{ failed: boolean; cancelled: boolean }> {
  if (!embeddingClient || turns.length === 0) {
    return { failed: false, cancelled: false };
  }

  const expectedModel = embeddingClient.modelName?.trim() || DEFAULT_EMBEDDING_MODEL;
  const existingMeta: Map<string, TurnEmbeddingMeta> =
    typeof store.getTurnEmbeddingsMeta === "function" ? store.getTurnEmbeddingsMeta(session.id) : new Map();

  const toEmbed: TurnData[] = [];
  const turnTexts: string[] = [];

  for (const turn of turns) {
    if (turn.turnVector && turn.turnVector.length > 0) {
      turn.embeddingModel = turn.embeddingModel?.trim() || expectedModel;
      continue;
    }

    const userPrompt = turn.userPrompt ?? "";
    const assistantResponse = turn.assistantResponse ?? null;
    const textHash = computeTurnTextHash(userPrompt, assistantResponse);
    const cachedMeta = existingMeta.get(turnEmbeddingKey(turn.turnIndex, Boolean(turn.isUndone)));

    if (cachedMeta && cachedMeta.textHash === textHash && cachedMeta.model === expectedModel) {
      turn.turnVector = cachedMeta.vector;
      turn.embeddingModel = expectedModel;
      continue;
    }

    toEmbed.push(turn);
    turnTexts.push(turn.turnText || userPrompt);
  }

  if (toEmbed.length === 0) {
    return { failed: false, cancelled: false };
  }

  if (signal?.aborted) {
    return { failed: false, cancelled: true };
  }

  try {
    const vectors = await embeddingClient.embed(turnTexts);
    if (signal?.aborted) {
      return { failed: false, cancelled: true };
    }
    if (!Array.isArray(vectors) || vectors.length !== toEmbed.length) {
      throw new Error(
        `Embedding count mismatch for session ${session.id}: expected ${toEmbed.length}, got ${Array.isArray(vectors) ? vectors.length : "non-array"}`,
      );
    }
    for (let idx = 0; idx < toEmbed.length; idx++) {
      const vec = vectors[idx];
      if (!vec || vec.length === 0) {
        throw new Error(`Empty embedding vector returned for session ${session.id} at index ${idx}`);
      }
      toEmbed[idx].turnVector = vec instanceof Float32Array ? vec : Float32Array.from(vec);
      toEmbed[idx].embeddingModel = expectedModel;
    }
    return { failed: false, cancelled: false };
  } catch (e: unknown) {
    logger.error("sync.embedding_error", `Embedding error for session ${session.id}: ${getErrorMessage(e)}`, {
      entityId: session.id,
      error: e,
    });
    // Clear stat-cache metadata so the next incremental sync retries vectorization cleanly.
    session.logMtime = undefined;
    session.logSize = undefined;
    return { failed: true, cancelled: false };
  }
}

export async function prepareSessionForSave(
  session: SessionData,
  store: SyncStoreSubset,
  embeddingClient?: EmbeddingClient,
  options?: { signal?: AbortSignal },
): Promise<PrepareResult> {
  const turns = session.turns ?? [];
  const steps = session.steps ?? [];

  // 1. Top-Level Stat Fast-Path
  if (session.logMtime !== undefined) {
    const vecResult = await ensureTurnVectors(session, turns, store, embeddingClient, options?.signal);
    if (vecResult.cancelled) {
      return { failed: false, unchanged: false, cancelled: true };
    }
    return {
      item: { session, turns, steps },
      failed: vecResult.failed,
      unchanged: false,
    };
  }

  // 2. Legacy / Non-Stat Fallback Path (e.g. CursorAdapter, synthetic test sessions)
  if (turns.length > 0) {
    const existingSession = store.getSession(session.id);
    if (existingSession) {
      const existingTurns = store.getTurns(session.id, { includeUndone: true });
      const existingSteps = store.getSteps(session.id, { includeUndone: true, includePayloads: false });

      const turnsCountChanged = turns.length !== existingTurns.length;
      const stepsCountChanged = steps.length !== existingSteps.length;
      const promptChanged = existingSession.firstPrompt !== session.firstPrompt;
      const titleChanged = existingSession.title !== session.title;
      const lifecycleChanged =
        (existingSession.lifecycle?.status ?? "completed") !== (session.lifecycle?.status ?? "completed");

      if (!turnsCountChanged && !stepsCountChanged && !promptChanged && !titleChanged && !lifecycleChanged) {
        return { failed: false, unchanged: true };
      }
    }

    const vecResult = await ensureTurnVectors(session, turns, store, embeddingClient, options?.signal);
    if (vecResult.cancelled) {
      return { failed: false, unchanged: false, cancelled: true };
    }
    return {
      item: { session, turns, steps },
      failed: vecResult.failed,
      unchanged: false,
    };
  }

  // 3. Fallback for zero-turn non-stat sessions
  const existingSession = store.getSession(session.id);
  if (existingSession) {
    const existingChunkIndices = new Set((existingSession.chunks || []).map((c: { stepIndex: number }) => c.stepIndex));
    const existingSteps = store.getSteps(session.id, { includeUndone: true, includePayloads: false });
    const existingStepIndices = new Set(existingSteps.map((step) => step.stepIndex));

    const newChunks = (session.chunks || []).filter(
      (c: { stepIndex: number }) => !existingChunkIndices.has(c.stepIndex),
    );
    const newSteps = steps.filter((step) => !existingStepIndices.has(step.stepIndex));

    const stepsCountChanged = steps.length !== existingSteps.length;
    const promptChanged = existingSession.firstPrompt !== session.firstPrompt;
    const titleChanged = existingSession.title !== session.title;

    if (newChunks.length === 0 && newSteps.length === 0 && !titleChanged && !stepsCountChanged && !promptChanged) {
      return { failed: false, unchanged: true };
    }
  }

  return {
    item: { session, turns: [], steps },
    failed: false,
    unchanged: false,
  };
}

export async function syncSingleSession(
  session: SessionData,
  store: SyncStoreSubset,
  embeddingClient?: EmbeddingClient,
): Promise<boolean> {
  const prepared = await prepareSessionForSave(session, store, embeddingClient);
  if (prepared.unchanged || prepared.cancelled || !prepared.item) {
    return false;
  }

  try {
    store.saveSession(prepared.item.session, prepared.item.turns, prepared.item.steps);
    return true;
  } catch (e: unknown) {
    logger.error("sync.persist_error", `Failed to persist session ${session.id}: ${getErrorMessage(e)}`, {
      entityId: session.id,
      error: e,
    });
    return false;
  }
}

export async function syncHistory(deps: SyncDependencies, options?: SyncOptions): Promise<SyncResult> {
  const nowFn = deps.now ?? (() => performance.now());
  const isForceFull = Boolean(options?.force) || Boolean(options?.forceFullSync) || Boolean(options?.disableStatCache);

  if (options?.signal?.aborted) {
    return makeCancelledResult();
  }

  while (activeSync !== null) {
    if (!isForceFull || activeSync.isForce) {
      return activeSync.promise;
    }
    await activeSync.promise.catch(() => undefined);
    if (options?.signal?.aborted) {
      return makeCancelledResult();
    }
  }

  const run = (async (): Promise<SyncResult> => {
    const isAutoSync = options?.isAutoSync === true;
    const cooldownMs = options?.cooldownMs ?? (isAutoSync ? DEFAULT_AUTO_SYNC_COOLDOWN_MS : 0);

    if (isAutoSync && !isForceFull && cooldownMs > 0 && lastAutoSyncMs !== null) {
      const elapsed = nowFn() - lastAutoSyncMs;
      if (elapsed < cooldownMs) {
        return {
          scannedCount: 0,
          indexedCount: 0,
          unchangedCount: 0,
          failedCount: 0,
          skippedDueToCooldown: true,
          cancelled: false,
        };
      }
    }

    const startTime = nowFn();
    logger.info("sync.start", `Syncing history from registered adapters...${isForceFull ? " (force full sync)" : ""}`);

    let cachedStats: Map<string, { logMtime: number; logSize: number }> | undefined;
    if (!isForceFull) {
      try {
        cachedStats = deps.store.getSessionLogStats();
      } catch (e: unknown) {
        logger.warn("sync.stat_cache_error", `Failed to retrieve cached session log stats: ${getErrorMessage(e)}`, {
          error: e,
        });
      }
    }

    let scannedCount = 0;
    let indexedCount = 0;
    let unchangedCount = 0;
    let failedCount = 0;
    let processedCount = 0;
    const pendingBatch: SessionSaveBatchItem[] = [];

    const flushBatch = (detail?: string): void => {
      if (pendingBatch.length === 0) return;
      const batch = pendingBatch.splice(0, pendingBatch.length);
      try {
        deps.store.saveSessions(batch);
        indexedCount += batch.length;
      } catch (batchErr: unknown) {
        logger.warn(
          "sync.batch_persist_fallback",
          `Batch save of ${batch.length} sessions failed; falling back to per-session writes: ${getErrorMessage(batchErr)}`,
          { error: batchErr },
        );
        for (const item of batch) {
          try {
            deps.store.saveSession(item.session, item.turns, item.steps);
            indexedCount += 1;
          } catch (itemErr: unknown) {
            failedCount += 1;
            logger.error(
              "sync.persist_error",
              `Failed to persist session ${item.session.id}: ${getErrorMessage(itemErr)}`,
              { entityId: item.session.id, error: itemErr },
            );
          }
        }
      }
      options?.onProgress?.({
        current: processedCount,
        total: Math.max(scannedCount, processedCount, 1),
        detail: detail ?? `Indexed ${indexedCount} sessions`,
      });
    };

    for (const adapter of deps.adapters) {
      if (options?.signal?.aborted) {
        flushBatch("Flushing before cancel");
        return makeCancelledResult(scannedCount, indexedCount, unchangedCount, failedCount);
      }

      try {
        const sessions = await adapter.discoverSessions({
          cachedStats,
          force: isForceFull,
          signal: options?.signal,
          onProgress: options?.onProgress,
        });

        if (options?.signal?.aborted) {
          return makeCancelledResult(scannedCount, indexedCount, unchangedCount, failedCount);
        }

        scannedCount += sessions.length;
        const adapterIndexedStart = indexedCount;
        const adapterPendingStart = pendingBatch.length;

        for (const session of sessions) {
          if (options?.signal?.aborted) {
            flushBatch("Flushing before cancel");
            return makeCancelledResult(scannedCount, indexedCount, unchangedCount, failedCount);
          }

          const prepared = await prepareSessionForSave(session, deps.store, deps.embeddingClient, {
            signal: options?.signal,
          });
          processedCount += 1;

          if (prepared.cancelled || options?.signal?.aborted) {
            flushBatch("Flushing before cancel");
            return makeCancelledResult(scannedCount, indexedCount, unchangedCount, failedCount);
          }

          if (prepared.failed) {
            failedCount += 1;
          }

          if (prepared.unchanged || !prepared.item) {
            unchangedCount += 1;
            continue;
          }

          pendingBatch.push(prepared.item);
          if (pendingBatch.length >= PERSIST_BATCH_SIZE) {
            flushBatch(`Persisted batch (${processedCount}/${scannedCount})`);
          }
        }

        if (pendingBatch.length > 0) {
          flushBatch(`Persisted ${adapter.name} sessions`);
        }

        const adapterIndexed = indexedCount - adapterIndexedStart + (pendingBatch.length - adapterPendingStart);
        if (adapterIndexed > 0) {
          logger.info(
            "sync.adapter_indexed",
            `Indexed ${adapterIndexed} new/updated sessions from adapter "${adapter.name}".`,
            { entityId: adapter.name },
          );
        }
      } catch (e: unknown) {
        failedCount += 1;
        logger.error("sync.adapter_error", `Adapter "${adapter.name}" failed: ${getErrorMessage(e)}`, {
          entityId: adapter.name,
          error: e,
        });
      }
    }

    if (options?.signal?.aborted) {
      return makeCancelledResult(scannedCount, indexedCount, unchangedCount, failedCount);
    }

    lastAutoSyncMs = nowFn();
    const durationMs = Math.round(nowFn() - startTime);
    logger.info(
      "sync.complete",
      `Sync completed in ${durationMs}ms (scanned: ${scannedCount}, indexed: ${indexedCount}, unchanged: ${unchangedCount}, failed: ${failedCount})`,
    );

    return {
      scannedCount,
      indexedCount,
      unchangedCount,
      failedCount,
      skippedDueToCooldown: false,
      cancelled: false,
    };
  })();

  activeSync = { promise: run, isForce: isForceFull };
  try {
    return await run;
  } finally {
    if (activeSync?.promise === run) {
      activeSync = null;
    }
  }
}
