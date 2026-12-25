import type { ReadResourceTemplateCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Variables } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { ADAPTERS } from "../adapters/index.js";
import { type HistoryAdapter, ToolDomainError, type ToolErrorCode } from "../adapters/types.js";
import type { AppConfig } from "../config.js";
import { getStore } from "../db.js";
import { type EmbeddingClient, getEmbeddingClient } from "../embeddings.js";
import { getErrorMessage, logger } from "../logger.js";
import { type ProgressNotify, ProgressReporter } from "../progress.js";
import type { HistoryStore } from "../storage/types.js";
import { syncHistory as runSyncHistory, type SyncResult } from "../sync.js";
import { formatErrorEnvelope } from "./contracts.js";

export type ToolExtraLike = {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total: number;
      message?: string;
    };
  }) => Promise<void>;
};

export interface ChronicleServerDeps {
  store?: HistoryStore;
  adapters?: readonly HistoryAdapter[];
  embeddingClient?: EmbeddingClient;
  syncRunner?: typeof runSyncHistory;
  closeStore?: () => void;
  startupSyncPromise?: Promise<SyncResult | undefined>;
}

export interface ToolContext {
  readonly config: AppConfig;
  readonly store: HistoryStore;
  readonly adapters: readonly HistoryAdapter[];
  readonly embeddingClient: EmbeddingClient;
  readonly syncRunner: typeof runSyncHistory;
  runScopedSync(
    force: boolean,
    reporter: ProgressReporter,
    options: { isAutoSync: boolean; signal?: AbortSignal },
  ): Promise<SyncResult>;
  waitForStartupSync(): Promise<void>;
}

export interface WrapToolOptions {
  skipAutoSync?: boolean;
  skipStartupWait?: boolean;
}

export type WrapTool = <TArgs>(
  name: string,
  handler: (args: TArgs, reporter: ProgressReporter, signal?: AbortSignal) => Promise<CallToolResult>,
  options?: WrapToolOptions,
) => (args: TArgs, extra: ToolExtraLike) => Promise<CallToolResult>;

export type WrapResource = {
  (
    name: string,
    handler: (uri: URL, extra: ToolExtraLike) => Promise<ReadResourceResult>,
    options?: WrapToolOptions,
  ): (uri: URL, extra: ToolExtraLike) => Promise<ReadResourceResult>;
  (
    name: string,
    handler: (uri: URL, variables: Variables, extra: ToolExtraLike) => Promise<ReadResourceResult>,
    options?: WrapToolOptions,
  ): ReadResourceTemplateCallback;
};

function createProgressReporter(extra: ToolExtraLike): ProgressReporter {
  const progressToken = extra._meta?.progressToken;
  let progressNotify: ProgressNotify | null = null;
  if (progressToken !== undefined && typeof extra.sendNotification === "function") {
    const sendNotification = extra.sendNotification;
    progressNotify = (progress, total, message) =>
      sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          total: total ?? 1.0,
          message,
        },
      });
  }
  return new ProgressReporter(progressNotify, { label: "Syncing" });
}

function mapErrorCode(err: unknown): ToolErrorCode {
  if (err instanceof ToolDomainError) {
    return err.code;
  }
  if (err instanceof RangeError) {
    return "INVALID_ARGUMENT";
  }
  return "STORE_ERROR";
}

