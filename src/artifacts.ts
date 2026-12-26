import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getAdapter, getSessionArtifactDir, type HistoryAdapter } from "./adapters/index.js";
import { SAFE_SESSION_ID_RE, type ToolErrorCode, type ToolWarningCode } from "./adapters/types.js";
import type { AppConfig } from "./config.js";
import { getStore, type HistoryStore } from "./db.js";
import { getErrorMessage, isEnoentError, logger, redactPaths } from "./logger.js";
import { isPathContained, writeConfinedOutput } from "./output.js";
import { wrapMarkdownFence } from "./presentation.js";

export const DEFAULT_MAX_INLINE_ARTIFACT_BYTES = 512 * 1024;
export const DEFAULT_MAX_ARTIFACT_LINE_BYTES = 64 * 1024;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control character rejection
const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control character sanitization for logs/errors
const ASCII_CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const WINDOWS_RESERVED_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:[.\s]|$)/i;
const TRAILING_DOT_OR_SPACE_RE = /[.\s]$/;
const ATX_HEADING_RE = /^\s{0,3}#{1,6}\s/;

export type ArtifactFilenameValidationResult =
  | { ok: true; filename: string }
  | {
      ok: false;
      code: Extract<ToolErrorCode, "INVALID_ARGUMENT" | "PATH_BLOCKED">;
      error: string;
    };

export interface ArtifactReaderDeps {
  store?: HistoryStore;
  adapters?: readonly HistoryAdapter[];
  tool?: string;
}

export interface ReadSessionArtifactsOptions {
  sessionId: string;
  artifactName?: string;
  includeSubtree?: boolean;
  mode?: "overview" | "read";
  headingsOnly?: boolean;
  startLine?: number;
  endLine?: number;
  matchText?: string;
  maxTotalChars?: number | null;
  maxInlineBytes?: number;
  maxLineBytes?: number;
  output?: string;
  brainBaseDir?: string;
  config?: AppConfig;
}

export interface ArtifactOverviewItem {
  sessionId: string;
  filename: string;
  sizeBytes?: number;
  mtimeMs?: number;
  lineCount?: number;
  source: "db" | "disk" | "db+disk";
  status: "ok" | "missing" | "blocked" | "refused" | "error";
  uri?: string;
  message?: string;
}

export interface ArtifactWarning {
  code: ToolWarningCode;
  message: string;
}

export interface ReadSessionArtifactsResult {
  isError?: boolean;
  errorCode?: ToolErrorCode;
  text: string;
  items: ArtifactOverviewItem[];
  warnings: ArtifactWarning[];
  nextLine?: number;
}

function sanitizeDisplay(raw: string): string {
  return raw.replace(ASCII_CONTROL_CHARS_GLOBAL_RE, "");
}

function validateSegmentCommon(segment: string): string | null {
  if (segment === "" || segment === "." || segment === "..") {
    return "empty or dot path segment is not allowed";
  }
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
 * Validates a single-segment markdown artifact filename (e.g., for MCP resource URIs).
 */
export function validateArtifactFilename(raw: string): ArtifactFilenameValidationResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      error: "Artifact filename must be a non-empty string.",
    };
  }
  if (ASCII_CONTROL_CHARS_RE.test(raw)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      error: "Artifact filename must not contain ASCII control characters.",
    };
  }
  if (raw.includes("/") || raw.includes("\\")) {
    return {
      ok: false,
      code: "PATH_BLOCKED",
      error: "Artifact filename must be a single path segment without separators.",
    };
  }
  const segErr = validateSegmentCommon(raw);
  if (segErr) {
    return {
      ok: false,
      code: "PATH_BLOCKED",
      error: `Blocked artifact filename: ${segErr}.`,
    };
  }
  if (path.extname(raw).toLowerCase() !== ".md") {
    return {
      ok: false,
      code: "PATH_BLOCKED",
      error: "Blocked artifact filename: only .md files are allowed.",
    };
  }
  return { ok: true, filename: raw };
}

/**
 * Validates a DB-sourced or disk-sourced relative markdown artifact path.
 * Allows safe multi-segment paths such as "sub/plan.md" while blocking traversal,
 * absolute paths, control characters, NTFS ADS, reserved device names, trailing dots/spaces,
 * and non-.md extensions.
 */
export function validateArtifactRelativePath(raw: string): ArtifactFilenameValidationResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      error: "Artifact relative path must be a non-empty string.",
    };
  }
  if (ASCII_CONTROL_CHARS_RE.test(raw)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      error: "Artifact relative path must not contain ASCII control characters.",
    };
  }
  if (path.isAbsolute(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
    return {
      ok: false,
      code: "PATH_BLOCKED",
      error: "Blocked artifact path: absolute paths are not allowed.",
    };
  }
  const segments = raw.split(/[\\/]/);
  for (const seg of segments) {
    const segErr = validateSegmentCommon(seg);
    if (segErr) {
      return {
        ok: false,
        code: "PATH_BLOCKED",
        error: `Blocked artifact path: ${segErr}.`,
      };
    }
  }
  const base = segments[segments.length - 1];
  if (path.extname(base).toLowerCase() !== ".md") {
    return {
      ok: false,
      code: "PATH_BLOCKED",
      error: "Blocked artifact path: only .md files are allowed.",
    };
  }
  return { ok: true, filename: raw };
}

