import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { getArtifactDirs, type HistoryAdapter } from "./adapters/index.js";
import type { AppConfig } from "./config.js";
import { getErrorMessage, isEnoentError, logger, redactPaths } from "./logger.js";

export type OutputErrorCode = "INVALID_OUTPUT_PATH" | "PATH_BLOCKED" | "IO_ERROR";

export const ALLOWED_EXPORT_EXTENSIONS = new Set([".md", ".json", ".txt", ".html", ".htm"]);

const FORMAT_ALLOWED_EXTENSIONS: Record<"markdown" | "json" | "html", ReadonlySet<string>> = {
  markdown: new Set([".md", ".txt"]),
  json: new Set([".json"]),
  html: new Set([".html", ".htm"]),
};

const IS_CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control character rejection
const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control character sanitization for logs/errors
const ASCII_CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_RESERVED_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:[.\s]|$)/i;
const TRAILING_DOT_OR_SPACE_RE = /[.\s]$/;

const RETRYABLE_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RENAME_MAX_ATTEMPTS = 3;
const RENAME_BACKOFF_MS = [10, 25];
const MAX_TEMP_COMPONENT_BYTES = 240;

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
      code: OutputErrorCode;
    };

export interface WriteConfinedOptions {
  config?: AppConfig;
  extraAuthorizedRoots?: string[];
  adapters?: readonly HistoryAdapter[];
  tool?: string;
  format?: "markdown" | "json" | "html";
  expectDirectory?: boolean;
}

export type PreflightOutputResult =
  { ok: true; realTarget: string } | { ok: false; code: OutputErrorCode; error: string };

function sanitizeDisplayPath(rawPath: string): string {
  return redactPaths(rawPath.replace(ASCII_CONTROL_CHARS_GLOBAL_RE, ""));
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null) {
    const code = (err as NodeJS.ErrnoException).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function mapPathOsErrorCode(err: unknown): OutputErrorCode {
  const code = getErrnoCode(err);
  if (code === "EINVAL" || code === "ENAMETOOLONG") {
    return "INVALID_OUTPUT_PATH";
  }
  return "IO_ERROR";
}

function truncateUtf8OnCodePointBoundary(str: string, maxBytes: number): string {
  let bytes = 0;
  let out = "";
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf-8");
    if (bytes + chBytes > maxBytes) {
      break;
    }
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function sleepSync(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

function renameWithBoundedRetrySync(src: string, dest: string): void {
  for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err: unknown) {
      const code = getErrnoCode(err);
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= RENAME_MAX_ATTEMPTS) {
        throw err;
      }
      sleepSync(RENAME_BACKOFF_MS[attempt - 1] ?? 25);
    }
  }
}

/**
 * Validates that an output path's extension matches the requested target format.
 */
export function validateOutputFormatExtension(
  outputPath: string,
  format: "markdown" | "json" | "html",
  allowedChartExts?: ReadonlySet<string>,
): { ok: true } | { ok: false; code: "INVALID_OUTPUT_PATH"; error: string } {
  const allowed = format === "html" && allowedChartExts ? allowedChartExts : FORMAT_ALLOWED_EXTENSIONS[format];
  const ext = path.extname(outputPath).toLowerCase();
  if (!allowed.has(ext)) {
    const expected = [...allowed].join(", ");
    const displayExt = ext || "(none)";
    return {
      ok: false,
      code: "INVALID_OUTPUT_PATH",
      error: `Error: Invalid file extension "${displayExt}" for format "${format}" at "${sanitizeDisplayPath(outputPath)}". Use one of: ${expected}.`,
    };
  }
  return { ok: true };
}

