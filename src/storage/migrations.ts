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

export function initDatabaseSchema(db: DatabaseSync): void {
  runMigrations(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      adapter TEXT NOT NULL,
      title TEXT NOT NULL,
      role TEXT,
      project_path TEXT,
      created_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      parent_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      root_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      depth INTEGER DEFAULT 0,
      total_turns INTEGER DEFAULT 0,
      total_steps INTEGER DEFAULT 0,
      total_tokens INTEGER DEFAULT 0,
      artifacts TEXT,
      files_touched TEXT,
      first_prompt TEXT,
      metadata TEXT,
      log_mtime INTEGER,
      log_size INTEGER,
      lifecycle_status TEXT,
      has_turn_completion INTEGER DEFAULT 1,
      last_step_index INTEGER,
      last_tool_executed TEXT
    );
  `);

  try {
    const tableInfo = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    const columnNames = new Set(tableInfo.map((col) => col.name));
    const requiredColumns: Record<string, string> = {
      root_id: "TEXT REFERENCES sessions(id) ON DELETE SET NULL",
      role: "TEXT",
      depth: "INTEGER DEFAULT 0",
      total_turns: "INTEGER DEFAULT 0",
      total_steps: "INTEGER DEFAULT 0",
      total_tokens: "INTEGER DEFAULT 0",
      artifacts: "TEXT",
      files_touched: "TEXT",
      metadata: "TEXT",
      log_mtime: "INTEGER",
      log_size: "INTEGER",
      lifecycle_status: "TEXT",
      has_turn_completion: "INTEGER DEFAULT 1",
      last_step_index: "INTEGER",
      last_tool_executed: "TEXT",
    };

    for (const [colName, colDef] of Object.entries(requiredColumns)) {
      if (!columnNames.has(colName)) {
        try {
          db.exec(`ALTER TABLE sessions ADD COLUMN ${colName} ${colDef};`);
        } catch (e: any) {
          console.error(
            `[Chronicle MCP] Failed to add column "${colName}" during database auto-migration:`,
            e?.message || e,
          );
        }
      }
    }
  } catch (e: any) {
    console.error("[Chronicle MCP] Database schema verification failed:", e?.message || e);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_role ON sessions(role);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_path);
    CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(last_active_at DESC);

    CREATE TABLE IF NOT EXISTS transcript_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL,
      user_prompt TEXT NOT NULL,
      assistant_response TEXT,
      turn_summary TEXT,
      turn_text TEXT NOT NULL,
      turn_vector BLOB NOT NULL,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      thinking_tokens INTEGER DEFAULT 0,
      tool_count INTEGER DEFAULT 0,
      error_count INTEGER DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      is_undone INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(session_id, turn_index, is_undone) ON CONFLICT REPLACE
    );

    CREATE INDEX IF NOT EXISTS idx_turns_session ON transcript_turns(session_id, turn_index);
    CREATE INDEX IF NOT EXISTS idx_turns_undone ON transcript_turns(session_id, is_undone);
    CREATE INDEX IF NOT EXISTS idx_turns_errors ON transcript_turns(session_id, error_count);

    CREATE VIRTUAL TABLE IF NOT EXISTS transcript_turns_fts USING fts5(
      user_prompt,
      assistant_response,
      turn_text,
      content='transcript_turns',
      content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS trg_turns_ai AFTER INSERT ON transcript_turns BEGIN
      INSERT INTO transcript_turns_fts(rowid, user_prompt, assistant_response, turn_text)
      VALUES (new.id, new.user_prompt, new.assistant_response, new.turn_text);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_turns_ad AFTER DELETE ON transcript_turns BEGIN
      INSERT INTO transcript_turns_fts(transcript_turns_fts, rowid, user_prompt, assistant_response, turn_text)
      VALUES ('delete', old.id, old.user_prompt, old.assistant_response, old.turn_text);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_turns_au AFTER UPDATE ON transcript_turns BEGIN
      INSERT INTO transcript_turns_fts(transcript_turns_fts, rowid, user_prompt, assistant_response, turn_text)
      VALUES ('delete', old.id, old.user_prompt, old.assistant_response, old.turn_text);
      INSERT INTO transcript_turns_fts(rowid, user_prompt, assistant_response, turn_text)
      VALUES (new.id, new.user_prompt, new.assistant_response, new.turn_text);
    END;

    CREATE TABLE IF NOT EXISTS transcript_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL,
      step_index INTEGER NOT NULL,
      step_order INTEGER NOT NULL,
      category TEXT NOT NULL,
      type TEXT,
      kind TEXT,
      status TEXT NOT NULL,
      content TEXT,
      thinking TEXT,
      tool_name TEXT,
      server_name TEXT,
      file_path TEXT,
      exit_code INTEGER,
      error_message TEXT,
      tool_args TEXT,
      tool_result TEXT,
      tool_duration_ms INTEGER,
      subagent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      is_undone INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_steps_session_turn ON transcript_steps(session_id, turn_index, step_order);
    CREATE INDEX IF NOT EXISTS idx_steps_category ON transcript_steps(session_id, category);
    CREATE INDEX IF NOT EXISTS idx_steps_tool ON transcript_steps(tool_name, server_name);
    CREATE INDEX IF NOT EXISTS idx_steps_filepath ON transcript_steps(file_path);
    CREATE INDEX IF NOT EXISTS idx_steps_status ON transcript_steps(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_steps_subagent ON transcript_steps(subagent_session_id);
  `);

  ensureStepColumnsExist(db);
}

function ensureStepColumnsExist(db: DatabaseSync): void {
  try {
    const stepColumns = db.prepare("PRAGMA table_info(transcript_steps)").all() as { name: string }[];
    if (stepColumns.length > 0) {
      const hasType = stepColumns.some((col) => col.name === "type");
      if (!hasType) {
        db.exec("ALTER TABLE transcript_steps ADD COLUMN type TEXT;");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_steps_type ON transcript_steps(type);");
    }
  } catch (err) {
    console.error("[Chronicle MCP] Failed to ensure transcript_steps columns:", err);
  }
}