function assertPositiveSafeInt(value: number | undefined, name: string, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer, got ${String(value)}.`);
  }
  return value;
}

function assertOptionalPositiveSafeInt(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer, got ${String(value)}.`);
  }
  return value;
}

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  let contCount = 0;
  while (i >= 0 && contCount < 4 && (buf[i] & 0xc0) === 0x80) {
    contCount++;
    i--;
  }
  if (i < 0) {
    return buf.subarray(0, 0);
  }
  const lead = buf[i];
  if ((lead & 0x80) === 0) {
    return buf;
  }
  let expectedLen = 0;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf.subarray(0, i);

  const actualLen = contCount + 1;
  return actualLen < expectedLen ? buf.subarray(0, i) : buf;
}

function sliceSafeUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= maxBytes) return text;
  return trimIncompleteTrailingUtf8(buf.subarray(0, maxBytes)).toString("utf-8");
}

function sliceSafeUtf16CodeUnits(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let sliced = text.slice(0, maxChars);
  if (/[\uD800-\uDBFF]$/.test(sliced)) {
    sliced = sliced.slice(0, -1);
  }
  return sliced;
}

type OpenStreamResult =
  | { ok: true; stream: fs.ReadStream; stats: fs.Stats }
  | { ok: false; kind: "symlink" | "not_file" | "error"; error?: unknown };

/**
 * Opens an artifact file descriptor safely with O_NOFOLLOW and O_NONBLOCK (when supported),
 * verifies fstat.isFile(), and transfers fd ownership strictly after createReadStream succeeds.
 */
function openSafeArtifactReadStream(targetPath: string): OpenStreamResult {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  let stream: fs.ReadStream | undefined;
  try {
    fd = fs.openSync(targetPath, openFlags);
    const fstats = fs.fstatSync(fd);
    if (!fstats.isFile()) {
      return { ok: false, kind: "not_file" };
    }
    stream = fs.createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
    fd = undefined;
    return { ok: true, stream, stats: fstats };
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      return { ok: false, kind: "symlink", error: e };
    }
    return { ok: false, kind: "error", error: e };
  } finally {
    if (!stream && fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error on rollback
      }
    }
  }
}

async function countLinesFromStream(stream: fs.ReadStream): Promise<number> {
  let newlineCount = 0;
  let totalBytes = 0;
  let lastByte = -1;
  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;
      totalBytes += chunk.length;
      lastByte = chunk[chunk.length - 1];
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === 0x0a) newlineCount++;
      }
    }
  } finally {
    stream.destroy();
  }
  if (totalBytes === 0) return 0;
  return newlineCount + (lastByte === 0x0a ? 0 : 1);
}

async function scanStreamLines(
  stream: fs.ReadStream,
  maxLineBytes: number,
  onLine: (line: string, lineNumber: number, lineTruncated: boolean) => boolean,
): Promise<void> {
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let lineTruncated = false;
  let lineNumber = 0;
  let hasAnyBytes = false;
  let stop = false;

  const flushLine = (): void => {
    lineNumber++;
    let assembled = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
    if (!lineTruncated && assembled.length > 0 && assembled[assembled.length - 1] === 0x0d) {
      assembled = assembled.subarray(0, assembled.length - 1);
    }
    if (lineTruncated) {
      assembled = trimIncompleteTrailingUtf8(assembled);
    }
    const text = assembled.toString("utf-8");
    const wasTruncated = lineTruncated;
    lineChunks = [];
    lineBytes = 0;
    lineTruncated = false;
    const shouldContinue = onLine(text, lineNumber, wasTruncated);
    if (!shouldContinue) {
      stop = true;
    }
  };

  try {
    for await (const rawChunk of stream) {
      if (stop) break;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let cursor = 0;
      while (cursor < chunk.length && !stop) {
        const nlIdx = chunk.indexOf(0x0a, cursor);
        const end = nlIdx === -1 ? chunk.length : nlIdx;
        if (end > cursor) {
          hasAnyBytes = true;
          if (!lineTruncated) {
            const remaining = maxLineBytes - lineBytes;
            const available = end - cursor;
            if (available <= remaining) {
              lineChunks.push(Buffer.from(chunk.subarray(cursor, end)));
              lineBytes += available;
            } else {
              if (remaining > 0) {
                lineChunks.push(Buffer.from(chunk.subarray(cursor, cursor + remaining)));
                lineBytes += remaining;
              }
              lineTruncated = true;
            }
          }
        }
        if (nlIdx !== -1) {
          hasAnyBytes = true;
          flushLine();
          cursor = nlIdx + 1;
        } else {
          cursor = chunk.length;
        }
      }
    }
    if (!stop && (lineBytes > 0 || lineTruncated || (hasAnyBytes && lineNumber === 0))) {
      flushLine();
    }
  } finally {
    stream.destroy();
  }
}

type SegmentCheckResult =
  | { ok: true; candidatePath: string }
  | { ok: false; kind: "symlink" | "not_file" | "traversal" | "enoent" | "error"; error?: unknown };

/**
 * Walks every intermediate path segment and the final target with fs.lstatSync,
 * checking isSymbolicLink() strictly ahead of !isFile() / !isDirectory().
 */
