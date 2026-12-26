import fs from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { getErrorMessage, logger } from "./logger.js";

export const DEFAULT_AUTO_SYNC_COOLDOWN_MS = 5000;

export interface AppConfig {
  readonly autoSync: boolean;
  readonly autoSyncCooldownMs: number;
  readonly dbPath?: string;
  readonly forceFullSync: boolean;
  readonly disableStatCache: boolean;
  readonly exportDir?: string;
  readonly enableGuideTool: boolean;
}

const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);
const FALSE_VALUES = new Set(["false", "0", "no", "off"]);

const envBooleanSchema = z
  .string()
  .optional()
  .transform((val, ctx): boolean => {
    if (val === undefined || val.trim() === "") {
      return false;
    }
    const normalized = val.trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) {
      return true;
    }
    if (FALSE_VALUES.has(normalized)) {
      return false;
    }
    ctx.addIssue({
      code: "custom",
      message: `Invalid boolean value "${val}". Expected one of: true, false, 1, 0, yes, no, on, off.`,
    });
    return z.NEVER;
  });

const envCooldownMsSchema = z
  .string()
  .optional()
  .transform((val, ctx): number => {
    if (val === undefined || val.trim() === "") {
      return DEFAULT_AUTO_SYNC_COOLDOWN_MS;
    }
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid CHRONICLE_AUTO_SYNC_COOLDOWN_MS value "${val}". Expected a non-negative integer.`,
      });
      return z.NEVER;
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid CHRONICLE_AUTO_SYNC_COOLDOWN_MS value "${val}". Expected a safe non-negative integer.`,
      });
      return z.NEVER;
    }
    return parsed;
  });

const envOptionalPathSchema = z
  .string()
  .optional()
  .transform((val, ctx): string | undefined => {
    if (val === undefined || val.trim() === "") {
      return undefined;
    }
    if (val.includes("\0")) {
      ctx.addIssue({
        code: "custom",
        message: "Path configuration must not contain null bytes.",
      });
      return z.NEVER;
    }
    return val.trim();
  });

const envSchema = z.object({
  CHRONICLE_AUTO_SYNC: envBooleanSchema,
  CHRONICLE_AUTO_SYNC_COOLDOWN_MS: envCooldownMsSchema,
  CHRONICLE_DB_PATH: envOptionalPathSchema,
  CHRONICLE_FORCE_FULL_SYNC: envBooleanSchema,
  CHRONICLE_DISABLE_STAT_CACHE: envBooleanSchema,
  CHRONICLE_EXPORT_DIR: envOptionalPathSchema,
  CHRONICLE_ENABLE_GUIDE_TOOL: envBooleanSchema,
});

export function loadConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): AppConfig {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "auto-sync": { type: "boolean" },
      "guide-tool": { type: "boolean" },
    },
    strict: false,
  });

  const parsedEnv = envSchema.safeParse({
    CHRONICLE_AUTO_SYNC: env.CHRONICLE_AUTO_SYNC,
    CHRONICLE_AUTO_SYNC_COOLDOWN_MS: env.CHRONICLE_AUTO_SYNC_COOLDOWN_MS,
    CHRONICLE_DB_PATH: env.CHRONICLE_DB_PATH,
    CHRONICLE_FORCE_FULL_SYNC: env.CHRONICLE_FORCE_FULL_SYNC,
    CHRONICLE_DISABLE_STAT_CACHE: env.CHRONICLE_DISABLE_STAT_CACHE,
    CHRONICLE_EXPORT_DIR: env.CHRONICLE_EXPORT_DIR,
    CHRONICLE_ENABLE_GUIDE_TOOL: env.CHRONICLE_ENABLE_GUIDE_TOOL,
  });

  if (!parsedEnv.success) {
    const details = parsedEnv.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid Chronicle MCP configuration: ${details}`);
  }

  const cliAutoSync = typeof values["auto-sync"] === "boolean" ? values["auto-sync"] : undefined;
  const cliGuideTool = typeof values["guide-tool"] === "boolean" ? values["guide-tool"] : undefined;

  const config: AppConfig = {
    autoSync: cliAutoSync ?? parsedEnv.data.CHRONICLE_AUTO_SYNC,
    autoSyncCooldownMs: parsedEnv.data.CHRONICLE_AUTO_SYNC_COOLDOWN_MS,
    dbPath: parsedEnv.data.CHRONICLE_DB_PATH,
    forceFullSync: parsedEnv.data.CHRONICLE_FORCE_FULL_SYNC,
    disableStatCache: parsedEnv.data.CHRONICLE_DISABLE_STAT_CACHE,
    exportDir: parsedEnv.data.CHRONICLE_EXPORT_DIR,
    enableGuideTool: cliGuideTool ?? parsedEnv.data.CHRONICLE_ENABLE_GUIDE_TOOL,
  };

  return Object.freeze(config);
}

export function readPackageVersion(): string {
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
