import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { encodePayload } from "./payload-codec.js";
import {
  applyFreshSchemaV2,
  CREATE_STEP_PAYLOADS_TABLE_SQL,
  CREATE_TRANSCRIPT_TURNS_FTS_AND_TRIGGERS_SQL,
  CREATE_TURN_EMBEDDINGS_TABLE_SQL,
  createSchemaV2Indexes,
  createSessionsTableSql,
  createTranscriptStepsTableSql,
  createTranscriptTurnsTableSql,
} from "./schema.js";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly disableForeignKeys?: boolean;
  readonly up: (db: DatabaseSync) => void;
  readonly postCommit?: (db: DatabaseSync) => void;
}

const EXPECTED_EMBEDDING_BYTE_LENGTH = 1536;
const MIGRATION_BATCH_SIZE = 1000;

interface StepMigrationRow {
  id: number;
  session_id: string;
  turn_index: number;
  step_index: number;
  step_order: number;
  category: string;
  type: string | null;
  kind: string | null;
  status: string;
  tool_name: string | null;
  server_name: string | null;
  file_path: string | null;
  exit_code: number | null;
  tool_duration_ms: number | null;
  subagent_session_id: string | null;
  created_at: number;
  is_undone: number | null;
  input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  context_tokens: number | null;
  thinking_tokens: number | null;
  output_tokens: number | null;
  token_source: string | null;
  error_message: string | null;
  content: string | null;
  thinking: string | null;
  tool_args: string | null;
  tool_result: string | null;
}

export function computeTurnTextHash(userPrompt: string, assistantResponse?: string | null): string {
  return createHash("sha256")
    .update(`${userPrompt}\0${assistantResponse ?? ""}`)
    .digest("hex");
}

