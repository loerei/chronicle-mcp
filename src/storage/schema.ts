import type { DatabaseSync } from "node:sqlite";

export function createSessionsTableSql(tableName = "sessions"): string {
  return `
    CREATE TABLE IF NOT EXISTS ${tableName} (
      id TEXT PRIMARY KEY,
      adapter TEXT NOT NULL,
      title TEXT NOT NULL,
      role TEXT,
      project_path TEXT,
      created_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      parent_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      root_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      depth INTEGER NOT NULL DEFAULT 0,
      total_turns INTEGER NOT NULL DEFAULT 0,
      total_steps INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      artifacts TEXT,
      files_touched TEXT,
      first_prompt TEXT,
      metadata TEXT,
      log_mtime INTEGER,
      log_size INTEGER,
      lifecycle_status TEXT NOT NULL DEFAULT 'completed'
        CHECK (lifecycle_status IN ('completed', 'interrupted_mid_turn', 'in_flight', 'orphaned')),
      has_turn_completion INTEGER NOT NULL DEFAULT 1
        CHECK (has_turn_completion IN (0, 1)),
      last_step_index INTEGER,
      last_tool_executed TEXT
    );
  `;
}

export function createTranscriptTurnsTableSql(tableName = "transcript_turns"): string {
  return `
    CREATE TABLE IF NOT EXISTS ${tableName} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL,
      user_prompt TEXT NOT NULL,
      assistant_response TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      thinking_tokens INTEGER DEFAULT 0,
      tool_count INTEGER DEFAULT 0,
      error_count INTEGER DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      is_undone INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(session_id, is_undone, turn_index) ON CONFLICT REPLACE
    );
  `;
}

export const CREATE_TURN_EMBEDDINGS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS turn_embeddings (
    turn_id INTEGER PRIMARY KEY REFERENCES transcript_turns(id) ON DELETE CASCADE,
    model TEXT NOT NULL DEFAULT 'Xenova/all-MiniLM-L6-v2',
    dim INTEGER NOT NULL DEFAULT 384,
    text_hash TEXT NOT NULL,
    vector BLOB NOT NULL
  );
`;

export const CREATE_TRANSCRIPT_TURNS_FTS_AND_TRIGGERS_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS transcript_turns_fts USING fts5(
    user_prompt,
    assistant_response,
    content='transcript_turns',
    content_rowid='id'
  );

  CREATE TRIGGER IF NOT EXISTS trg_turns_ai AFTER INSERT ON transcript_turns BEGIN
    INSERT INTO transcript_turns_fts(rowid, user_prompt, assistant_response)
    VALUES (new.id, new.user_prompt, new.assistant_response);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_turns_ad AFTER DELETE ON transcript_turns BEGIN
    INSERT INTO transcript_turns_fts(transcript_turns_fts, rowid, user_prompt, assistant_response)
    VALUES ('delete', old.id, old.user_prompt, old.assistant_response);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_turns_au AFTER UPDATE ON transcript_turns BEGIN
    INSERT INTO transcript_turns_fts(transcript_turns_fts, rowid, user_prompt, assistant_response)
    VALUES ('delete', old.id, old.user_prompt, old.assistant_response);
    INSERT INTO transcript_turns_fts(rowid, user_prompt, assistant_response)
    VALUES (new.id, new.user_prompt, new.assistant_response);
  END;
`;

export function createTranscriptStepsTableSql(tableName = "transcript_steps"): string {
  return `
    CREATE TABLE IF NOT EXISTS ${tableName} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL,
      step_index INTEGER NOT NULL,
      step_order INTEGER NOT NULL,
      category TEXT NOT NULL,
      type TEXT,
      kind TEXT,
      status TEXT NOT NULL,
      tool_name TEXT,
      server_name TEXT,
      file_path TEXT,
      exit_code INTEGER,
      tool_duration_ms INTEGER,
      subagent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      is_undone INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      context_tokens INTEGER,
      thinking_tokens INTEGER,
      output_tokens INTEGER,
      token_source TEXT CHECK (token_source IS NULL OR token_source IN ('exact', 'estimated'))
    );
  `;
}

export const CREATE_STEP_PAYLOADS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS step_payloads (
    step_id INTEGER PRIMARY KEY REFERENCES transcript_steps(id) ON DELETE CASCADE,
    error_message TEXT,
    content_z BLOB,
    thinking_z BLOB,
    tool_args_z BLOB,
    tool_result_z BLOB
  );
`;

export const SCHEMA_V2_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(last_active_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_id_lower ON sessions(LOWER(id));
  CREATE INDEX IF NOT EXISTS idx_sessions_log_stats ON sessions(id, log_mtime, log_size) WHERE log_mtime IS NOT NULL AND log_size IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_steps_session_turn ON transcript_steps(session_id, turn_index, step_order);
  CREATE INDEX IF NOT EXISTS idx_steps_exec_stats ON transcript_steps(session_id, server_name, tool_name, status, tool_duration_ms) WHERE category = 'execution' AND is_undone = 0 AND tool_name IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_steps_exec_err ON transcript_steps(session_id, turn_index, step_order, server_name, tool_name) WHERE category = 'execution' AND status = 'ERROR' AND is_undone = 0;
  CREATE INDEX IF NOT EXISTS idx_steps_subagent ON transcript_steps(subagent_session_id) WHERE subagent_session_id IS NOT NULL;
`;

export function createSchemaV2Indexes(db: DatabaseSync): void {
  db.exec(SCHEMA_V2_INDEXES_SQL);
}

export function applyFreshSchemaV2(db: DatabaseSync): void {
  db.exec(createSessionsTableSql());
  db.exec(createTranscriptTurnsTableSql());
  db.exec(CREATE_TURN_EMBEDDINGS_TABLE_SQL);
  db.exec(CREATE_TRANSCRIPT_TURNS_FTS_AND_TRIGGERS_SQL);
  db.exec(createTranscriptStepsTableSql());
  db.exec(CREATE_STEP_PAYLOADS_TABLE_SQL);
  createSchemaV2Indexes(db);
}