export function createToolContext(config: AppConfig, deps: ChronicleServerDeps = {}): ToolContext {
  const syncRunner = deps.syncRunner ?? runSyncHistory;
  const adapters: readonly HistoryAdapter[] = deps.adapters ?? ADAPTERS;

  const waitForStartupSync = async (): Promise<void> => {
    if (!deps.startupSyncPromise) return;
    try {
      await deps.startupSyncPromise;
    } catch (e: unknown) {
      logger.error("sync.startup_wait_error", `Startup sync failed before tool execution: ${getErrorMessage(e)}`, {
        error: e,
        includeStack: true,
      });
    }
  };

  const runScopedSync = async (
    force: boolean,
    reporter: ProgressReporter,
    options: { isAutoSync: boolean; signal?: AbortSignal },
  ): Promise<SyncResult> => {
    const onProgress = (e: { current: number; total: number; detail?: string }) =>
      reporter.update(e.current, e.total, e.detail ?? "");
    try {
      reporter.start(0, "Scanning...");
      const res = await syncRunner(
        {
          store: deps.store ?? getStore(),
          adapters,
          embeddingClient: deps.embeddingClient ?? getEmbeddingClient(),
        },
        {
          force,
          forceFullSync: config.forceFullSync,
          disableStatCache: config.disableStatCache,
          isAutoSync: options.isAutoSync,
          cooldownMs: options.isAutoSync ? config.autoSyncCooldownMs : 0,
          signal: options.signal,
          onProgress,
        },
      );
      if (!res.cancelled && !res.skippedDueToCooldown) {
        reporter.finish("Sync completed!");
      }
      return res;
    } finally {
      reporter.stop();
    }
  };

  return {
    config,
    get store(): HistoryStore {
      return deps.store ?? getStore();
    },
    adapters,
    get embeddingClient(): EmbeddingClient {
      return deps.embeddingClient ?? getEmbeddingClient();
    },
    syncRunner,
    runScopedSync,
    waitForStartupSync,
  };
}

export function createToolWrapper(ctx: ToolContext): WrapTool {
  return <TArgs>(
    name: string,
    handler: (args: TArgs, reporter: ProgressReporter, signal?: AbortSignal) => Promise<CallToolResult>,
    options?: WrapToolOptions,
  ) => {
    return async (args: TArgs, extra: ToolExtraLike): Promise<CallToolResult> => {
      const reporter = createProgressReporter(extra);
      try {
        if (!options?.skipStartupWait) {
          await ctx.waitForStartupSync();
        }
        if (ctx.config.autoSync && !options?.skipAutoSync) {
          await ctx.runScopedSync(false, reporter, { isAutoSync: true, signal: extra.signal });
        }
        return await handler(args, reporter, extra.signal);
      } catch (e: unknown) {
        const msg = getErrorMessage(e);
        const code = mapErrorCode(e);
        logger.error("tool.error", `Tool "${name}" failed: ${msg}`, {
          tool: name,
          code,
          error: e,
          includeStack: true,
        });
        return formatErrorEnvelope(code, msg);
      }
    };
  };
}

export function createResourceWrapper(ctx: ToolContext): WrapResource {
  function wrap(
    name: string,
    handler: (uri: URL, extra: ToolExtraLike) => Promise<ReadResourceResult>,
    options?: WrapToolOptions,
  ): (uri: URL, extra: ToolExtraLike) => Promise<ReadResourceResult>;
  function wrap(
    name: string,
    handler: (uri: URL, variables: Variables, extra: ToolExtraLike) => Promise<ReadResourceResult>,
    options?: WrapToolOptions,
  ): ReadResourceTemplateCallback;
  function wrap(
    name: string,
    handler:
      | ((uri: URL, extra: ToolExtraLike) => Promise<ReadResourceResult>)
      | ((uri: URL, variables: Variables, extra: ToolExtraLike) => Promise<ReadResourceResult>),
    options?: WrapToolOptions,
  ): ((uri: URL, extra: ToolExtraLike) => Promise<ReadResourceResult>) | ReadResourceTemplateCallback {
    return async (
      uri: URL,
      variablesOrExtra: Variables | ToolExtraLike,
      maybeExtra?: ToolExtraLike,
    ): Promise<ReadResourceResult> => {
      try {
        if (!options?.skipStartupWait) {
          await ctx.waitForStartupSync();
        }
        if (maybeExtra !== undefined) {
          return await (
            handler as (uri: URL, variables: Variables, extra: ToolExtraLike) => Promise<ReadResourceResult>
          )(uri, variablesOrExtra as Variables, maybeExtra);
        }
        return await (handler as (uri: URL, extra: ToolExtraLike) => Promise<ReadResourceResult>)(
          uri,
          variablesOrExtra as ToolExtraLike,
        );
      } catch (e: unknown) {
        const msg = getErrorMessage(e);
        const code = mapErrorCode(e);
        logger.error("resource.error", `Resource "${name}" failed: ${msg}`, {
          tool: `resource:${name}`,
          code,
          error: e,
          includeStack: true,
        });
        throw new ToolDomainError(code, msg, { cause: e });
      }
    };
  }
  return wrap;
}