function validateRawPathSegment(segment: string): string | null {
  if (segment.includes(":")) {
    return "path segments must not contain ':'";
  }
  if (WINDOWS_RESERVED_STEM_RE.test(segment)) {
    return "path segments must not use Windows reserved device names";
  }
  if (TRAILING_DOT_OR_SPACE_RE.test(segment)) {
    return "path segments must not end with a dot or space";
  }
  return null;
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
export function getAuthorizedExportRoots(
  config?: AppConfig,
  extraRoots: string[] = [],
  adapters?: readonly HistoryAdapter[],
): string[] {
  const rawRoots = [
    process.cwd(),
    os.tmpdir(),
    config?.exportDir ?? "",
    ...getArtifactDirs(adapters),
    ...extraRoots,
  ].filter(Boolean);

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
 * Checks whether a resolved target path is outside blocked DB directories and inside authorized roots.
 */
function checkOutputTargetAllowed(
  targetPath: string,
  displayName: string,
  blockedDbDirs: string[],
  authorizedRoots: string[],
  outputPath: string,
  tool: string,
  outsideReason: string,
): { ok: false; code: OutputErrorCode; error: string } | null {
  const safeDisplayPath = sanitizeDisplayPath(outputPath);

  if (blockedDbDirs.some((dbDir) => isPathContained(targetPath, dbDir))) {
    logger.warn(
      "security.path_blocked",
      `Blocked export attempt targeting Chronicle database directory for "${displayName}".`,
      { tool, code: "PATH_BLOCKED" },
    );
    return {
      ok: false,
      code: "PATH_BLOCKED",
      error: `Error: Access denied. Output path "${safeDisplayPath}" targets Chronicle's protected database directory. Choose a path inside an authorized root (workspace cwd, OS temp dir, configured exportDir, adapter brain dirs; DB dir excluded).`,
    };
  }

  if (!authorizedRoots.some((root) => isPathContained(targetPath, root))) {
    logger.warn("security.path_blocked", `${outsideReason} for "${displayName}".`, {
      tool,
      code: "PATH_BLOCKED",
    });
    return {
      ok: false,
      code: "PATH_BLOCKED",
      error: `Error: Access denied. Output path "${safeDisplayPath}" is outside authorized roots (workspace cwd, OS temp dir, configured exportDir, adapter brain dirs; DB dir excluded).`,
    };
  }

  return null;
}

type InternalPreflightResult =
  | { ok: true; realTarget: string; authorizedRoots: string[]; blockedDbDirs: string[] }
  | { ok: false; code: OutputErrorCode; error: string };

function preflightOutputTargetInternal(
  outputPath: string,
  options: WriteConfinedOptions = {},
): InternalPreflightResult {
  const tool = options.tool ?? "unknown";

  if (typeof outputPath !== "string") {
    logger.warn("security.path_blocked", "Blocked invalid non-string output path parameter.", {
      tool,
      code: "INVALID_OUTPUT_PATH",
    });
    return {
      ok: false,
      code: "INVALID_OUTPUT_PATH",
      error: "Error: Invalid output path provided: expected a non-empty string.",
    };
  }

  if (ASCII_CONTROL_CHARS_RE.test(outputPath)) {
    logger.warn("security.path_blocked", "Blocked output path containing ASCII control characters.", {
      tool,
      code: "INVALID_OUTPUT_PATH",
    });
    return {
      ok: false,
      code: "INVALID_OUTPUT_PATH",
      error: `Error: Invalid or dangerous output path provided: "${sanitizeDisplayPath(outputPath)}" contains disallowed control characters.`,
    };
  }

  const trimmed = outputPath.trim();
  if (!trimmed) {
    logger.warn("security.path_blocked", "Blocked empty output path parameter.", {
      tool,
      code: "INVALID_OUTPUT_PATH",
    });
    return {
      ok: false,
      code: "INVALID_OUTPUT_PATH",
      error: "Error: Invalid output path provided: path must not be empty.",
    };
  }

  const withoutDrive = trimmed.replace(WINDOWS_DRIVE_PREFIX_RE, "");
  for (const seg of withoutDrive.split(/[\\/]/)) {
    if (seg === "" || seg === "." || seg === "..") {
      continue;
    }
    const reason = validateRawPathSegment(seg);
    if (reason) {
      logger.warn("security.path_blocked", `Blocked invalid output path segment (${reason}).`, {
        tool,
        code: "INVALID_OUTPUT_PATH",
      });
      return {
        ok: false,
        code: "INVALID_OUTPUT_PATH",
        error: `Error: Invalid output path "${sanitizeDisplayPath(trimmed)}": ${reason}.`,
      };
    }
  }

  let realTarget: string;
  try {
    realTarget = resolveNearestRealPath(trimmed);
  } catch (err: unknown) {
    const code = mapPathOsErrorCode(err);
    const msg = getErrorMessage(err);
    logger.error(
      "io.write_error",
      `Failed to resolve output path "${sanitizeDisplayPath(path.basename(trimmed))}": ${msg}`,
      { tool, code, error: err, includeStack: true },
    );
    return {
      ok: false,
      code,
      error: `Error resolving output path "${sanitizeDisplayPath(trimmed)}": ${msg}`,
    };
  }

  const authorizedRoots = getAuthorizedExportRoots(options.config, options.extraAuthorizedRoots, options.adapters);
  const blockedDbDirs = getBlockedDbDirectories(options.config);

  const blocked = checkOutputTargetAllowed(
    realTarget,
    sanitizeDisplayPath(path.basename(realTarget)),
    blockedDbDirs,
    authorizedRoots,
    trimmed,
    tool,
    "Blocked path traversal attempt in output parameter outside authorized roots",
  );
  if (blocked) return blocked;

  return { ok: true, realTarget, authorizedRoots, blockedDbDirs };
}

/**
 * Validates raw output path syntax, resolves real path safely, and verifies
 * root/DB-directory confinement. Intentionally excludes directory-intent and
 * extension checks so callers apply those downstream.
 */
export function preflightOutputTarget(outputPath: string, options: WriteConfinedOptions = {}): PreflightOutputResult {
  const res = preflightOutputTargetInternal(outputPath, options);
  if (!res.ok) {
    return res;
  }
  return { ok: true, realTarget: res.realTarget };
}

/**
 * Writes content to disk atomically only if the resolved real path (including
 * symlinks and nearest existing ancestor) is contained within authorized roots
 * and outside Chronicle's database directory.
 */
export function writeConfinedOutput(
  content: string | object,
  outputPath: string,
  defaultFilename?: string,
  options: WriteConfinedOptions = {},
): WriteConfinedResult {
  const tool = options.tool ?? "unknown";
  const preflight = preflightOutputTargetInternal(outputPath, { ...options, tool });
  if (!preflight.ok) {
    return preflight;
  }

  const trimmed = outputPath.trim();
  const { realTarget, authorizedRoots, blockedDbDirs } = preflight;

  let fd: number | undefined;
  let tmpCreated = false;
  let tmpPath = "";

  try {
    const hasTrailingSep = /[\\/]$/.test(trimmed);
    let isDir = false;
    if (hasTrailingSep || options.expectDirectory === true) {
      isDir = true;
    } else if (fs.existsSync(realTarget)) {
      isDir = fs.statSync(realTarget).isDirectory();
    }

    let finalTarget = realTarget;
    if (isDir) {
      const fallbackExt = options.format === "json" ? ".json" : options.format === "html" ? ".html" : ".md";
      const rawFilename = defaultFilename === undefined ? `output_${Date.now()}${fallbackExt}` : defaultFilename;

      if (rawFilename.includes("/") || rawFilename.includes("\\")) {
        logger.warn("security.path_blocked", "Blocked output filename containing path separator.", {
          tool,
          code: "INVALID_OUTPUT_PATH",
        });
        return {
          ok: false,
          code: "INVALID_OUTPUT_PATH",
          error: `Error: Invalid output filename "${sanitizeDisplayPath(rawFilename)}": must not contain path separators.`,
        };
      }

      if (ASCII_CONTROL_CHARS_RE.test(rawFilename)) {
        logger.warn("security.path_blocked", "Blocked output filename containing ASCII control characters.", {
          tool,
          code: "INVALID_OUTPUT_PATH",
        });
        return {
          ok: false,
          code: "INVALID_OUTPUT_PATH",
          error: `Error: Invalid output filename "${sanitizeDisplayPath(rawFilename)}": contains disallowed control characters.`,
        };
      }

      const safeFilename = path.basename(rawFilename);
      if (safeFilename === "" || safeFilename === "." || safeFilename === "..") {
        logger.warn("security.path_blocked", "Blocked degenerate output filename.", {
          tool,
          code: "INVALID_OUTPUT_PATH",
        });
        return {
          ok: false,
          code: "INVALID_OUTPUT_PATH",
          error: `Error: Invalid output filename "${sanitizeDisplayPath(rawFilename)}".`,
        };
      }

      const filenameReason = validateRawPathSegment(safeFilename);
      if (filenameReason) {
        logger.warn("security.path_blocked", `Blocked invalid output filename (${filenameReason}).`, {
          tool,
          code: "INVALID_OUTPUT_PATH",
        });
        return {
          ok: false,
          code: "INVALID_OUTPUT_PATH",
          error: `Error: Invalid output filename "${sanitizeDisplayPath(safeFilename)}": ${filenameReason}.`,
        };
      }

      const joined = path.join(realTarget, safeFilename);
      finalTarget = resolveNearestRealPath(joined);

      const dirBlocked = checkOutputTargetAllowed(
        finalTarget,
        sanitizeDisplayPath(safeFilename),
        blockedDbDirs,
        authorizedRoots,
        trimmed,
        tool,
        "Blocked symlink escape in output directory",
      );
      if (dirBlocked) return dirBlocked;
    }

    const ext = path.extname(finalTarget).toLowerCase();
    if (!ALLOWED_EXPORT_EXTENSIONS.has(ext)) {
      const allowedList = [...ALLOWED_EXPORT_EXTENSIONS].join(", ");
      const displayExt = ext || "(none)";
      const dirHint = ext === "" ? " For a directory target, end with a path separator or pass expectDirectory." : "";
      logger.warn("security.path_blocked", `Blocked output target with disallowed extension "${displayExt}".`, {
        tool,
        code: "INVALID_OUTPUT_PATH",
      });
      return {
        ok: false,
        code: "INVALID_OUTPUT_PATH",
        error: `Error: Invalid output extension "${displayExt}" at "${sanitizeDisplayPath(finalTarget)}". Allowed extensions: ${allowedList}.${dirHint}`,
      };
    }

    if (options.format !== undefined) {
      const fmtCheck = validateOutputFormatExtension(finalTarget, options.format);
      if (!fmtCheck.ok) {
        logger.warn("security.path_blocked", `Blocked output target with mismatched extension for ${options.format}.`, {
          tool,
          code: "INVALID_OUTPUT_PATH",
        });
        return fmtCheck;
      }
    }

    const payload = typeof content === "string" ? content : JSON.stringify(content, null, 2);

    if (isDir) {
      fs.mkdirSync(realTarget, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(finalTarget), { recursive: true });
    }

    const rawBase = path.basename(finalTarget);
    const suffix = `.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    const maxBaseBytes = Math.max(1, MAX_TEMP_COMPONENT_BYTES - Buffer.byteLength(suffix, "utf-8"));
    const tmpBase = truncateUtf8OnCodePointBoundary(rawBase, maxBaseBytes);
    tmpPath = path.join(path.dirname(finalTarget), `.${tmpBase}${suffix}`);

    fd = fs.openSync(tmpPath, "wx", 0o600);
    tmpCreated = true;
    fs.writeFileSync(fd, payload, "utf-8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    renameWithBoundedRetrySync(tmpPath, finalTarget);

    const filename = path.basename(finalTarget);
    const bytes = Buffer.byteLength(payload, "utf-8");
    const fileUrl = pathToFileURL(finalTarget).href;
    return {
      ok: true,
      targetPath: finalTarget,
      filename,
      message: `Exported to [${filename}](${fileUrl}) (${bytes} bytes).`,
    };
  } catch (e: unknown) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during rollback
      }
      fd = undefined;
    }
    if (tmpCreated && tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore unlink error during rollback
      }
    }
    const code = mapPathOsErrorCode(e);
    const msg = getErrorMessage(e);
    logger.error(
      "io.write_error",
      `Failed to save output file "${sanitizeDisplayPath(path.basename(trimmed))}": ${msg}`,
      { tool, code, error: e, includeStack: true },
    );
    return {
      ok: false,
      code,
      error: `Error saving output to ${sanitizeDisplayPath(trimmed)}: ${msg}`,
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
  options?: {
    extraAuthorizedRoots?: string[];
    adapters?: readonly HistoryAdapter[];
    tool?: string;
    format?: "markdown" | "json" | "html";
    expectDirectory?: boolean;
  },
): CallToolResult {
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
    adapters: options?.adapters,
    tool: options?.tool,
    format: options?.format,
    expectDirectory: options?.expectDirectory,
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