function checkPathSegmentsNoSymlink(realSessionDir: string, relativePath: string): SegmentCheckResult {
  const segments = relativePath.split(/[\\/]/).filter(Boolean);
  let current = realSessionDir;
  for (let i = 0; i < segments.length; i++) {
    current = path.resolve(current, segments[i]);
    if (!isPathContained(current, realSessionDir) || current.toLowerCase() === realSessionDir.toLowerCase()) {
      return { ok: false, kind: "traversal" };
    }
    let lstats: fs.Stats;
    try {
      lstats = fs.lstatSync(current);
    } catch (e: unknown) {
      if (isEnoentError(e)) {
        return { ok: false, kind: "enoent", error: e };
      }
      return { ok: false, kind: "error", error: e };
    }
    if (lstats.isSymbolicLink()) {
      return { ok: false, kind: "symlink" };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !lstats.isDirectory()) {
      return { ok: false, kind: "not_file" };
    }
    if (isLast && !lstats.isFile()) {
      return { ok: false, kind: "not_file" };
    }
  }
  return { ok: true, candidatePath: current };
}

function resolveArtifactDirsForSession(
  sid: string,
  store: HistoryStore,
  brainBaseDir: string | undefined,
  adapters: readonly HistoryAdapter[] | undefined,
): { brainDir: string; sessionDir: string } | null {
  if (!SAFE_SESSION_ID_RE.test(sid)) {
    return null;
  }
  if (brainBaseDir) {
    const base = path.resolve(brainBaseDir);
    const resolved = path.resolve(base, sid);
    return isPathContained(resolved, base) && resolved !== base ? { brainDir: base, sessionDir: resolved } : null;
  }
  const adapterName = store.getSession(sid)?.adapter;
  const sessionDir = getSessionArtifactDir(sid, adapterName, adapters);
  if (!sessionDir) return null;

  const adapterBrainDir = adapterName ? getAdapter(adapterName, adapters)?.getArtifactBaseDir?.() : undefined;
  const brainDir = adapterBrainDir ? path.resolve(adapterBrainDir) : path.dirname(path.resolve(sessionDir));
  const resolvedSessionDir = path.resolve(sessionDir);
  return isPathContained(resolvedSessionDir, brainDir) && resolvedSessionDir !== brainDir
    ? { brainDir, sessionDir: resolvedSessionDir }
    : null;
}

/**
 * Pure-retriever markdown artifact reader with live DB+disk merge, strict filename/path
 * validation, intermediate-segment symlink rejection, descriptor-bound streaming reads,
 * literal matchText filtering, and confined output export.
 */
