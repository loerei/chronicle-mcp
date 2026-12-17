import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteHistoryStore } from "../db.js";
import { LATEST_SCHEMA_VERSION, type Migration, runMigrations } from "../storage/migrations.js";
import { closeDatabase, openDatabase, renameWithRetrySync } from "../storage/pragmas.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "chronicle-storage-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup
      }
    }
  }
});

describe("Storage Bootstrap — PRAGMAs, Options, Quarantine & Shutdown", () => {
  it("does not invoke fs.mkdirSync on src/db.ts module import and creates nested parent dirs on demand", async () => {
    vi.resetModules();
    const fakeHome = createTempDir("chronicle-fake-home-");
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    const mkdirSpy = vi.spyOn(fs, "mkdirSync");

    await import("../db.js");

    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(fakeHome, ".config", "chronicle-mcp"))).toBe(false);

    mkdirSpy.mockRestore();

    const nestedDir = createTempDir("chronicle-nested-");
    const nestedDbPath = path.join(nestedDir, "nested", "sub", "test.db");
    const db = openDatabase(nestedDbPath);
    try {
      expect(fs.existsSync(path.dirname(nestedDbPath))).toBe(true);
      expect(db.prepare("SELECT 1 AS ok;").get()).toEqual({ ok: 1 });
    } finally {
      closeDatabase(db);
    }
  });

  it("applies all 9 PRAGMAs with busy_timeout strictly before journal_mode = WAL", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "pragmas.db");
    const executedSql: string[] = [];
    const origExec = DatabaseSync.prototype.exec;

    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      executedSql.push(sql);
      return origExec.call(this, sql);
    });

    const db = openDatabase(dbPath);
    try {
      const busyIdx = executedSql.findIndex((s) => /PRAGMA\s+busy_timeout\s*=\s*5000/i.test(s));
      const walIdx = executedSql.findIndex((s) => /PRAGMA\s+journal_mode\s*=\s*WAL/i.test(s));
      expect(busyIdx).toBeGreaterThanOrEqual(0);
      expect(walIdx).toBeGreaterThan(busyIdx);

      expect(db.prepare("PRAGMA busy_timeout;").get()).toEqual({ timeout: 5000 });
      expect(db.prepare("PRAGMA journal_mode;").get()).toEqual({ journal_mode: "wal" });
      expect(db.prepare("PRAGMA foreign_keys;").get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare("PRAGMA synchronous;").get()).toEqual({ synchronous: 1 });
      expect(db.prepare("PRAGMA cache_size;").get()).toEqual({ cache_size: -65536 });
      expect(db.prepare("PRAGMA temp_store;").get()).toEqual({ temp_store: 2 });
      expect(db.prepare("PRAGMA mmap_size;").get()).toEqual({ mmap_size: 268435456 });
      expect(db.prepare("PRAGMA recursive_triggers;").get()).toEqual({ recursive_triggers: 1 });
      expect(db.prepare("PRAGMA journal_size_limit;").get()).toEqual({ journal_size_limit: 67108864 });
    } finally {
      closeDatabase(db);
    }
  });

  it("applies injected OpenDatabaseOptions, preserves explicit 0 via nullish coalescing, and rejects invalid numbers", () => {
    const dir = createTempDir();
    const customPath = path.join(dir, "custom.db");
    const dbCustom = openDatabase(customPath, {
      busyTimeoutMs: 50,
      cacheSizeKiB: 1024,
      mmapSizeBytes: 0,
      journalSizeLimitBytes: 0,
    });
    try {
      expect(dbCustom.prepare("PRAGMA busy_timeout;").get()).toEqual({ timeout: 50 });
      expect(dbCustom.prepare("PRAGMA cache_size;").get()).toEqual({ cache_size: -1024 });
      expect(dbCustom.prepare("PRAGMA mmap_size;").get()).toEqual({ mmap_size: 0 });
      expect(dbCustom.prepare("PRAGMA journal_size_limit;").get()).toEqual({ journal_size_limit: 0 });
    } finally {
      closeDatabase(dbCustom);
    }

    const zeroPath = path.join(dir, "zero.db");
    const dbZero = openDatabase(zeroPath, {
      busyTimeoutMs: 0,
      quickCheckMaxBytes: 0,
      cacheSizeKiB: 0,
      mmapSizeBytes: 0,
      journalSizeLimitBytes: 0,
    });
    try {
      expect(dbZero.prepare("PRAGMA busy_timeout;").get()).toEqual({ timeout: 0 });
      expect(dbZero.prepare("PRAGMA cache_size;").get()).toEqual({ cache_size: 0 });
    } finally {
      closeDatabase(dbZero);
    }

    // Verify SqliteHistoryStore threads options without initDatabaseSchema clobbering them
    const storePath = path.join(dir, "store-opts.db");
    const store = new SqliteHistoryStore(storePath, { busyTimeoutMs: 50 });
    try {
      const innerDb = (store as unknown as { db: DatabaseSync }).db;
      expect(innerDb.prepare("PRAGMA busy_timeout;").get()).toEqual({ timeout: 50 });
    } finally {
      store.close();
    }

    const invalidValues = [-1, 1.5, 1e21, Number.NaN, Number.POSITIVE_INFINITY];
    for (const bad of invalidValues) {
      expect(() => openDatabase(":memory:", { busyTimeoutMs: bad })).toThrow(RangeError);
      expect(() => openDatabase(":memory:", { quickCheckMaxBytes: bad })).toThrow(RangeError);
      expect(() => openDatabase(":memory:", { cacheSizeKiB: bad })).toThrow(RangeError);
      expect(() => openDatabase(":memory:", { mmapSizeBytes: bad })).toThrow(RangeError);
      expect(() => openDatabase(":memory:", { journalSizeLimitBytes: bad })).toThrow(RangeError);
    }

    expect(() => new SqliteHistoryStore(":memory:", { busyTimeoutMs: -1 })).toThrow(RangeError);
  });

  it("closes opened handle before rethrowing non-corruption post-open errors in openDatabase", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "post-open-fail.db");
    const origExec = DatabaseSync.prototype.exec;

    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.includes("PRAGMA synchronous")) {
        const err = new Error("simulated SQLITE_READONLY") as Error & { errcode: number };
        err.errcode = 8;
        throw err;
      }
      return origExec.call(this, sql);
    });

    expect(() => openDatabase(dbPath)).toThrow("simulated SQLITE_READONLY");
    // Proves OS file handle was closed on Windows (rename would fail with EBUSY otherwise)
    expect(() => fs.renameSync(dbPath, `${dbPath}.renamed`)).not.toThrow();
  });

  it("retries transient Windows EBUSY errors in renameWithRetrySync and rethrows on exhaustion", () => {
    const dir = createTempDir();
    const src = path.join(dir, "a.db");
    const dst = path.join(dir, "b.db");
    fs.writeFileSync(src, "payload");

    const origRename = fs.renameSync;
    let callCount = 0;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      callCount++;
      if (callCount === 1) {
        const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origRename.call(fs, from, to);
    });

    renameWithRetrySync(src, dst, 3, 0);
    expect(callCount).toBe(2);
    expect(fs.existsSync(dst)).toBe(true);
    expect(fs.existsSync(src)).toBe(false);

    // Exhaustion rethrows EBUSY
    renameSpy.mockImplementation(() => {
      const err = new Error("EBUSY: permanently locked") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    });
    expect(() => renameWithRetrySync(dst, src, 3, 0)).toThrow("EBUSY: permanently locked");
    expect(renameSpy).toHaveBeenCalledTimes(5); // 2 from retry success + 3 from exhaustion

    // Degenerate maxAttempts < 1 clamps to 1 and still invokes renameSync
    renameSpy.mockClear();
    expect(() => renameWithRetrySync(dst, src, 0, 0)).toThrow("EBUSY: permanently locked");
    expect(renameSpy).toHaveBeenCalledTimes(1);

    // ENOENT returns silently
    renameSpy.mockRestore();
    expect(() =>
      renameWithRetrySync(path.join(dir, "missing-sidecar"), path.join(dir, "missing.corrupt"), 3, 0),
    ).not.toThrow();
  });

  it("gates quick_check(1) by quickCheckMaxBytes on page-2 corruption and quarantines DB plus -wal/-shm sidecars with stderr-only logging", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "page2-corrupt.db");

    // Create a ~36 KiB valid SQLite database
    const seedDb = new DatabaseSync(dbPath);
    try {
      seedDb.exec("PRAGMA page_size = 4096;");
      seedDb.exec("BEGIN;");
      seedDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
      const stmt = seedDb.prepare("INSERT INTO items (body) VALUES (?);");
      const payload = "x".repeat(500);
      for (let i = 0; i < 50; i++) {
        stmt.run(`${i}-${payload}`);
      }
      seedDb.exec("COMMIT;");
    } finally {
      seedDb.close();
    }

    const fileBytes = fs.readFileSync(dbPath);
    expect(fileBytes.length).toBeGreaterThan(8192);
    // Corrupt page 2 while keeping page-1 SQLite header intact
    fileBytes.fill(0xff, 4096, 4200);
    fs.writeFileSync(dbPath, fileBytes);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    // Threshold smaller than file size skips quick_check(1) -> zero quarantine files
    const dbSkipped = openDatabase(dbPath, { quickCheckMaxBytes: 1024 });
    try {
      const filesAfterSkip = fs.readdirSync(dir);
      expect(filesAfterSkip.some((f) => f.includes(".corrupt."))).toBe(false);
    } finally {
      dbSkipped.close();
    }

    // Seed companion -wal and -shm files right before threshold-enabled open
    fs.writeFileSync(`${dbPath}-wal`, "stale-wal-bytes");
    fs.writeFileSync(`${dbPath}-shm`, "stale-shm-bytes");

    const renameTargets: Array<{ from: string; to: string }> = [];
    const origRename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renameTargets.push({ from: String(from), to: String(to) });
      return origRename.call(fs, from, to);
    });

    // Threshold larger than file size runs quick_check(1) -> quarantines db + sidecars
    const dbRecovered = openDatabase(dbPath, { quickCheckMaxBytes: 1024 * 1024 });
    try {
      const filesAfterRecovery = fs.readdirSync(dir);
      const corruptDbFiles = filesAfterRecovery.filter((f) => f.startsWith("page2-corrupt.db.corrupt."));
      expect(corruptDbFiles).toHaveLength(1);

      // Verify quarantine attempted to move dbPath plus -wal, -shm, and -journal sidecars
      // (SQLite 3.54+ may unlink attached -wal/-shm during db.close() before rename runs)
      expect(renameTargets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            from: dbPath,
            to: expect.stringMatching(/page2-corrupt\.db\.corrupt\.\d+\.\d+$/),
          }),
          expect.objectContaining({
            from: `${dbPath}-wal`,
            to: expect.stringMatching(/page2-corrupt\.db-wal\.corrupt\.\d+\.\d+$/),
          }),
          expect.objectContaining({
            from: `${dbPath}-shm`,
            to: expect.stringMatching(/page2-corrupt\.db-shm\.corrupt\.\d+\.\d+$/),
          }),
          expect.objectContaining({
            from: `${dbPath}-journal`,
            to: expect.stringMatching(/page2-corrupt\.db-journal\.corrupt\.\d+\.\d+$/),
          }),
        ]),
      );

      // Verify no stale -wal/-shm bytes survive in the freshly initialized DB
      if (fs.existsSync(`${dbPath}-wal`)) {
        expect(fs.readFileSync(`${dbPath}-wal`, "utf8")).not.toContain("stale-wal-bytes");
      }
      if (fs.existsSync(`${dbPath}-shm`)) {
        expect(fs.readFileSync(`${dbPath}-shm`, "utf8")).not.toContain("stale-shm-bytes");
      }

      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Quarantined corrupt database:",
        expect.objectContaining({
          operation: "openDatabase.quarantine",
          reason: expect.stringMatching(/^(quick_check_failed|SQLITE_CORRUPT)$/),
          quarantinedPath: expect.stringContaining("page2-corrupt.db.corrupt."),
        }),
      );
      expect(logSpy).not.toHaveBeenCalled();
      expect(stdoutSpy).not.toHaveBeenCalled();

      // Fresh DB is usable
      dbRecovered.exec("CREATE TABLE fresh_check (id INTEGER PRIMARY KEY);");
      dbRecovered.exec("INSERT INTO fresh_check (id) VALUES (42);");
      expect(dbRecovered.prepare("SELECT id FROM fresh_check;").get()).toEqual({ id: 42 });
    } finally {
      closeDatabase(dbRecovered);
    }
  });

  it("quarantines SQLITE_NOTADB (errcode 26) header corruption plus companion -wal/-shm files", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "notadb.db");
    fs.writeFileSync(dbPath, "not a sqlite database");
    fs.writeFileSync(`${dbPath}-wal`, "stale-wal");
    fs.writeFileSync(`${dbPath}-shm`, "stale-shm");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const renameTargets: Array<{ from: string; to: string }> = [];
    const origRename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renameTargets.push({ from: String(from), to: String(to) });
      return origRename.call(fs, from, to);
    });

    const db = openDatabase(dbPath);
    try {
      const files = fs.readdirSync(dir);
      expect(files.filter((f) => f.startsWith("notadb.db.corrupt."))).toHaveLength(1);
      expect(renameTargets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            from: dbPath,
            to: expect.stringMatching(/notadb\.db\.corrupt\.\d+\.\d+$/),
          }),
          expect.objectContaining({
            from: `${dbPath}-wal`,
            to: expect.stringMatching(/notadb\.db-wal\.corrupt\.\d+\.\d+$/),
          }),
          expect.objectContaining({
            from: `${dbPath}-shm`,
            to: expect.stringMatching(/notadb\.db-shm\.corrupt\.\d+\.\d+$/),
          }),
          expect.objectContaining({
            from: `${dbPath}-journal`,
            to: expect.stringMatching(/notadb\.db-journal\.corrupt\.\d+\.\d+$/),
          }),
        ]),
      );

      if (fs.existsSync(`${dbPath}-wal`)) {
        expect(fs.readFileSync(`${dbPath}-wal`, "utf8")).not.toContain("stale-wal");
      }
      if (fs.existsSync(`${dbPath}-shm`)) {
        expect(fs.readFileSync(`${dbPath}-shm`, "utf8")).not.toContain("stale-shm");
      }

      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Quarantined corrupt database:",
        expect.objectContaining({
          operation: "openDatabase.quarantine",
          reason: "SQLITE_NOTADB",
          errcode: 26,
          quarantinedPath: expect.stringContaining("notadb.db.corrupt."),
        }),
      );
      expect(logSpy).not.toHaveBeenCalled();
      expect(stdoutSpy).not.toHaveBeenCalled();

      expect(db.prepare("SELECT 1 AS ok;").get()).toEqual({ ok: 1 });
    } finally {
      closeDatabase(db);
    }
  });

  it("physically moves surviving -wal, -shm, and -journal sidecars on SQLITE_CORRUPT quarantine", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "sidecars-corrupt.db");
    fs.writeFileSync(dbPath, "corrupt-main-bytes");
    fs.writeFileSync(`${dbPath}-wal`, "surviving-wal-bytes");
    fs.writeFileSync(`${dbPath}-shm`, "surviving-shm-bytes");
    fs.writeFileSync(`${dbPath}-journal`, "surviving-journal-bytes");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origExec = DatabaseSync.prototype.exec;
    let injected = false;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!injected && sql.includes("PRAGMA busy_timeout")) {
        injected = true;
        const err = new Error("database disk image is malformed") as Error & { errcode: number };
        err.errcode = 11; // SQLITE_CORRUPT
        throw err;
      }
      return origExec.call(this, sql);
    });

    const db = openDatabase(dbPath);
    try {
      const files = fs.readdirSync(dir);
      const qDb = files.find((f) => f.startsWith("sidecars-corrupt.db.corrupt."));
      const qWal = files.find((f) => f.startsWith("sidecars-corrupt.db-wal.corrupt."));
      const qShm = files.find((f) => f.startsWith("sidecars-corrupt.db-shm.corrupt."));
      const qJournal = files.find((f) => f.startsWith("sidecars-corrupt.db-journal.corrupt."));

      expect(qDb).toBeDefined();
      expect(qWal).toBeDefined();
      expect(qShm).toBeDefined();
      expect(qJournal).toBeDefined();

      expect(fs.readFileSync(path.join(dir, qDb as string), "utf8")).toBe("corrupt-main-bytes");
      expect(fs.readFileSync(path.join(dir, qWal as string), "utf8")).toBe("surviving-wal-bytes");
      expect(fs.readFileSync(path.join(dir, qShm as string), "utf8")).toBe("surviving-shm-bytes");
      expect(fs.readFileSync(path.join(dir, qJournal as string), "utf8")).toBe("surviving-journal-bytes");
      expect(fs.existsSync(`${dbPath}-journal`)).toBe(false);

      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Quarantined corrupt database:",
        expect.objectContaining({
          operation: "openDatabase.quarantine",
          reason: "SQLITE_CORRUPT",
          errcode: 11,
        }),
      );
      expect(db.prepare("SELECT 1 AS ok;").get()).toEqual({ ok: 1 });
    } finally {
      closeDatabase(db);
    }
  });

  it("truncates WAL on uncontended closeDatabase and supports :memory: DBs cleanly", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "uncontended.db");
    const db = openDatabase(dbPath);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);");
    db.exec("INSERT INTO t (val) VALUES ('hello'), ('world');");

    closeDatabase(db);

    expect(() => db.prepare("SELECT 1;")).toThrow();
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      expect(fs.statSync(walPath).size).toBe(0);
    }

    const memDb = openDatabase(":memory:");
    memDb.exec("CREATE TABLE m (id INTEGER);");
    expect(() => closeDatabase(memDb)).not.toThrow();
    expect(() => memDb.prepare("SELECT 1;")).toThrow();
  });

  it("logs pragma errors to stderr, still closes handle, and stays idempotent on double closeDatabase", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "pragma-throw.db");
    const db = openDatabase(dbPath);
    const origExec = db.exec.bind(db);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    vi.spyOn(db, "exec").mockImplementation((sql: string) => {
      if (sql.includes("PRAGMA optimize")) {
        throw new Error("optimize boom");
      }
      return origExec(sql);
    });

    closeDatabase(db);

    expect(errorSpy).toHaveBeenCalledWith(
      "[Chronicle DB] closeDatabase pragma failed:",
      expect.objectContaining({
        operation: "closeDatabase.optimize",
        error: "optimize boom",
      }),
    );
    expect(logSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(() => db.prepare("SELECT 1;")).toThrow();

    // Double-close must be a silent no-op
    errorSpy.mockClear();
    expect(() => closeDatabase(db)).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("logs structured stderr warning on contended WAL checkpoint (busy !== 0) without stdout writes", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "contended.db");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const db1 = openDatabase(dbPath, { busyTimeoutMs: 0 });
    db1.exec("CREATE TABLE wal_lock_test (id INTEGER PRIMARY KEY, val TEXT);");
    db1.exec("INSERT INTO wal_lock_test (val) VALUES ('seed');");

    const db2 = new DatabaseSync(dbPath);
    try {
      db2.exec("BEGIN;");
      db2.prepare("SELECT * FROM wal_lock_test;").all();
      db1.exec("INSERT INTO wal_lock_test (val) VALUES ('uncheckpointed');");

      closeDatabase(db1);

      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] closeDatabase WAL checkpoint busy:",
        expect.objectContaining({
          operation: "closeDatabase.wal_checkpoint",
          busy: 1,
        }),
      );
      expect(logSpy).not.toHaveBeenCalled();
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(() => db1.prepare("SELECT 1;")).toThrow();
    } finally {
      try {
        db2.exec("COMMIT;");
      } catch {
        // Ignore cleanup errors
      }
      try {
        db2.close();
      } catch {
        // Ignore cleanup errors
      }
      try {
        db1.close();
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  it("releases OS file handle on SqliteHistoryStore constructor migration failure (PRAGMA user_version = 999)", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "future-schema.db");

    const seedDb = openDatabase(dbPath);
    try {
      seedDb.exec("PRAGMA user_version = 999;");
    } finally {
      closeDatabase(seedDb);
    }

    expect(() => new SqliteHistoryStore(dbPath)).toThrow(/newer than supported schema version/i);
    // Immediately renaming proves the constructor deterministically closed the DatabaseSync handle (no Windows EBUSY)
    expect(() => fs.renameSync(dbPath, `${dbPath}.after-fail`)).not.toThrow();
    expect(fs.existsSync(`${dbPath}.after-fail`)).toBe(true);
  });
});