function getTableColumnSet(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName});`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function colExpr(cols: Set<string>, col: string, fallback = "NULL"): string {
  return cols.has(col) ? col : `${fallback} AS ${col}`;
}

function migrateV0ToV1(db: DatabaseSync): void {
  const existingTables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );

  // Fresh empty DB: apply clean Schema V2 directly without migration noise
  if (!existingTables.has("sessions")) {
    applyFreshSchemaV2(db);
    return;
  }

  const startMs = performance.now();
  console.error("[Chronicle DB] Migrating schema v0 -> v1...");

  const hasTurnsTable = existingTables.has("transcript_turns");
  const hasStepsTable = existingTables.has("transcript_steps");
  const sessionCols = getTableColumnSet(db, "sessions");
  const turnCols = hasTurnsTable ? getTableColumnSet(db, "transcript_turns") : new Set<string>();
  const stepCols = hasStepsTable ? getTableColumnSet(db, "transcript_steps") : new Set<string>();

  // 1. Drop abandoned 1-layer tables (reclaiming bloat and clearing legacy FK violations)
  db.exec(`
    DROP TABLE IF EXISTS session_steps;
    DROP TABLE IF EXISTS session_chunks;
  `);

  // 2. Drop legacy triggers, FTS5 table, and old indexes
  db.exec(`
    DROP TRIGGER IF EXISTS trg_turns_ai;
    DROP TRIGGER IF EXISTS trg_turns_ad;
    DROP TRIGGER IF EXISTS trg_turns_au;
    DROP TABLE IF EXISTS transcript_turns_fts;
    DROP INDEX IF EXISTS idx_sessions_parent;
    DROP INDEX IF EXISTS idx_sessions_root;
    DROP INDEX IF EXISTS idx_sessions_role;
    DROP INDEX IF EXISTS idx_sessions_project;
    DROP INDEX IF EXISTS idx_sessions_active;
    DROP INDEX IF EXISTS idx_sessions_created;
    DROP INDEX IF EXISTS idx_sessions_id_lower;
    DROP INDEX IF EXISTS idx_sessions_log_stats;
    DROP INDEX IF EXISTS idx_turns_session;
    DROP INDEX IF EXISTS idx_turns_undone;
    DROP INDEX IF EXISTS idx_turns_errors;
    DROP INDEX IF EXISTS idx_steps_session_turn;
    DROP INDEX IF EXISTS idx_steps_category;
    DROP INDEX IF EXISTS idx_steps_tool;
    DROP INDEX IF EXISTS idx_steps_filepath;
    DROP INDEX IF EXISTS idx_steps_status;
    DROP INDEX IF EXISTS idx_steps_subagent;
    DROP INDEX IF EXISTS idx_steps_type;
    DROP INDEX IF EXISTS idx_steps_exec_stats;
    DROP INDEX IF EXISTS idx_steps_exec_err;
  `);

  // 3. Recreate sessions with V2 constraints, defaults, and backfilled error_count
  db.exec(createSessionsTableSql("sessions_v2"));
  const errorCountExpr =
    hasTurnsTable && turnCols.has("error_count")
      ? turnCols.has("is_undone")
        ? "COALESCE((SELECT SUM(COALESCE(tt.error_count, 0)) FROM transcript_turns tt WHERE tt.session_id = sessions.id AND COALESCE(tt.is_undone, 0) = 0), 0)"
        : "COALESCE((SELECT SUM(COALESCE(tt.error_count, 0)) FROM transcript_turns tt WHERE tt.session_id = sessions.id), 0)"
      : "0";
  const lifecycleExpr = sessionCols.has("lifecycle_status")
    ? "CASE WHEN lifecycle_status IN ('completed', 'interrupted_mid_turn', 'in_flight', 'orphaned') THEN lifecycle_status ELSE 'completed' END"
    : "'completed'";
  const hasTurnCompletionExpr = sessionCols.has("has_turn_completion")
    ? "CASE WHEN has_turn_completion = 0 THEN 0 ELSE 1 END"
    : "1";

  db.exec(`
    INSERT INTO sessions_v2 (
      id, adapter, title, role, project_path, created_at, last_active_at,
      parent_id, root_id, depth, total_turns, total_steps, total_tokens, error_count,
      artifacts, files_touched, first_prompt, metadata, log_mtime, log_size,
      lifecycle_status, has_turn_completion, last_step_index, last_tool_executed
    )
    SELECT
      id,
      ${sessionCols.has("adapter") ? "COALESCE(adapter, 'unknown')" : "'unknown'"},
      ${sessionCols.has("title") ? "COALESCE(title, 'Untitled Session')" : "'Untitled Session'"},
      ${sessionCols.has("role") ? "role" : "NULL"},
      ${sessionCols.has("project_path") ? "project_path" : "NULL"},
      created_at,
      ${sessionCols.has("last_active_at") ? "COALESCE(last_active_at, created_at)" : "created_at"},
      ${sessionCols.has("parent_id") ? "parent_id" : "NULL"},
      ${sessionCols.has("root_id") ? "root_id" : "NULL"},
      ${sessionCols.has("depth") ? "COALESCE(depth, 0)" : "0"},
      ${sessionCols.has("total_turns") ? "COALESCE(total_turns, 0)" : "0"},
      ${sessionCols.has("total_steps") ? "COALESCE(total_steps, 0)" : "0"},
      ${sessionCols.has("total_tokens") ? "COALESCE(total_tokens, 0)" : "0"},
      ${errorCountExpr},
      ${sessionCols.has("artifacts") ? "artifacts" : "NULL"},
      ${sessionCols.has("files_touched") ? "files_touched" : "NULL"},
      ${sessionCols.has("first_prompt") ? "first_prompt" : "NULL"},
      ${sessionCols.has("metadata") ? "metadata" : "NULL"},
      ${sessionCols.has("log_mtime") ? "log_mtime" : "NULL"},
      ${sessionCols.has("log_size") ? "log_size" : "NULL"},
      ${lifecycleExpr},
      ${hasTurnCompletionExpr},
      ${sessionCols.has("last_step_index") ? "last_step_index" : "NULL"},
      ${sessionCols.has("last_tool_executed") ? "last_tool_executed" : "NULL"}
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v2 RENAME TO sessions;
  `);

  // 4. Recreate transcript_turns (preserving primary key id) and vertically partition turn_embeddings
  let migratedTurns = 0;
  let skippedMalformedVectors = 0;

  if (hasTurnsTable) {
    db.exec(createTranscriptTurnsTableSql("transcript_turns_v2"));
    db.exec(CREATE_TURN_EMBEDDINGS_TABLE_SQL);

    db.exec(`
      INSERT INTO transcript_turns_v2 (
        id, session_id, turn_index, user_prompt, assistant_response,
        input_tokens, output_tokens, thinking_tokens, tool_count, error_count,
        duration_ms, is_undone, created_at
      )
      SELECT
        id,
        session_id,
        turn_index,
        ${turnCols.has("user_prompt") ? "COALESCE(user_prompt, '')" : "''"},
        ${turnCols.has("assistant_response") ? "assistant_response" : "NULL"},
        ${turnCols.has("input_tokens") ? "COALESCE(input_tokens, 0)" : "0"},
        ${turnCols.has("output_tokens") ? "COALESCE(output_tokens, 0)" : "0"},
        ${turnCols.has("thinking_tokens") ? "COALESCE(thinking_tokens, 0)" : "0"},
        ${turnCols.has("tool_count") ? "COALESCE(tool_count, 0)" : "0"},
        ${turnCols.has("error_count") ? "COALESCE(error_count, 0)" : "0"},
        ${turnCols.has("duration_ms") ? "COALESCE(duration_ms, 0)" : "0"},
        ${turnCols.has("is_undone") ? "COALESCE(is_undone, 0)" : "0"},
        created_at
      FROM transcript_turns;
    `);

    const turnCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM transcript_turns_v2;").get() as
      | { cnt: number }
      | undefined;
    migratedTurns = turnCountRow?.cnt ?? 0;

    if (turnCols.has("turn_vector")) {
      const selectVectorBatch = db.prepare(`
        SELECT
          t.id,
          ${turnCols.has("user_prompt") ? "t.user_prompt" : "'' AS user_prompt"},
          ${turnCols.has("assistant_response") ? "t.assistant_response" : "NULL AS assistant_response"},
          t.turn_vector
        FROM transcript_turns t
        INNER JOIN transcript_turns_v2 v2 ON v2.id = t.id
        WHERE t.id > ?
        ORDER BY t.id ASC
        LIMIT ${MIGRATION_BATCH_SIZE}
      `);
      const insertEmbedding = db.prepare(`
        INSERT INTO turn_embeddings (turn_id, model, dim, text_hash, vector)
        VALUES (?, 'Xenova/all-MiniLM-L6-v2', 384, ?, ?)
      `);

      let lastTurnId = Number.MIN_SAFE_INTEGER;
      for (;;) {
        const batch = selectVectorBatch.all(lastTurnId) as Array<{
          id: number;
          user_prompt: string | null;
          assistant_response: string | null;
          turn_vector: unknown;
        }>;
        if (batch.length === 0) break;

        for (const row of batch) {
          if (row.turn_vector !== null && row.turn_vector !== undefined) {
            if (
              row.turn_vector instanceof Uint8Array &&
              row.turn_vector.byteLength === EXPECTED_EMBEDDING_BYTE_LENGTH
            ) {
              const textHash = computeTurnTextHash(row.user_prompt ?? "", row.assistant_response ?? null);
              insertEmbedding.run(row.id, textHash, row.turn_vector);
            } else {
              skippedMalformedVectors++;
            }
          }
        }

        lastTurnId = batch[batch.length - 1].id;
      }
    }

    db.exec(`
      DROP TABLE transcript_turns;
      ALTER TABLE transcript_turns_v2 RENAME TO transcript_turns;
    `);
  } else {
    db.exec(createTranscriptTurnsTableSql("transcript_turns"));
    db.exec(CREATE_TURN_EMBEDDINGS_TABLE_SQL);
  }

  // 5. Recreate transcript_steps (single-pass keyset cursor, preserving primary key id) and zstd step_payloads
  let migratedSteps = 0;

  if (hasStepsTable) {
    db.exec(createTranscriptStepsTableSql("transcript_steps_v2"));
    db.exec(CREATE_STEP_PAYLOADS_TABLE_SQL);

    const selectStepBatch = db.prepare(`
      SELECT
        id,
        session_id,
        turn_index,
        step_index,
        step_order,
        category,
        ${colExpr(stepCols, "type")},
        ${colExpr(stepCols, "kind")},
        status,
        ${colExpr(stepCols, "tool_name")},
        ${colExpr(stepCols, "server_name")},
        ${colExpr(stepCols, "file_path")},
        ${colExpr(stepCols, "exit_code")},
        ${colExpr(stepCols, "tool_duration_ms")},
        ${colExpr(stepCols, "subagent_session_id")},
        created_at,
        ${colExpr(stepCols, "is_undone", "0")},
        ${colExpr(stepCols, "input_tokens")},
        ${colExpr(stepCols, "cache_read_tokens")},
        ${colExpr(stepCols, "cache_write_tokens")},
        ${colExpr(stepCols, "context_tokens")},
        ${colExpr(stepCols, "thinking_tokens")},
        ${colExpr(stepCols, "output_tokens")},
        ${colExpr(stepCols, "token_source")},
        ${colExpr(stepCols, "error_message")},
        ${colExpr(stepCols, "content")},
        ${colExpr(stepCols, "thinking")},
        ${colExpr(stepCols, "tool_args")},
        ${colExpr(stepCols, "tool_result")}
      FROM transcript_steps
      WHERE id > ?
      ORDER BY id ASC
      LIMIT ${MIGRATION_BATCH_SIZE}
    `);

    const insertStepV2 = db.prepare(`
      INSERT INTO transcript_steps_v2 (
        id, session_id, turn_index, step_index, step_order, category, type, kind, status,
        tool_name, server_name, file_path, exit_code, tool_duration_ms,
        subagent_session_id, created_at, is_undone,
        input_tokens, cache_read_tokens, cache_write_tokens, context_tokens,
        thinking_tokens, output_tokens, token_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertStepPayload = db.prepare(`
      INSERT INTO step_payloads (
        step_id, error_message, content_z, thinking_z, tool_args_z, tool_result_z
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    let lastStepId = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const batch = selectStepBatch.all(lastStepId) as unknown as StepMigrationRow[];
      if (batch.length === 0) break;

      for (const row of batch) {
        insertStepV2.run(
          row.id,
          row.session_id,
          row.turn_index,
          row.step_index,
          row.step_order,
          row.category,
          row.type ?? null,
          row.kind ?? null,
          row.status,
          row.tool_name ?? null,
          row.server_name ?? null,
          row.file_path ?? null,
          row.exit_code ?? null,
          row.tool_duration_ms ?? null,
          row.subagent_session_id ?? null,
          row.created_at,
          row.is_undone ?? 0,
          row.input_tokens ?? null,
          row.cache_read_tokens ?? null,
          row.cache_write_tokens ?? null,
          row.context_tokens ?? null,
          row.thinking_tokens ?? null,
          row.output_tokens ?? null,
          row.token_source ?? null,
        );

        const errorMessage =
          typeof row.error_message === "string" && row.error_message.length > 0 ? row.error_message : null;
        const contentZ = encodePayload(row.content);
        const thinkingZ = encodePayload(row.thinking);
        const toolArgsZ = encodePayload(row.tool_args);
        const toolResultZ = encodePayload(row.tool_result);

        if (
          errorMessage !== null ||
          contentZ !== null ||
          thinkingZ !== null ||
          toolArgsZ !== null ||
          toolResultZ !== null
        ) {
          insertStepPayload.run(row.id, errorMessage, contentZ, thinkingZ, toolArgsZ, toolResultZ);
        }

        migratedSteps++;
      }

      lastStepId = batch[batch.length - 1].id;
    }

    db.exec(`
      DROP TABLE transcript_steps;
      ALTER TABLE transcript_steps_v2 RENAME TO transcript_steps;
    `);
  } else {
    db.exec(createTranscriptStepsTableSql("transcript_steps"));
    db.exec(CREATE_STEP_PAYLOADS_TABLE_SQL);
  }

  // 6. Create all V2 indexes, rebuild FTS5, and verify integrity-check
  createSchemaV2Indexes(db);
  db.exec(CREATE_TRANSCRIPT_TURNS_FTS_AND_TRIGGERS_SQL);
  db.exec("INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('rebuild');");
  db.exec("INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('integrity-check');");

  const elapsedMs = Math.round(performance.now() - startMs);
  const malformedSuffix = skippedMalformedVectors > 0 ? `, skippedMalformedVectors=${skippedMalformedVectors}` : "";
  console.error(
    `[Chronicle DB] Migrated schema v0 -> v1 in ${elapsedMs}ms (turns=${migratedTurns}, steps=${migratedSteps}${malformedSuffix})`,
  );
}

const migrationV1: Migration = {
  version: 1,
  name: "schema_v2_vertical_partitioning",
  disableForeignKeys: true,
  up: migrateV0ToV1,
  postCommit: (db: DatabaseSync) => {
    try {
      db.exec("VACUUM;");
    } catch (err) {
      console.error("[Chronicle DB] Post-migration VACUUM skipped:", {
        operation: "migration.postCommit.vacuum",
        version: 1,
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    }
    try {
      db.exec("PRAGMA optimize;");
    } catch (err) {
      console.error("[Chronicle DB] Post-migration PRAGMA optimize skipped:", {
        operation: "migration.postCommit.optimize",
        version: 1,
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    }
  },
};

export const MIGRATIONS: readonly Migration[] = [migrationV1];
export const LATEST_SCHEMA_VERSION = 1;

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
}