export async function readSessionArtifacts(
  options: ReadSessionArtifactsOptions,
  deps?: ArtifactReaderDeps,
): Promise<ReadSessionArtifactsResult> {
  const auditTool = deps?.tool ?? "artifacts";
  const store = deps?.store ?? getStore();
  const adapters = deps?.adapters;

  // Validate numeric reader bounds strictly up front before any size check or I/O.
  const maxInlineBytes = assertPositiveSafeInt(
    options.maxInlineBytes,
    "maxInlineBytes",
    DEFAULT_MAX_INLINE_ARTIFACT_BYTES,
  );
  const maxLineBytes = assertPositiveSafeInt(options.maxLineBytes, "maxLineBytes", DEFAULT_MAX_ARTIFACT_LINE_BYTES);
  const startLine = assertOptionalPositiveSafeInt(options.startLine, "startLine");
  const endLine = assertOptionalPositiveSafeInt(options.endLine, "endLine");
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw new RangeError(`startLine (${startLine}) must be less than or equal to endLine (${endLine}).`);
  }

  const rawSessionId = options.sessionId;
  if (typeof rawSessionId !== "string" || !rawSessionId.trim()) {
    return {
      isError: true,
      errorCode: "INVALID_ARGUMENT",
      text: "Error: Missing required parameter 'sessionId'.",
      items: [],
      warnings: [],
    };
  }

  const sessionId = rawSessionId.trim();
  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    logger.warn("security.path_blocked", `Blocked invalid sessionId in ${auditTool}.`, { tool: auditTool });
    return {
      isError: true,
      errorCode: "INVALID_ARGUMENT",
      text: `Error: Invalid sessionId "${sanitizeDisplay(sessionId)}". Only alphanumeric characters, hyphens, and underscores are allowed.`,
      items: [],
      warnings: [],
    };
  }

  const resolvedSession = store.getSession(sessionId);
  const canonicalSessionId = resolvedSession?.id ?? sessionId;
  if (!SAFE_SESSION_ID_RE.test(canonicalSessionId)) {
    logger.warn("security.path_blocked", `Blocked invalid canonical sessionId in ${auditTool}.`, { tool: auditTool });
    return {
      isError: true,
      errorCode: "INVALID_ARGUMENT",
      text: `Error: Invalid sessionId "${sanitizeDisplay(canonicalSessionId)}".`,
      items: [],
      warnings: [],
    };
  }

  const mode = options.mode ?? "read";
  const includeSubtree = options.includeSubtree === true;
  const artifactNameFilter = options.artifactName;
  const trimmedMatchText = options.matchText?.trim() ? options.matchText : undefined;
  const trimmedOutput = options.output?.trim() ? options.output : undefined;
  const hasPositiveMaxTotalChars =
    typeof options.maxTotalChars === "number" &&
    Number.isSafeInteger(options.maxTotalChars) &&
    options.maxTotalChars > 0;
  const hasBoundedRead = Boolean(
    options.headingsOnly || trimmedMatchText || trimmedOutput || endLine !== undefined || hasPositiveMaxTotalChars,
  );
  const enforceInlineByteCap = !trimmedOutput && !hasPositiveMaxTotalChars;
  const needleLower = trimmedMatchText?.toLowerCase();

  // Merge DB descriptors and live disk .md discovery, deduplicating by (sessionId, filename).
  const mergedMap = new Map<string, { sessionId: string; filename: string; source: "db" | "disk" | "db+disk" }>();
  const dbDescriptors = store.getArtifactDescriptors(canonicalSessionId, includeSubtree, artifactNameFilter);
  const diskScanSessionIds = new Set<string>([canonicalSessionId]);
  for (const d of dbDescriptors) {
    const key = `${d.sessionId}\0${d.filename}`;
    if (!mergedMap.has(key)) {
      mergedMap.set(key, { sessionId: d.sessionId, filename: d.filename, source: "db" });
    }
    diskScanSessionIds.add(d.sessionId);
  }

  if (includeSubtree) {
    for (const sid of store.getSubtreeSessionIds(canonicalSessionId)) {
      diskScanSessionIds.add(sid);
    }
  }

  for (const sid of diskScanSessionIds) {
    const resolvedPaths = resolveArtifactDirsForSession(sid, store, options.brainBaseDir, adapters);
    if (!resolvedPaths || !fs.existsSync(resolvedPaths.brainDir) || !fs.existsSync(resolvedPaths.sessionDir)) {
      continue;
    }
    try {
      const realBrainDir = fs.realpathSync(resolvedPaths.brainDir);
      const sessionLstat = fs.lstatSync(resolvedPaths.sessionDir);
      if (!sessionLstat.isSymbolicLink() && sessionLstat.isDirectory()) {
        const realSessionDir = fs.realpathSync(resolvedPaths.sessionDir);
        if (isPathContained(realSessionDir, realBrainDir) && realSessionDir !== realBrainDir) {
          const diskFiles = fs.readdirSync(realSessionDir).filter((f) => path.extname(f).toLowerCase() === ".md");
          for (const df of diskFiles) {
            if (!artifactNameFilter || df.toLowerCase().includes(artifactNameFilter.toLowerCase())) {
              const key = `${sid}\0${df}`;
              const existing = mergedMap.get(key);
              if (existing) {
                existing.source = "db+disk";
              } else {
                mergedMap.set(key, { sessionId: sid, filename: df, source: "disk" });
              }
            }
          }
        }
      }
    } catch (e: unknown) {
      if (!isEnoentError(e)) {
        logger.warn("io.readdir_error", `Failed to read artifact directory for session ${sid}: ${getErrorMessage(e)}`, {
          tool: auditTool,
          entityId: sid,
          error: e,
        });
      }
    }
  }

  const descriptors = Array.from(mergedMap.values());
  const warnings: ArtifactWarning[] = [];
  const items: ArtifactOverviewItem[] = [];

  if (descriptors.length === 0) {
    const subtreeSuffix = includeSubtree ? " (including subtree)" : "";
    const filterSuffix = artifactNameFilter ? ` matching "${sanitizeDisplay(artifactNameFilter)}"` : "";
    return {
      text: `No markdown artifacts found for session "${canonicalSessionId}"${subtreeSuffix}${filterSuffix}.`,
      items,
      warnings,
    };
  }

  let md = `# Artifacts for Session: ${canonicalSessionId}\n\n`;
  let refused = false;
  let globalNextLine: number | undefined;

  for (const desc of descriptors) {
    const safeDescName = sanitizeDisplay(desc.filename);
    const relValidation = validateArtifactRelativePath(desc.filename);
    if (!relValidation.ok) {
      logger.warn("security.path_blocked", `Blocked invalid artifact relative path: ${relValidation.error}`, {
        tool: auditTool,
        entityId: desc.sessionId,
      });
      warnings.push({ code: "ARTIFACT_SKIPPED", message: `Skipped "${safeDescName}": ${relValidation.error}` });
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "blocked",
        message: relValidation.error,
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> ${relValidation.error}\n\n---\n\n`;
      continue;
    }

    const resolvedPaths = resolveArtifactDirsForSession(desc.sessionId, store, options.brainBaseDir, adapters);
    if (!resolvedPaths) {
      warnings.push({ code: "ARTIFACT_SKIPPED", message: `Artifact directory unavailable for "${desc.sessionId}".` });
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "blocked",
        message: "Path traversal blocked or artifact directory unavailable.",
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Path traversal blocked or artifact directory unavailable for session "${desc.sessionId}".\n\n---\n\n`;
      continue;
    }

    if (!fs.existsSync(resolvedPaths.brainDir)) {
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "missing",
        message: "Artifact base directory not found on disk.",
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!NOTE]\n> Artifact base directory not found on disk.\n\n---\n\n`;
      continue;
    }

    let realBrainDir: string;
    let realSessionDir: string;
    try {
      realBrainDir = fs.realpathSync(resolvedPaths.brainDir);
      const sessionLstat = fs.lstatSync(resolvedPaths.sessionDir);
      if (sessionLstat.isSymbolicLink()) {
        logger.warn(
          "security.symlink_blocked",
          `Blocked symlinked artifact directory for session "${desc.sessionId}".`,
          { tool: auditTool, entityId: desc.sessionId },
        );
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "blocked",
          message: "Symlink blocked for artifact directory.",
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Symlink blocked for artifact directory of session "${desc.sessionId}".\n\n---\n\n`;
        continue;
      }
      realSessionDir = fs.realpathSync(resolvedPaths.sessionDir);
    } catch (e: unknown) {
      if (isEnoentError(e)) {
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "missing",
          message: "Artifact directory not found on disk.",
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!NOTE]\n> Artifact directory not found on disk for session "${desc.sessionId}".\n\n---\n\n`;
        continue;
      }
      throw e;
    }

    if (!isPathContained(realSessionDir, realBrainDir) || realSessionDir === realBrainDir) {
      logger.warn("security.path_blocked", `Blocked artifact directory escape for session "${desc.sessionId}".`, {
        tool: auditTool,
        entityId: desc.sessionId,
      });
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "blocked",
        message: "Path traversal blocked.",
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Path traversal blocked for session "${desc.sessionId}".\n\n---\n\n`;
      continue;
    }

    const segCheck = checkPathSegmentsNoSymlink(realSessionDir, relValidation.filename);
    if (!segCheck.ok) {
      if (segCheck.kind === "symlink") {
        logger.warn("security.symlink_blocked", `Blocked symlink artifact "${path.basename(safeDescName)}".`, {
          tool: auditTool,
          entityId: desc.sessionId,
        });
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "blocked",
          message: "Symlink blocked.",
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Symlink blocked for artifact "${safeDescName}".\n\n---\n\n`;
      } else if (segCheck.kind === "traversal") {
        logger.warn("security.path_blocked", `Blocked path traversal attempt for artifact "${safeDescName}".`, {
          tool: auditTool,
          entityId: desc.sessionId,
        });
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "blocked",
          message: "Path traversal blocked.",
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Path traversal blocked for artifact "${safeDescName}".\n\n---\n\n`;
      } else if (segCheck.kind === "enoent") {
        const redactedName = safeDescName;
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "missing",
          message: `Artifact file not found on disk: ${redactedName}`,
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!NOTE]\n> Artifact file not found on disk: \`${redactedName}\`.\n\n---\n\n`;
      } else if (segCheck.kind === "not_file") {
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "blocked",
          message: "Target is not a regular file.",
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Skipped non-regular file "${safeDescName}".\n\n---\n\n`;
      } else {
        const msg = getErrorMessage(segCheck.error);
        logger.warn("io.read_error", `Failed to stat artifact "${path.basename(safeDescName)}": ${msg}`, {
          tool: auditTool,
          entityId: desc.sessionId,
          error: segCheck.error,
        });
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "error",
          message: msg,
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Error reading artifact: ${msg}\n\n---\n\n`;
      }
      continue;
    }

    let realTargetPath: string;
    try {
      realTargetPath = fs.realpathSync(segCheck.candidatePath);
    } catch (e: unknown) {
      const msg = redactPaths(getErrorMessage(e));
      logger.warn("io.read_error", `Failed to resolve artifact "${path.basename(safeDescName)}": ${msg}`, {
        tool: auditTool,
        entityId: desc.sessionId,
        error: e,
      });
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "error",
        message: msg,
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Error reading artifact: ${msg}\n\n---\n\n`;
      continue;
    }

    if (
      !isPathContained(realTargetPath, realBrainDir) ||
      !isPathContained(realTargetPath, realSessionDir) ||
      realTargetPath.toLowerCase() === realSessionDir.toLowerCase()
    ) {
      logger.warn(
        "security.path_blocked",
        `Blocked resolved path escape for artifact "${path.basename(safeDescName)}".`,
        {
          tool: auditTool,
          entityId: desc.sessionId,
        },
      );
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "blocked",
        message: "Path traversal blocked.",
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Path traversal blocked for artifact "${safeDescName}".\n\n---\n\n`;
      continue;
    }

    if (path.extname(realTargetPath).toLowerCase() !== ".md") {
      logger.warn("security.extension_blocked", `Blocked non-markdown artifact "${path.basename(realTargetPath)}".`, {
        tool: auditTool,
        entityId: desc.sessionId,
      });
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "blocked",
        message: "Only .md files are allowed.",
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Blocked artifact "${safeDescName}": only .md files are allowed.\n\n---\n\n`;
      continue;
    }

    const fileUrl = pathToFileURL(realTargetPath).href;
    const opened = openSafeArtifactReadStream(realTargetPath);
    if (!opened.ok) {
      if (opened.kind === "symlink") {
        logger.warn("security.symlink_blocked", `Blocked symlink artifact "${path.basename(safeDescName)}".`, {
          tool: auditTool,
          entityId: desc.sessionId,
        });
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "blocked",
          message: "Symlink blocked.",
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Symlink blocked for artifact "${safeDescName}".\n\n---\n\n`;
      } else if (opened.kind === "not_file") {
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "blocked",
          message: "Target is not a regular file.",
        });
      } else {
        const msg = redactPaths(getErrorMessage(opened.error));
        logger.warn("io.read_error", `Failed to open artifact "${path.basename(safeDescName)}": ${msg}`, {
          tool: auditTool,
          entityId: desc.sessionId,
          error: opened.error,
        });
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "error",
          message: msg,
        });
        md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Error reading artifact: ${msg}\n\n---\n\n`;
      }
      continue;
    }

    const { stream, stats } = opened;

    if (mode === "overview") {
      try {
        const lineCount = await countLinesFromStream(stream);
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          sizeBytes: stats.size,
          mtimeMs: stats.mtimeMs,
          lineCount,
          source: desc.source,
          status: "ok",
          uri: fileUrl,
        });
        md += `- [${safeDescName}](${fileUrl}) (session: \`${desc.sessionId}\`, source: ${desc.source}, ${stats.size} bytes, ${lineCount} lines)\n`;
      } catch (e: unknown) {
        const msg = redactPaths(getErrorMessage(e));
        logger.warn("io.read_error", `Failed to inspect artifact "${path.basename(safeDescName)}": ${msg}`, {
          tool: auditTool,
          entityId: desc.sessionId,
          error: e,
        });
        items.push({
          sessionId: desc.sessionId,
          filename: safeDescName,
          source: desc.source,
          status: "error",
          message: msg,
        });
      }
      continue;
    }

    // mode === "read": enforce explicit refusal on unbounded inline dumps exceeding maxInlineBytes.
    if (stats.size > maxInlineBytes && !hasBoundedRead) {
      stream.destroy();
      refused = true;
      const guidance = `Artifact "${safeDescName}" is ${stats.size} bytes (exceeds ${maxInlineBytes} byte inline limit). Pass startLine/endLine, headingsOnly: true, matchText, maxTotalChars, or output to read safely.`;
      logger.warn(
        "security.artifact_oversized",
        `Refused unbounded inline read for "${path.basename(safeDescName)}" (${stats.size} bytes > ${maxInlineBytes} bytes).`,
        {
          tool: auditTool,
          entityId: desc.sessionId,
        },
      );
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        sizeBytes: stats.size,
        mtimeMs: stats.mtimeMs,
        source: desc.source,
        status: "refused",
        uri: fileUrl,
        message: guidance,
      });
      md += `## File: [${safeDescName}](${fileUrl}) (Session: ${desc.sessionId})\n\n> [!WARNING]\n> ${guidance}\n\n---\n\n`;
      continue;
    }

    // Stream lines using raw Buffer chunk scanning with strict byte/char ceilings and early exit.
    const emittedLines: string[] = [];
    let emittedBytes = 0;
    let emittedChars = 0;
    let lineTruncatedAny = false;
    let budgetHit = false;
    let nextLine: number | undefined;
    const prefixLineNumbers = Boolean(options.headingsOnly || trimmedMatchText);

    try {
      await scanStreamLines(stream, maxLineBytes, (line, lineNumber, lineTruncated) => {
        if (startLine !== undefined && lineNumber < startLine) {
          return true;
        }
        if (endLine !== undefined && lineNumber > endLine) {
          return false;
        }

        if (options.headingsOnly && !ATX_HEADING_RE.test(line)) {
          return true;
        }
        if (needleLower !== undefined && !line.toLowerCase().includes(needleLower)) {
          return true;
        }

        if (lineTruncated) {
          lineTruncatedAny = true;
        }

        const formatted = prefixLineNumbers ? `L${lineNumber}: ${line}` : line;
        const sep = emittedLines.length > 0 ? 1 : 0;

        if (enforceInlineByteCap) {
          const lineByteLen = Buffer.byteLength(formatted, "utf-8");
          if (emittedBytes + sep + lineByteLen > maxInlineBytes) {
            if (emittedLines.length === 0) {
              const sliced = sliceSafeUtf8Bytes(formatted, maxInlineBytes);
              emittedLines.push(sliced);
              emittedBytes += Buffer.byteLength(sliced, "utf-8");
              nextLine = lineNumber + 1;
            } else {
              nextLine = lineNumber;
            }
            budgetHit = true;
            return false;
          }
          emittedLines.push(formatted);
          emittedBytes += sep + lineByteLen;
          return true;
        }

        if (hasPositiveMaxTotalChars && typeof options.maxTotalChars === "number") {
          if (emittedChars + sep + formatted.length > options.maxTotalChars) {
            if (emittedLines.length === 0) {
              const sliced = sliceSafeUtf16CodeUnits(formatted, options.maxTotalChars);
              emittedLines.push(sliced);
              emittedChars += sliced.length;
              nextLine = lineNumber + 1;
            } else {
              nextLine = lineNumber;
            }
            budgetHit = true;
            return false;
          }
          emittedLines.push(formatted);
          emittedChars += sep + formatted.length;
          return true;
        }

        emittedLines.push(formatted);
        return true;
      });
    } catch (e: unknown) {
      const msg = redactPaths(getErrorMessage(e));
      logger.warn("io.read_error", `Failed to read artifact "${path.basename(safeDescName)}": ${msg}`, {
        tool: auditTool,
        entityId: desc.sessionId,
        error: e,
      });
      items.push({
        sessionId: desc.sessionId,
        filename: safeDescName,
        source: desc.source,
        status: "error",
        message: msg,
      });
      md += `## File: ${safeDescName} (Session: ${desc.sessionId})\n\n> [!WARNING]\n> Error reading artifact: ${msg}\n\n---\n\n`;
      continue;
    }

    if (lineTruncatedAny) {
      warnings.push({
        code: "FIELD_TRUNCATED",
        message: `One or more lines in "${safeDescName}" exceeded maxLineBytes (${maxLineBytes}) and were truncated.`,
      });
    }
    if (budgetHit) {
      globalNextLine = nextLine;
      warnings.push({
        code: "FIELD_TRUNCATED",
        message: `Output for "${safeDescName}" truncated at inline limit; pass startLine=${nextLine} to continue.`,
      });
    }

    const body = emittedLines.join("\n");
    items.push({
      sessionId: desc.sessionId,
      filename: safeDescName,
      sizeBytes: stats.size,
      mtimeMs: stats.mtimeMs,
      source: desc.source,
      status: "ok",
      uri: fileUrl,
    });

    md += `## File: [${safeDescName}](${fileUrl}) (Session: ${desc.sessionId})\n\n`;
    if (body.length > 0) {
      md += `${wrapMarkdownFence(body, "markdown")}\n\n`;
    } else if (trimmedMatchText) {
      md += `*No lines matching "${sanitizeDisplay(trimmedMatchText)}".*\n\n`;
    } else if (options.headingsOnly) {
      md += `*No markdown headings found.*\n\n`;
    } else {
      md += `${wrapMarkdownFence("", "markdown")}\n\n`;
    }
    if (budgetHit && nextLine !== undefined) {
      md += `*[truncated: pass startLine=${nextLine} to continue]*\n\n`;
    }
    md += "---\n\n";
  }

  if (trimmedOutput) {
    const writeRes = writeConfinedOutput(md, trimmedOutput, `artifacts_${canonicalSessionId}.md`, {
      config: options.config,
      adapters,
      tool: auditTool,
      format: "markdown",
    });
    if (!writeRes.ok) {
      return {
        isError: true,
        errorCode: writeRes.code,
        text: writeRes.error,
        items,
        warnings,
        ...(globalNextLine !== undefined ? { nextLine: globalNextLine } : {}),
      };
    }
    return {
      text: writeRes.message,
      items,
      warnings,
      ...(globalNextLine !== undefined ? { nextLine: globalNextLine } : {}),
    };
  }

  return {
    ...(refused ? { isError: true, errorCode: "INVALID_ARGUMENT" as const } : {}),
    text: md,
    items,
    warnings,
    ...(globalNextLine !== undefined ? { nextLine: globalNextLine } : {}),
  };
}

