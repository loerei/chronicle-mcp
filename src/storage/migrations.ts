import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly disableForeignKeys?: boolean;
  readonly up: (db: DatabaseSync) => void;
  readonly postCommit?: (db: DatabaseSync) => void;
}

export const MIGRATIONS: readonly Migration[] = [];
export const LATEST_SCHEMA_VERSION = 0;

interface ForeignKeyViolationRow {
  table: string;
  rowid: number | bigint;
  parent: string;
  fkid: number;
}

export function runMigrations(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): void {
  // Validate every entry BEFORE filtering pending versions and BEFORE starting any transaction
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.version) || migration.version <= 0) {
      throw new RangeError(`Invalid migration version: ${String(migration.version)}`);
    }
  }

  const versionRow = db.prepare("PRAGMA user_version;").get() as { user_version: number } | undefined;
  let currentVersion = versionRow?.user_version ?? 0;

  const targetVersion =
    migrations === MIGRATIONS ? LATEST_SCHEMA_VERSION : migrations.reduce((max, m) => Math.max(max, m.version), 0);

  if (currentVersion > targetVersion) {
    throw new Error(
      `Database schema version (${currentVersion}) is newer than supported schema version (${targetVersion}). Refusing to open a downgraded database.`,
    );
  }

  const pending = migrations
    .filter((migration) => migration.version > currentVersion)
    .sort((a, b) => a.version - b.version);

  for (const migration of pending) {
    if (migration.disableForeignKeys) {
      db.exec("PRAGMA foreign_keys = OFF;");
    }

    let migrationFailed = false;
    let restoreError: unknown;
    let hasRestoreError = false;
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        migration.up(db);

        const fkViolations = db.prepare("PRAGMA foreign_key_check;").all() as unknown as ForeignKeyViolationRow[];
        if (fkViolations.length > 0) {
          const sample = fkViolations
            .slice(0, 5)
            .map((v) => `${v.table}(rowid=${String(v.rowid)} -> ${v.parent}, fkid=${v.fkid})`)
            .join("; ");
          throw new Error(
            `PRAGMA foreign_key_check failed in migration v${migration.version} (${migration.name}): ${fkViolations.length} violation(s) [${sample}]`,
          );
        }

        db.exec(`PRAGMA user_version = ${migration.version};`);
        db.exec("COMMIT;");
        currentVersion = migration.version;
      } catch (err) {
        migrationFailed = true;
        try {
          db.exec("ROLLBACK;");
        } catch (rollbackErr) {
          console.error("[Chronicle DB] Migration rollback failed:", {
            operation: "runMigrations.rollback",
            version: migration.version,
            name: migration.name,
            error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            timestamp: new Date().toISOString(),
          });
        }
        const rootMessage = err instanceof Error ? err.message : String(err);
        console.error("[Chronicle DB] Migration failed:", {
          operation: "runMigrations",
          currentVersion,
          targetVersion: migration.version,
          name: migration.name,
          error: rootMessage,
          timestamp: new Date().toISOString(),
        });
        throw new Error(`Migration v${migration.version} (${migration.name}) failed: ${rootMessage}`, {
          cause: err,
        });
      }
    } finally {
      if (migration.disableForeignKeys) {
        try {
          db.exec("PRAGMA foreign_keys = ON;");
        } catch (restoreErr) {
          console.error("[Chronicle DB] Failed to restore foreign_keys pragma:", {
            operation: "runMigrations.restoreForeignKeys",
            version: migration.version,
            name: migration.name,
            error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
            timestamp: new Date().toISOString(),
          });
          if (!migrationFailed) {
            restoreError = restoreErr;
            hasRestoreError = true;
          }
        }
      }
    }

    if (hasRestoreError) {
      throw restoreError;
    }

    if (migration.postCommit) {
      migration.postCommit(db);
    }
  }
}
