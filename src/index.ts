#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ADAPTERS } from "./adapters/index.js";
import type { SessionData } from "./adapters/types.js";
import { type AppConfig, loadConfig } from "./config.js";
import { closeStore, getStore } from "./db.js";
import { type EmbeddingClient, getEmbeddingClient } from "./embeddings.js";
import { getErrorMessage, isEnoentError, logger } from "./logger.js";
import type { ProgressReporter } from "./progress.js";
import {
  syncHistory as runSyncHistory,
  type SyncResult,
  syncSingleSession as syncSingleSessionWithClient,
} from "./sync.js";
import { registerAnalyticsAndSyncTools } from "./tools/analyticsAndSyncTools.js";
import {
  type ChronicleServerDeps,
  createResourceWrapper,
  createToolContext,
  createToolWrapper,
} from "./tools/register.js";
import { CHRONICLE_INSTRUCTIONS, registerChronicleResources } from "./tools/resources.js";
import { registerSearchAndStepTools } from "./tools/searchAndStepTools.js";
import { registerSessionTools } from "./tools/sessionTools.js";

export { handleChronicleGuide } from "./guide.js";
export { handleOutputWrite } from "./output.js";
export { formatRelationshipTreeMarkdown } from "./presentation.js";
export type { ChronicleServerDeps };

let activeConfig: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (activeConfig === null) {
    activeConfig = loadConfig();
  }
  return activeConfig;
}

export function setConfig(config: AppConfig): void {
  activeConfig = Object.freeze({ ...config });
}

export function resetConfig(): void {
  activeConfig = null;
}

export function isAutoSyncEnabled(config: AppConfig = getConfig()): boolean {
  return config.autoSync;
}

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const raw = fs.readFileSync(pkgUrl, "utf-8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "1.0.0";
  } catch (e: unknown) {
    logger.warn("config.package_version_error", `Failed to read package.json version: ${getErrorMessage(e)}`, {
      error: e,
    });
    return "1.0.0";
  }
}

export async function syncSingleSession(
  s: SessionData,
  store: Parameters<typeof syncSingleSessionWithClient>[1],
  embeddingClient?: EmbeddingClient,
): Promise<boolean> {
  return syncSingleSessionWithClient(s, store, embeddingClient ?? getEmbeddingClient());
}

export async function syncHistory(
  force: boolean = false,
  reporter?: ProgressReporter,
  options?: { isAutoSync?: boolean; signal?: AbortSignal; config?: AppConfig },
): Promise<SyncResult> {
  const config = options?.config ?? getConfig();
  const isAutoSync = options?.isAutoSync ?? false;
  const onProgress = reporter
    ? (e: { current: number; total: number; detail?: string }) => reporter.update(e.current, e.total, e.detail ?? "")
    : undefined;
  try {
    reporter?.start(0, "Scanning...");
    const res = await runSyncHistory(
      {
        store: getStore(),
        adapters: ADAPTERS,
        embeddingClient: getEmbeddingClient(),
      },
      {
        force,
        forceFullSync: config.forceFullSync,
        disableStatCache: config.disableStatCache,
        isAutoSync,
        cooldownMs: isAutoSync ? config.autoSyncCooldownMs : 0,
        signal: options?.signal,
        onProgress,
      },
    );
    if (!res.cancelled && !res.skippedDueToCooldown) {
      reporter?.finish("Sync completed!");
    }
    return res;
  } finally {
    reporter?.stop();
  }
}

export function createChronicleServer(config: AppConfig, deps: ChronicleServerDeps = {}): McpServer {
  const mcpServer = new McpServer(
    {
      name: "chronicle-mcp",
      version: readPackageVersion(),
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions: CHRONICLE_INSTRUCTIONS,
    },
  );

  const ctx = createToolContext(config, deps);
  const wrapTool = createToolWrapper(ctx);
  const wrapResource = createResourceWrapper(ctx);
  const closeStoreFn = deps.closeStore ?? closeStore;

  registerSessionTools(mcpServer, ctx, wrapTool);
  registerSearchAndStepTools(mcpServer, ctx, wrapTool);
  registerAnalyticsAndSyncTools(mcpServer, ctx, wrapTool);
  registerChronicleResources(mcpServer, ctx, wrapResource);

  mcpServer.server.onclose = () => {
    try {
      closeStoreFn();
    } catch (e: unknown) {
      logger.error("shutdown.close_store_error", `Error closing store on server close: ${getErrorMessage(e)}`, {
        error: e,
        includeStack: true,
      });
    }
  };

  return mcpServer;
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  const modulePath = fileURLToPath(import.meta.url);
  const entryPath = path.resolve(process.argv[1]);
  if (modulePath === entryPath || modulePath.replace(/\.js$/, ".ts") === entryPath) {
    return true;
  }
  try {
    const realModule = fs.realpathSync(modulePath);
    const realEntry = fs.realpathSync(entryPath);
    return realModule === realEntry || realModule.replace(/\.js$/, ".ts") === realEntry;
  } catch (e: unknown) {
    if (!isEnoentError(e)) {
      logger.warn("io.realpath_error", `Failed to resolve entry path: ${getErrorMessage(e)}`, { error: e });
    }
    return false;
  }
}

if (isExecutedDirectly()) {
  const bootConfig = loadConfig();
  setConfig(bootConfig);

  const safeCloseStore = () => {
    try {
      closeStore();
    } catch (e: unknown) {
      logger.error("shutdown.close_store_error", `Error closing store during shutdown: ${getErrorMessage(e)}`, {
        error: e,
        includeStack: true,
      });
    }
  };
  let exiting = false;
  const exitProcess = (exitCode: number) => {
    if (exiting) return;
    exiting = true;
    safeCloseStore();
    process.exit(exitCode);
  };
  process.once("SIGINT", () => exitProcess(130));
  process.once("SIGTERM", () => exitProcess(0));
  process.stdin.once("end", () => safeCloseStore());
  process.once("beforeExit", () => safeCloseStore());

  const startupSyncPromise = syncHistory(false, undefined, { config: bootConfig }).catch((e: unknown): undefined => {
    logger.error("sync.initial_error", `Initial sync failed: ${getErrorMessage(e)}`, {
      error: e,
      includeStack: true,
    });
    return undefined;
  });

  const mcpServer = createChronicleServer(bootConfig, {
    closeStore: safeCloseStore,
    startupSyncPromise,
  });

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  transport.onclose = () => safeCloseStore();
  logger.info("server.started", "Unified History Server running on stdio transport.");
}
