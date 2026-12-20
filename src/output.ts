import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getArtifactDirs } from "./adapters/index.js";
import type { AppConfig } from "./config.js";
import { getErrorMessage, isEnoentError, logger } from "./logger.js";

export const ALLOWED_EXPORT_EXTENSIONS = new Set([".md", ".json", ".txt", ".html"]);

const IS_CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

export type WriteConfinedResult =
  | {
      ok: true;
      targetPath: string;
      filename: string;
      message: string;
    }
  | {
      ok: false;
      error: string;
      code: "INVALID_PATH" | "PATH_BLOCKED" | "WRITE_ERROR";
    };

export interface WriteConfinedOptions {
  config?: AppConfig;
  extraAuthorizedRoots?: string[];
  tool?: string;
}

/**
 * Resolves the nearest existing ancestor via fs.realpathSync and re-appends
 * non-existent trailing path segments so containment checks are immune to
 * symlinks/junctions anywhere along the path (even for files not yet created).
 */
export function resolveNearestRealPath(targetPath: string): string {
  const absTarget = path.resolve(targetPath);
  const segments: string[] = [];
  let current = absTarget;

  while (true) {
    try {
      const realCurrent = fs.realpathSync(current);
      return segments.length > 0 ? path.join(realCurrent, ...segments.reverse()) : realCurrent;
    } catch (err: unknown) {
      if (!isEnoentError(err)) {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return absTarget;
      }
      segments.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * OS-aware containment check using path.relative.
 * Returns true when candidate is equal to root or nested strictly inside root.
 */
export function isPathContained(candidate: string, root: string): boolean {
  const normCandidate = IS_CASE_INSENSITIVE ? path.resolve(candidate).toLowerCase() : path.resolve(candidate);
  const normRoot = IS_CASE_INSENSITIVE ? path.resolve(root).toLowerCase() : path.resolve(root);
  const rel = path.relative(normRoot, normCandidate);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Returns the canonical list of authorized export roots:
 * workspace cwd, os.tmpdir(), explicitly configured exportDir, and adapter brain dirs.
 * Unrestricted HOME/USERPROFILE and APPDATA roots are intentionally excluded.
 */
export function getAuthorizedExportRoots(config?: AppConfig, extraRoots: string[] = []): string[] {
  const rawRoots = [process.cwd(), os.tmpdir(), config?.exportDir ?? "", ...getArtifactDirs(), ...extraRoots].filter(
    Boolean,
  );

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawRoots) {
    try {
      const real = resolveNearestRealPath(raw);
      const key = IS_CASE_INSENSITIVE ? real.toLowerCase() : real;
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(real);
      }
    } catch {
      const fallback = path.resolve(raw);
      const key = IS_CASE_INSENSITIVE ? fallback.toLowerCase() : fallback;
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(fallback);
      }
    }
  }
  return resolved;
}

/**
 * Returns Chronicle's own database directories that must never be overwritten by exports.
 */
export function getBlockedDbDirectories(config?: AppConfig): string[] {
  const rawDirs = [path.join(os.homedir(), ".config", "chronicle-mcp")];
  if (config?.dbPath) {
    rawDirs.push(path.dirname(path.resolve(config.dbPath)));
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawDirs) {
    try {
      const real = resolveNearestRealPath(raw);
      const key = IS_CASE_INSENSITIVE ? real.toLowerCase() : real;
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(real);
      }
    } catch {
      const fallback = path.resolve(raw);
      const key = IS_CASE_INSENSITIVE ? fallback.toLowerCase() : fallback;
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(fallback);
      }
    }
  }
  return resolved;
}

/**
 * Writes content to disk only if the resolved real path (including symlinks and
 * nearest existing ancestor) is contained within authorized roots and outside
 * Chronicle's database directory.
 */
