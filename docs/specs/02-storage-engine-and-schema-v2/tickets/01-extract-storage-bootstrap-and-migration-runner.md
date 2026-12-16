# 01 — Extract storage bootstrap, safe PRAGMAs, and versioned migration runner

## Epic
PRD: Storage Engine Overhaul and Schema V2

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Establish the storage bootstrap boundary (`src/storage/pragmas.ts` and `src/storage/migrations.ts`) with safe pragma ordering, `PRAGMA user_version` tracking, 12-step table-recreation safety, corruption quarantine, and zero import-time filesystem side effects.

- [ ] 1. **Create storage PRAGMA bootstrap, corruption quarantine, and shutdown helper**:
  - **Files:** **[NEW]** [src/storage/pragmas.ts](file:///d:/Projects/chronicle-mcp/src/storage/pragmas.ts), **[MODIFY]** [src/db.ts](file:///d:/Projects/chronicle-mcp/src/db.ts)
  - Remove module-import `fs.mkdirSync(DB_DIR, { recursive: true })` from `src/db.ts`; create parent directory strictly inside `openDatabase(dbPath)` when `dbPath !== ":memory:"`.
  - Apply connection PRAGMAs in strict lock-safe order:
    1. `PRAGMA busy_timeout = 5000;` (MUST run before `journal_mode = WAL`)
    2. `PRAGMA journal_mode = WAL;` (file-backed DBs only)
    3. `PRAGMA foreign_keys = ON;`
    4. `PRAGMA synchronous = NORMAL;`
    5. `PRAGMA cache_size = -65536;` (64 MB)
    6. `PRAGMA temp_store = MEMORY;`
    7. `PRAGMA mmap_size = 268435456;` (256 MB, file-backed DBs only)
    8. `PRAGMA recursive_triggers = ON;`
    9. `PRAGMA journal_size_limit = 67108864;` (64 MB, file-backed DBs only)
  - Implement corruption quarantine: on open, catch `SQLITE_CORRUPT` / `SQLITE_NOTADB` (and run fast `PRAGMA quick_check(1)` on startup for file-backed DBs <= threshold or catch corrupt page faults), move damaged `dbPath` (+ `-wal`/`-shm` if present) to `<dbPath>.corrupt.<timestamp>`, log structured stderr warning, and initialize a fresh database.
  - Implement `closeDatabase(db)` executing `PRAGMA optimize;` and `PRAGMA wal_checkpoint(TRUNCATE);` (for file-backed DBs) before `db.close()`.

- [ ] 2. **Create `PRAGMA user_version` transactional migration runner**:
  - **Files:** **[NEW]** [src/storage/migrations.ts](file:///d:/Projects/chronicle-mcp/src/storage/migrations.ts)
  - Define typed `Migration { readonly version: number; readonly name: string; readonly disableForeignKeys?: boolean; readonly up: (db: DatabaseSync) => void; readonly postCommit?: (db: DatabaseSync) => void; }`.
  - Execute migrations sequentially from current `PRAGMA user_version` up to `LATEST_SCHEMA_VERSION`:
    - When `disableForeignKeys` is true, run `PRAGMA foreign_keys = OFF;` strictly **outside** `BEGIN IMMEDIATE;` and restore `PRAGMA foreign_keys = ON;` in `finally` after `COMMIT`/`ROLLBACK`.
    - Inside `BEGIN IMMEDIATE; ... COMMIT;`, run `migration.up(db)`, execute `PRAGMA foreign_key_check;` (throwing and rolling back if any violations remain), and set `PRAGMA user_version = <version>;`.
    - Execute optional `postCommit(db)` (e.g., `VACUUM`, which cannot run inside a transaction) strictly after `COMMIT`.

- [ ] 3. **Add unit tests for pragma ordering, corruption quarantine, and migration runner**:
  - **Files:** **[NEW]** [src/__tests__/StorageBootstrap.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/StorageBootstrap.test.ts)
  - Verify importing `src/db.ts` performs zero filesystem directory writes.
  - Verify all 9 PRAGMAs are set accurately on a temp file-backed DB and `recursive_triggers === 1`.
  - Verify a corrupt/garbage temp DB file is quarantined to `.corrupt.<timestamp>` and replaced with a clean DB.
  - Verify `runMigrations` executes sequentially, enforces `PRAGMA foreign_key_check` rollback on violation, advances `PRAGMA user_version`, and is idempotent on re-open.

## Acceptance Criteria
- [ ] Importing `src/db.ts` executes zero `fs.mkdirSync` calls.
- [ ] `PRAGMA busy_timeout` is applied before `PRAGMA journal_mode = WAL`, and `PRAGMA recursive_triggers = 1`, `synchronous = 1` (`NORMAL`), `cache_size = -65536`, `temp_store = 2` (`MEMORY`) are active on opened connections.
- [ ] Corrupt database files are quarantined to `.corrupt.<timestamp>` without crashing server boot.
- [ ] Migration runner enforces `PRAGMA foreign_keys = OFF` outside `BEGIN IMMEDIATE` and runs `PRAGMA foreign_key_check` before `COMMIT`.
- [ ] Execute automated verification command: `pnpm run check`.

## Verification Command
```bash
pnpm run check
```
