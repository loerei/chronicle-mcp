import os from "node:os";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface SerializedError {
  message: string;
  code?: string;
  stack?: string;
  cause?: SerializedError;
}

export interface LogRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  tool?: string;
  entityId?: string;
  code?: string;
  message: string;
  cause?: SerializedError;
  stack?: string;
}

export interface LogOptions {
  tool?: string;
  entityId?: string;
  code?: string;
  error?: unknown;
  includeStack?: boolean;
}

export type LogWriter = (line: string) => void;

const MAX_CAUSE_DEPTH = 5;

const GENERIC_HOME_PATH_RE =
  /(?:[A-Za-z]:\\Users\\[^\\\s"'`]+|\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+)(?:[\\/][^\s"'`]+)*/g;

function extractBasename(matchedPath: string): string {
  const normalized = matchedPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const base = path.posix.basename(normalized);
  return base || "<home>";
}

export function redactPaths(text: string): string {
  if (!text) return text;
  let result = text;

  const homeDir = os.homedir();
  if (homeDir) {
    const escapedFwd = homeDir.replaceAll("\\", "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escapedBack = homeDir.replaceAll("/", "\\").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const homeRe = new RegExp(`(?:${escapedBack}|${escapedFwd})(?:[\\\\/][^\\s"'\`]+)*`, "gi");
    result = result.replace(homeRe, (match) => extractBasename(match));
  }

  result = result.replace(GENERIC_HOME_PATH_RE, (match) => extractBasename(match));
  return result;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function normalizeError(err: unknown, depth = 0, seen?: WeakSet<object>): SerializedError {
  if (err === null) {
    return { message: "null" };
  }
  if (err === undefined) {
    return { message: "undefined" };
  }
  if (typeof err === "string") {
    return { message: redactPaths(err) };
  }
  if (typeof err !== "object") {
    return { message: redactPaths(String(err)) };
  }

  const visited = seen ?? new WeakSet<object>();
  if (visited.has(err)) {
    return { message: "[Circular error reference]" };
  }
  visited.add(err);

  if (err instanceof Error) {
    const errWithCode = err as NodeJS.ErrnoException;
    const serialized: SerializedError = {
      message: redactPaths(err.message),
    };
    if (typeof errWithCode.code === "string" && errWithCode.code.length > 0) {
      serialized.code = errWithCode.code;
    }
    if (typeof err.stack === "string" && err.stack.length > 0) {
      serialized.stack = redactPaths(err.stack);
    }
    if ("cause" in err && err.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
      serialized.cause = normalizeError(err.cause, depth + 1, visited);
    }
    return serialized;
  }

  const record = err as Record<string, unknown>;
  const rawMessage = typeof record.message === "string" ? record.message : safeStringify(err);
  const serialized: SerializedError = {
    message: redactPaths(rawMessage),
  };
  if (typeof record.code === "string" && record.code.length > 0) {
    serialized.code = record.code;
  }
  if (record.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    serialized.cause = normalizeError(record.cause, depth + 1, visited);
  }
  return serialized;
}

export function getErrorMessage(err: unknown): string {
  return normalizeError(err).message;
}

export function isEnoentError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT";
}

export interface Logger {
  debug(event: string, message: string, options?: LogOptions): void;
  info(event: string, message: string, options?: LogOptions): void;
  warn(event: string, message: string, options?: LogOptions): void;
  error(event: string, message: string, options?: LogOptions): void;
}

export function createLogger(writer: LogWriter = (line) => process.stderr.write(line)): Logger {
  const emit = (level: LogLevel, event: string, message: string, options?: LogOptions): void => {
    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      event,
      message: redactPaths(message),
    };

    if (options?.tool !== undefined) {
      record.tool = options.tool;
    }
    if (options?.entityId !== undefined) {
      record.entityId = options.entityId;
    }

    let resolvedCode = options?.code;
    if (options && "error" in options && options.error !== undefined) {
      const normalized = normalizeError(options.error);
      if (resolvedCode === undefined && normalized.code !== undefined) {
        resolvedCode = normalized.code;
      }
      record.cause = {
        message: normalized.message,
        ...(normalized.code ? { code: normalized.code } : {}),
        ...(normalized.cause ? { cause: normalized.cause } : {}),
      };
      if (options.includeStack && normalized.stack !== undefined) {
        record.stack = normalized.stack;
      }
    }

    if (resolvedCode !== undefined) {
      record.code = resolvedCode;
    }

    writer(`${JSON.stringify(record)}\n`);
  };

  return {
    debug: (event, message, options) => emit("debug", event, message, options),
    info: (event, message, options) => emit("info", event, message, options),
    warn: (event, message, options) => emit("warn", event, message, options),
    error: (event, message, options) => emit("error", event, message, options),
  };
}

export const logger: Logger = createLogger();