describe("Storage Migrations — Transactional PRAGMA user_version Runner", () => {
  it("executes migrations sequentially, advances PRAGMA user_version, and is idempotent on re-open", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "migrate-seq.db");
    const executionOrder: number[] = [];

    const migrations: Migration[] = [
      {
        version: 2,
        name: "add_notes_col",
        up: (db) => {
          executionOrder.push(2);
          db.exec("ALTER TABLE items ADD COLUMN notes TEXT DEFAULT '';");
        },
      },
      {
        version: 1,
        name: "create_items",
        up: (db) => {
          executionOrder.push(1);
          db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);");
          db.exec("INSERT INTO items (label) VALUES ('alpha');");
        },
      },
    ];

    const db1 = openDatabase(dbPath);
    try {
      runMigrations(db1, migrations);
      expect(executionOrder).toEqual([1, 2]);
      expect(db1.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 2 });
      expect(db1.prepare("SELECT label, notes FROM items;").all()).toEqual([{ label: "alpha", notes: "" }]);
    } finally {
      closeDatabase(db1);
    }

    // Re-open and re-run: must be completely idempotent (zero migrations executed)
    const db2 = openDatabase(dbPath);
    try {
      runMigrations(db2, migrations);
      expect(executionOrder).toEqual([1, 2]);
      expect(db2.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 2 });
    } finally {
      closeDatabase(db2);
    }
  });

  it("validates all migration versions before filtering pending versions or starting a transaction", () => {
    const db = openDatabase(":memory:");
    try {
      const invalidVersions = [0, -1, 1.5, Number.NaN, 1e21];
      for (const badVersion of invalidVersions) {
        const upSpy = vi.fn();
        const migrations: Migration[] = [
          {
            version: badVersion,
            name: "invalid_version",
            up: upSpy,
          },
        ];
        expect(() => runMigrations(db, migrations)).toThrow(RangeError);
        expect(upSpy).not.toHaveBeenCalled();
      }

      // Even when currentVersion === 1, an already-below-current version 0 must still fail with RangeError
      db.exec("PRAGMA user_version = 1;");
      const validThenInvalid: Migration[] = [
        { version: 0, name: "zero_entry", up: () => {} },
        { version: 2, name: "v2_entry", up: () => {} },
      ];
      expect(() => runMigrations(db, validThenInvalid)).toThrow(RangeError);
    } finally {
      closeDatabase(db);
    }
  });

  it("rejects downgraded databases where PRAGMA user_version > targetVersion", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1};`);
      expect(() => runMigrations(db)).toThrow(/newer than supported schema version/i);

      db.exec("PRAGMA user_version = 999;");
      expect(() => runMigrations(db)).toThrow(/999/);

      const injected: Migration[] = [{ version: 2, name: "v2", up: () => {} }];
      db.exec("PRAGMA user_version = 3;");
      expect(() => runMigrations(db, injected)).toThrow(
        /Database schema version \(3\) is newer than supported schema version \(2\)/,
      );
    } finally {
      closeDatabase(db);
    }
  });

  it("enforces PRAGMA foreign_key_check before COMMIT, rolls back violations, and reports table/parent details", () => {
    const db = openDatabase(":memory:");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      db.exec(`
        CREATE TABLE parents (id INTEGER PRIMARY KEY);
        CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id));
      `);

      const brokenMigration: Migration = {
        version: 1,
        name: "dangling_fk_migration",
        disableForeignKeys: true,
        up: (conn) => {
          conn.exec("INSERT INTO children (id, parent_id) VALUES (10, 999);");
        },
      };

      expect(() => runMigrations(db, [brokenMigration])).toThrow(
        /Migration v1 \(dangling_fk_migration\) failed:.*PRAGMA foreign_key_check failed.*1 violation\(s\).*children\(rowid=10 -> parents/,
      );

      // Transaction rolled back and user_version did not advance
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 0 });
      expect(db.prepare("SELECT COUNT(*) AS cnt FROM children;").get()).toEqual({ cnt: 0 });
      // foreign_keys restored to ON in finally
      expect(db.prepare("PRAGMA foreign_keys;").get()).toEqual({ foreign_keys: 1 });
      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Migration failed:",
        expect.objectContaining({
          operation: "runMigrations",
          currentVersion: 0,
          targetVersion: 1,
          name: "dangling_fk_migration",
        }),
      );
      expect(logSpy).not.toHaveBeenCalled();
      expect(stdoutSpy).not.toHaveBeenCalled();
    } finally {
      closeDatabase(db);
    }
  });

  it("wraps failing migration.up(db) with cause, logs to stderr, and guards ROLLBACK against auto-rollback masking", () => {
    const db = openDatabase(":memory:");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const rootCause = new Error("simulated disk full / auto-rollback");
      const failingMigration: Migration = {
        version: 1,
        name: "auto_rollback_case",
        up: (conn) => {
          conn.exec("CREATE TABLE temp_a (id INTEGER PRIMARY KEY);");
          // Simulate SQLite auto-rolling back the transaction prior to throwing
          conn.exec("ROLLBACK;");
          throw rootCause;
        },
      };

      let caught: unknown;
      try {
        runMigrations(db, [failingMigration]);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      const errObj = caught as Error & { cause?: unknown };
      expect(errObj.message).toContain("Migration v1 (auto_rollback_case) failed: simulated disk full / auto-rollback");
      expect(errObj.cause).toBe(rootCause);
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 0 });

      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Migration rollback failed:",
        expect.objectContaining({
          operation: "runMigrations.rollback",
          version: 1,
          name: "auto_rollback_case",
        }),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Migration failed:",
        expect.objectContaining({
          operation: "runMigrations",
          currentVersion: 0,
          targetVersion: 1,
          name: "auto_rollback_case",
          error: "simulated disk full / auto-rollback",
        }),
      );
    } finally {
      closeDatabase(db);
    }
  });

  it("executes postCommit(db) strictly after COMMIT (VACUUM succeeds) and skips postCommit on rollback", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "post-commit.db");
    const db = openDatabase(dbPath);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      let postCommitRan = false;
      const migrations: Migration[] = [
        {
          version: 1,
          name: "with_vacuum",
          up: (conn) => {
            conn.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, body TEXT);");
            conn.exec("INSERT INTO logs (body) VALUES ('entry');");
          },
          postCommit: (conn) => {
            postCommitRan = true;
            // VACUUM throws if executed inside an active transaction
            expect(() => conn.exec("VACUUM;")).not.toThrow();
          },
        },
      ];

      runMigrations(db, migrations);
      expect(postCommitRan).toBe(true);
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });

      // Rollback case must NOT invoke postCommit
      const skippedPostCommit = vi.fn();
      const failingV2: Migration[] = [
        ...migrations,
        {
          version: 2,
          name: "fail_before_post_commit",
          up: () => {
            throw new Error("boom in v2");
          },
          postCommit: skippedPostCommit,
        },
      ];

      expect(() => runMigrations(db, failingV2)).toThrow(/Migration v2 \(fail_before_post_commit\) failed/);
      expect(skippedPostCommit).not.toHaveBeenCalled();
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      closeDatabase(db);
    }
  });

  it("toggles PRAGMA foreign_keys = OFF outside BEGIN IMMEDIATE and restores ON in finally on commit, rollback, and restore failure", () => {
    const db = openDatabase(":memory:");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      // 1. Success case: foreign_keys === 0 inside up(db), restored to 1 after return
      let fkInsideUp: number | undefined;
      const v1: Migration = {
        version: 1,
        name: "table_recreate_success",
        disableForeignKeys: true,
        up: (conn) => {
          const row = conn.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
          fkInsideUp = row.foreign_keys;
          conn.exec("CREATE TABLE t1 (id INTEGER PRIMARY KEY);");
        },
      };

      runMigrations(db, [v1]);
      expect(fkInsideUp).toBe(0);
      expect(db.prepare("PRAGMA foreign_keys;").get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });

      // 2. Rollback case: up(db) throws, user_version stays 1, foreign_keys restored to 1
      let fkInsideFailingUp: number | undefined;
      const v2Fail: Migration = {
        version: 2,
        name: "table_recreate_fail",
        disableForeignKeys: true,
        up: (conn) => {
          const row = conn.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
          fkInsideFailingUp = row.foreign_keys;
          throw new Error("recreate exploded");
        },
      };

      expect(() => runMigrations(db, [v1, v2Fail])).toThrow(
        /Migration v2 \(table_recreate_fail\) failed: recreate exploded/,
      );
      expect(fkInsideFailingUp).toBe(0);
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });
      expect(db.prepare("PRAGMA foreign_keys;").get()).toEqual({ foreign_keys: 1 });

      // 3. Restore failure during in-flight migration failure does NOT mask original migration error
      const origExec = db.exec.bind(db);
      const execSpy = vi.spyOn(db, "exec").mockImplementation((sql: string) => {
        if (sql === "PRAGMA foreign_keys = ON;") {
          throw new Error("restore fk boom");
        }
        return origExec(sql);
      });

      expect(() => runMigrations(db, [v1, v2Fail])).toThrow(
        /Migration v2 \(table_recreate_fail\) failed: recreate exploded/,
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Failed to restore foreign_keys pragma:",
        expect.objectContaining({
          operation: "runMigrations.restoreForeignKeys",
          version: 2,
          name: "table_recreate_fail",
          error: "restore fk boom",
        }),
      );

      // 4. Restore failure after successful migration logs to stderr and rethrows restore error
      const v2Success: Migration = {
        version: 2,
        name: "restore_fails_after_commit",
        disableForeignKeys: true,
        up: (conn) => {
          conn.exec("CREATE TABLE t2 (id INTEGER PRIMARY KEY);");
        },
      };
      expect(() => runMigrations(db, [v1, v2Success])).toThrow("restore fk boom");
      execSpy.mockRestore();
      db.exec("PRAGMA foreign_keys = ON;");
    } finally {
      closeDatabase(db);
    }
  });
});

describe("Storage Module Boundaries & MCP Stream Hygiene", () => {
  it("enforces zero upward ../db imports in src/storage/*.ts and zero stdout writes across storage modules and src/db.ts", () => {
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const storageDir = path.join(srcDir, "storage");
    const storageFiles = fs
      .readdirSync(storageDir)
      .filter((file) => file.endsWith(".ts"))
      .sort();

    expect(storageFiles).toEqual(
      expect.arrayContaining(["SqliteHistoryStore.ts", "filters.ts", "migrations.ts", "pragmas.ts", "types.ts"]),
    );

    const upwardDbImportRe = /(?:\bfrom\s+|import\s*\(\s*|require\s*\(\s*)["']\.\.\/db(?:\.(?:js|ts))?["']/;
    const stdoutWriteRe = /\bconsole\.(log|info|debug|dir|table)\s*\(|process\.stdout/;

    for (const file of storageFiles) {
      const fullPath = path.join(storageDir, file);
      const source = fs.readFileSync(fullPath, "utf8");
      expect(source, `${file} must not import upward from ../db`).not.toMatch(upwardDbImportRe);
      expect(source, `${file} must not write to stdout`).not.toMatch(stdoutWriteRe);
    }

    const dbBarrelPath = path.join(srcDir, "db.ts");
    const dbBarrelSource = fs.readFileSync(dbBarrelPath, "utf8");
    expect(dbBarrelSource, "src/db.ts must not write to stdout").not.toMatch(stdoutWriteRe);
  });
});