export type ReadSingleArtifactResult =
  { ok: true; content: string; sizeBytes: number; uri: string } | { ok: false; code: ToolErrorCode; error: string };

/**
 * Reads a single top-level markdown artifact by exact basename match for MCP resource URIs.
 * Reuses all symlink/containment/extension guards, streams bytes without fs.readFileSync,
 * and refuses files exceeding maxInlineBytes with actionable inspect_session guidance.
 */
export async function readSingleSessionArtifact(
  sessionId: string,
  filename: string,
  deps?: ArtifactReaderDeps,
  options?: { maxInlineBytes?: number },
): Promise<ReadSingleArtifactResult> {
  const auditTool = deps?.tool ?? "resource:artifact";
  const store = deps?.store ?? getStore();
  const adapters = deps?.adapters;
  const maxInlineBytes = assertPositiveSafeInt(
    options?.maxInlineBytes,
    "maxInlineBytes",
    DEFAULT_MAX_INLINE_ARTIFACT_BYTES,
  );

  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    logger.warn("security.path_blocked", `Blocked invalid sessionId in ${auditTool}.`, { tool: auditTool });
    return { ok: false, code: "INVALID_ARGUMENT", error: "Invalid sessionId format." };
  }

  const nameValidation = validateArtifactFilename(filename);
  if (!nameValidation.ok) {
    logger.warn("security.path_blocked", `Blocked invalid artifact filename in ${auditTool}: ${nameValidation.error}`, {
      tool: auditTool,
      entityId: sessionId,
    });
    return { ok: false, code: nameValidation.code, error: nameValidation.error };
  }

  const safeName = sanitizeDisplay(nameValidation.filename);
  const resolvedPaths = resolveArtifactDirsForSession(sessionId, store, undefined, adapters);
  if (!resolvedPaths || !fs.existsSync(resolvedPaths.brainDir)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      error: `Artifact "${safeName}" not found for session "${sessionId}".`,
    };
  }

  let realBrainDir: string;
  let realSessionDir: string;
  try {
    realBrainDir = fs.realpathSync(resolvedPaths.brainDir);
    const sessionLstat = fs.lstatSync(resolvedPaths.sessionDir);
    if (sessionLstat.isSymbolicLink()) {
      logger.warn("security.symlink_blocked", `Blocked symlinked artifact directory for session "${sessionId}".`, {
        tool: auditTool,
        entityId: sessionId,
      });
      return { ok: false, code: "PATH_BLOCKED", error: "Symlink blocked for artifact directory." };
    }
    realSessionDir = fs.realpathSync(resolvedPaths.sessionDir);
  } catch (e: unknown) {
    if (isEnoentError(e)) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        error: `Artifact "${safeName}" not found for session "${sessionId}".`,
      };
    }
    return { ok: false, code: "IO_ERROR", error: redactPaths(getErrorMessage(e)) };
  }

  if (!isPathContained(realSessionDir, realBrainDir) || realSessionDir === realBrainDir) {
    logger.warn("security.path_blocked", `Blocked artifact directory escape for session "${sessionId}".`, {
      tool: auditTool,
      entityId: sessionId,
    });
    return { ok: false, code: "PATH_BLOCKED", error: "Path traversal blocked." };
  }

  const segCheck = checkPathSegmentsNoSymlink(realSessionDir, nameValidation.filename);
  if (!segCheck.ok) {
    if (segCheck.kind === "symlink") {
      logger.warn("security.symlink_blocked", `Blocked symlink artifact "${safeName}".`, {
        tool: auditTool,
        entityId: sessionId,
      });
      return { ok: false, code: "PATH_BLOCKED", error: `Symlink blocked for artifact "${safeName}".` };
    }
    if (segCheck.kind === "traversal") {
      return { ok: false, code: "PATH_BLOCKED", error: "Path traversal blocked." };
    }
    if (segCheck.kind === "enoent") {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        error: `Artifact "${safeName}" not found for session "${sessionId}".`,
      };
    }
    if (segCheck.kind === "not_file") {
      return { ok: false, code: "PATH_BLOCKED", error: `Target "${safeName}" is not a regular file.` };
    }
    return { ok: false, code: "IO_ERROR", error: redactPaths(getErrorMessage(segCheck.error)) };
  }

  let realTargetPath: string;
  try {
    realTargetPath = fs.realpathSync(segCheck.candidatePath);
  } catch (e: unknown) {
    return { ok: false, code: "IO_ERROR", error: redactPaths(getErrorMessage(e)) };
  }

  if (
    !isPathContained(realTargetPath, realBrainDir) ||
    !isPathContained(realTargetPath, realSessionDir) ||
    realTargetPath.toLowerCase() === realSessionDir.toLowerCase()
  ) {
    logger.warn("security.path_blocked", `Blocked resolved path escape for artifact "${safeName}".`, {
      tool: auditTool,
      entityId: sessionId,
    });
    return { ok: false, code: "PATH_BLOCKED", error: "Path traversal blocked." };
  }

  if (path.extname(realTargetPath).toLowerCase() !== ".md") {
    logger.warn("security.extension_blocked", `Blocked non-markdown artifact "${path.basename(realTargetPath)}".`, {
      tool: auditTool,
      entityId: sessionId,
    });
    return { ok: false, code: "PATH_BLOCKED", error: "Only .md files are allowed." };
  }

  const opened = openSafeArtifactReadStream(realTargetPath);
  if (!opened.ok) {
    if (opened.kind === "symlink") {
      logger.warn("security.symlink_blocked", `Blocked symlink artifact "${safeName}".`, {
        tool: auditTool,
        entityId: sessionId,
      });
      return { ok: false, code: "PATH_BLOCKED", error: `Symlink blocked for artifact "${safeName}".` };
    }
    if (opened.kind === "not_file") {
      return { ok: false, code: "PATH_BLOCKED", error: `Target "${safeName}" is not a regular file.` };
    }
    return { ok: false, code: "IO_ERROR", error: redactPaths(getErrorMessage(opened.error)) };
  }

  const { stream, stats } = opened;
  if (stats.size > maxInlineBytes) {
    stream.destroy();
    const guidance = `Artifact "${safeName}" is ${stats.size} bytes (exceeds ${maxInlineBytes} byte inline limit). Use inspect_session with view: "artifacts", artifactName: "${safeName}", and startLine/endLine, headingsOnly: true, matchText, or output to read safely.`;
    logger.warn(
      "security.artifact_oversized",
      `Refused oversized resource read for "${safeName}" (${stats.size} bytes > ${maxInlineBytes} bytes).`,
      { tool: auditTool, entityId: sessionId },
    );
    return { ok: false, code: "INVALID_ARGUMENT", error: guidance };
  }

  const chunks: Buffer[] = [];
  let totalRead = 0;
  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalRead += chunk.length;
      if (totalRead > maxInlineBytes) {
        stream.destroy();
        const guidance = `Artifact "${safeName}" exceeds ${maxInlineBytes} byte inline limit. Use inspect_session with view: "artifacts", artifactName: "${safeName}", and startLine/endLine, headingsOnly: true, matchText, or output to read safely.`;
        return { ok: false, code: "INVALID_ARGUMENT", error: guidance };
      }
      chunks.push(chunk);
    }
  } catch (e: unknown) {
    return { ok: false, code: "IO_ERROR", error: redactPaths(getErrorMessage(e)) };
  } finally {
    stream.destroy();
  }

  return {
    ok: true,
    content: Buffer.concat(chunks, totalRead).toString("utf-8"),
    sizeBytes: totalRead,
    uri: pathToFileURL(realTargetPath).href,
  };
}
