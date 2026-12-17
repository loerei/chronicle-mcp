import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface OpenDatabaseOptions {
  busyTimeoutMs?: number; // default: 5000
  quickCheckMaxBytes?: number; // default: 64 * 1024 * 1024 (64 MiB)
  cacheSizeKiB?: number; // default: 65536 (PRAGMA cache_size = -65536)
  mmapSizeBytes?: number; // default: 268435456 (256 MiB)
  journalSizeLimitBytes?: number; // default: 67108864 (64 MiB)
}

interface ResolvedOpenDatabaseOptions {
  busyTimeoutMs: number;
  quickCheckMaxBytes: number;
  cacheSizeKiB: number;
  mmapSizeBytes: number;
  journalSizeLimitBytes: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_QUICK_CHECK_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_CACHE_SIZE_KIB = 65536;
const DEFAULT_MMAP_SIZE_BYTES = 268435456;
const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 67108864;

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const TRANSIENT_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function assertNonNegativeSafeInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `Invalid OpenDatabaseOptions.${name}: expected non-negative safe integer, got ${String(value)}`,
    );
  }
  return value;
}

function resolveOpenDatabaseOptions(options?: OpenDatabaseOptions): ResolvedOpenDatabaseOptions {
  return {
    busyTimeoutMs: assertNonNegativeSafeInteger("busyTimeoutMs", options?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS),
    quickCheckMaxBytes: assertNonNegativeSafeInteger(
      "quickCheckMaxBytes",
      options?.quickCheckMaxBytes ?? DEFAULT_QUICK_CHECK_MAX_BYTES,
    ),
    cacheSizeKiB: assertNonNegativeSafeInteger("cacheSizeKiB", options?.cacheSizeKiB ?? DEFAULT_CACHE_SIZE_KIB),
    mmapSizeBytes: assertNonNegativeSafeInteger("mmapSizeBytes", options?.mmapSizeBytes ?? DEFAULT_MMAP_SIZE_BYTES),
    journalSizeLimitBytes: assertNonNegativeSafeInteger(
      "journalSizeLimitBytes",
      options?.journalSizeLimitBytes ?? DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
    ),
  };
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function getRawSqliteErrorCode(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "errcode" in err) {
    const errcode = (err as { errcode?: unknown }).errcode;
    if (typeof errcode === "number" && Number.isFinite(errcode)) {
      return errcode;
    }
  }
  return undefined;
}

function getSqlitePrimaryErrorCode(err: unknown): number | undefined {
  const raw = getRawSqliteErrorCode(err);
  return raw !== undefined ? raw & 0xff : undefined;
}

function closeQuietly(db: DatabaseSync | undefined): void {
  if (!db) return;
  try {
    if (db.isOpen) {
      db.close();
    }
  } catch {
    // Ignore close failures during error cleanup/quarantine
  }
}

function getFileSizeIfExists(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return 0;
    }
    throw err;
  }
}

export function renameWithRetrySync(src: string, dst: string, maxAttempts = 5, baseDelayMs = 25): void {
  const attempts = Number.isFinite(maxAttempts) ? Math.max(1, Math.floor(maxAttempts)) : 1;
  const waitBuf = baseDelayMs > 0 ? new Int32Array(new SharedArrayBuffer(4)) : null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      const code = getErrorCode(err);
      if (code === "ENOENT") {
        return;
      }
      const isTransient = code !== undefined && TRANSIENT_RENAME_CODES.has(code);
      if (!isTransient || attempt === attempts - 1) {
        throw err;
      }
      if (waitBuf && baseDelayMs > 0) {
        const delayMs = baseDelayMs * 2 ** Math.min(attempt, 20);
        Atomics.wait(waitBuf, 0, 0, delayMs);
      }
    }
  }
}

function quarantineCorruptDatabase(
  dbPath: string,
  reason: "SQLITE_CORRUPT" | "SQLITE_NOTADB" | "quick_check_failed",
  errcode: number | undefined,
  detail: string | undefined,
): void {
  const suffix = `.corrupt.${Date.now()}.${process.pid}`;
  const quarantinedPath = `${dbPath}${suffix}`;

  renameWithRetrySync(dbPath, quarantinedPath);
  renameWithRetrySync(`${dbPath}-wal`, `${dbPath}-wal${suffix}`);
  renameWithRetrySync(`${dbPath}-shm`, `${dbPath}-shm${suffix}`);
  renameWithRetrySync(`${dbPath}-journal`, `${dbPath}-journal${suffix}`);

  console.error("[Chronicle DB] Quarantined corrupt database:", {
    operation: "openDatabase.quarantine",
    reason,
    errcode,
    detail,
    quarantinedPath,
    timestamp: new Date().toISOString(),
  });
}