export function writeConfinedOutput(
  content: string | object,
  outputPath: string,
  defaultFilename?: string,
  options: WriteConfinedOptions = {},
): WriteConfinedResult {
  const tool = options.tool;

  if (typeof outputPath !== "string" || !outputPath.trim() || outputPath.includes("\0")) {
    logger.warn("security.path_blocked", "Blocked invalid output path parameter.", { tool });
    return {
      ok: false,
      code: "INVALID_PATH",
      error: `Error: Invalid or dangerous output path provided: "${outputPath}"`,
    };
  }

  try {
    const trimmed = outputPath.trim();
    const realTarget = resolveNearestRealPath(trimmed);
    const authorizedRoots = getAuthorizedExportRoots(options.config, options.extraAuthorizedRoots);
    const blockedDbDirs = getBlockedDbDirectories(options.config);

    const isInsideDbDir = blockedDbDirs.some((dbDir) => isPathContained(realTarget, dbDir));
    if (isInsideDbDir) {
      logger.warn(
        "security.path_blocked",
        `Blocked export attempt targeting Chronicle database directory for "${path.basename(realTarget)}".`,
        { tool },
      );
      return {
        ok: false,
        code: "PATH_BLOCKED",
        error: `Error: Access denied. Output path "${outputPath}" targets Chronicle's protected database directory.`,
      };
    }

    const isAuthorized = authorizedRoots.some((root) => isPathContained(realTarget, root));
    if (!isAuthorized) {
      logger.warn(
        "security.path_blocked",
        `Blocked path traversal attempt in output parameter for "${path.basename(realTarget)}" outside authorized roots.`,
        { tool },
      );
      return {
        ok: false,
        code: "PATH_BLOCKED",
        error: `Error: Access denied. Output path "${outputPath}" is outside authorized workspace and temporary directories.`,
      };
    }

    // Explicit directory intent detection (outside catch):
    // 1. trailing path separator
    // 2. existing directory on disk
    // 3. non-existent path whose extension is not in the allowed export extension list
    const hasTrailingSep = /[\\/]$/.test(trimmed);
    let isDir = false;
    if (hasTrailingSep) {
      isDir = true;
    } else if (fs.existsSync(realTarget)) {
      isDir = fs.statSync(realTarget).isDirectory();
    } else {
      const ext = path.extname(realTarget).toLowerCase();
      if (!ALLOWED_EXPORT_EXTENSIONS.has(ext)) {
        isDir = true;
      }
    }

    let finalTarget = realTarget;
    if (isDir) {
      const rawFilename = defaultFilename || `output_${Date.now()}.md`;
      const safeFilename = path.basename(rawFilename);
      const joined = path.join(realTarget, safeFilename);
      finalTarget = resolveNearestRealPath(joined);

      if (blockedDbDirs.some((dbDir) => isPathContained(finalTarget, dbDir))) {
        logger.warn(
          "security.path_blocked",
          `Blocked export attempt targeting Chronicle database directory for "${safeFilename}".`,
          { tool },
        );
        return {
          ok: false,
          code: "PATH_BLOCKED",
          error: `Error: Access denied. Output path "${outputPath}" targets Chronicle's protected database directory.`,
        };
      }

      if (!authorizedRoots.some((root) => isPathContained(finalTarget, root))) {
        logger.warn("security.path_blocked", `Blocked symlink escape in output directory for "${safeFilename}".`, {
          tool,
        });
        return {
          ok: false,
          code: "PATH_BLOCKED",
          error: `Error: Access denied. Output path "${outputPath}" resolves outside authorized directories.`,
        };
      }

      fs.mkdirSync(realTarget, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(finalTarget), { recursive: true });
    }

    const payload = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    fs.writeFileSync(finalTarget, payload, "utf-8");
    const filename = path.basename(finalTarget);
    return {
      ok: true,
      targetPath: finalTarget,
      filename,
      message: `Output successfully saved to: [${filename}](file:///${finalTarget.replaceAll("\\", "/")})`,
    };
  } catch (e: unknown) {
    const msg = getErrorMessage(e);
    logger.error("io.write_error", `Failed to save output file "${path.basename(outputPath)}": ${msg}`, {
      tool,
      error: e,
    });
    return {
      ok: false,
      code: "WRITE_ERROR",
      error: `Error saving output to ${outputPath}: ${msg}`,
    };
  }
}

/**
 * MCP tool response wrapper around writeConfinedOutput.
 * When outputPath is omitted, returns the formatted content inline.
 */
export function handleOutputWrite(
  content: string | object,
  outputPath?: string,
  defaultFilename?: string,
  config?: AppConfig,
  options?: { extraAuthorizedRoots?: string[]; tool?: string },
): any {
  if (!outputPath) {
    const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    return {
      content: [
        {
          type: "text",
          text,
        },
      ],
    };
  }

  const res = writeConfinedOutput(content, outputPath, defaultFilename, {
    config,
    extraAuthorizedRoots: options?.extraAuthorizedRoots,
    tool: options?.tool,
  });

  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: res.error,
        },
      ],
    };
  }

  return {
    content: [
      {
        type: "text",
        text: res.message,
      },
    ],
  };
}