function applyConnectionPragmas(db: DatabaseSync, isFileBacked: boolean, options: ResolvedOpenDatabaseOptions): void {
  // 1. busy_timeout MUST run before journal_mode = WAL
  db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs};`);
  // 2. journal_mode = WAL (file-backed DBs only)
  if (isFileBacked) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  // 3. foreign_keys = ON
  db.exec("PRAGMA foreign_keys = ON;");
  // 4. synchronous = NORMAL
  db.exec("PRAGMA synchronous = NORMAL;");
  // 5. cache_size = -<cacheSizeKiB>
  db.exec(`PRAGMA cache_size = -${options.cacheSizeKiB};`);
  // 6. temp_store = MEMORY
  db.exec("PRAGMA temp_store = MEMORY;");
  // 7. mmap_size (file-backed DBs only)
  if (isFileBacked) {
    db.exec(`PRAGMA mmap_size = ${options.mmapSizeBytes};`);
  }
  // 8. recursive_triggers = ON
  db.exec("PRAGMA recursive_triggers = ON;");
  // 9. journal_size_limit (file-backed DBs only)
  if (isFileBacked) {
    db.exec(`PRAGMA journal_size_limit = ${options.journalSizeLimitBytes};`);
  }
}

export function openDatabase(dbPath: string, options?: OpenDatabaseOptions): DatabaseSync {
  const resolved = resolveOpenDatabaseOptions(options);
  const isFileBacked = dbPath !== ":memory:";

  if (isFileBacked) {
    const dir = path.dirname(dbPath);
    if (dir) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath);
      applyConnectionPragmas(db, isFileBacked, resolved);

      if (isFileBacked) {
        const fileSize = getFileSizeIfExists(dbPath);
        if (fileSize <= resolved.quickCheckMaxBytes) {
          const rows = db.prepare("PRAGMA quick_check(1);").all() as Array<{ quick_check?: string }>;
          const checkResult = rows[0]?.quick_check;
          if (rows.length !== 1 || checkResult !== "ok") {
            const detail = checkResult ?? "PRAGMA quick_check(1) returned unexpected result";
            if (attempt === 0) {
              closeQuietly(db);
              db = undefined;
              quarantineCorruptDatabase(dbPath, "quick_check_failed", undefined, detail);
              continue;
            }
            throw new Error(`Database quick_check failed after quarantine recovery: ${detail}`);
          }
        }
      }

      return db;
    } catch (err) {
      closeQuietly(db);
      db = undefined;

      const primaryCode = getSqlitePrimaryErrorCode(err);
      const isCorrupt = primaryCode === SQLITE_CORRUPT || primaryCode === SQLITE_NOTADB;
      if (isFileBacked && isCorrupt && attempt === 0) {
        const reason = primaryCode === SQLITE_CORRUPT ? "SQLITE_CORRUPT" : "SQLITE_NOTADB";
        const detail = err instanceof Error ? err.message : String(err);
        quarantineCorruptDatabase(dbPath, reason, getRawSqliteErrorCode(err), detail);
        continue;
      }

      throw err;
    }
  }

  throw new Error(`Failed to open database at ${dbPath}`);
}

export function closeDatabase(db: DatabaseSync): void {
  if (!db.isOpen) return;
  try {
    let isFileBacked = false;
    try {
      const dbList = db.prepare("PRAGMA database_list;").all() as Array<{ name: string; file: string }>;
      isFileBacked = dbList.some((entry) => entry.name === "main" && Boolean(entry.file));
    } catch (err) {
      console.error("[Chronicle DB] closeDatabase database_list failed:", {
        operation: "closeDatabase.database_list",
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    }

    try {
      db.exec("PRAGMA optimize;");
    } catch (err) {
      console.error("[Chronicle DB] closeDatabase pragma failed:", {
        operation: "closeDatabase.optimize",
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    }

    if (isFileBacked) {
      try {
        const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as
          | { busy?: number; log?: number; checkpointed?: number }
          | undefined;
        if (row && row.busy !== 0) {
          console.error("[Chronicle DB] closeDatabase WAL checkpoint busy:", {
            operation: "closeDatabase.wal_checkpoint",
            busy: row.busy,
            log: row.log,
            checkpointed: row.checkpointed,
            timestamp: new Date().toISOString(),
          });
        }
      } catch (err) {
        console.error("[Chronicle DB] closeDatabase pragma failed:", {
          operation: "closeDatabase.wal_checkpoint",
          error: err instanceof Error ? err.message : String(err),
          timestamp: new Date().toISOString(),
        });
      }
    }
  } finally {
    db.close();
  }
}
