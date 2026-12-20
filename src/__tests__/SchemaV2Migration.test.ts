import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionData, StepData, TurnData } from "../adapters/types.js";
import { computeTurnTextHash, initDatabaseSchema, SqliteHistoryStore } from "../db.js";
import { LATEST_SCHEMA_VERSION, runMigrations } from "../storage/migrations.js";
import {
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  decodePayload,
  encodePayload,
  PayloadCodecError,
  RAW_PAYLOAD_PREFIX,
  ZSTD_PAYLOAD_PREFIX,
} from "../storage/payload-codec.js";
import { buildListSessionsSql, buildToolUsageStatsSql, normalizeTurnVector } from "../storage/SqliteHistoryStore.js";
import { DEFAULT_EMBEDDING_DIMENSION as EMBEDDING_DIMENSION, encodeVectorBlob } from "../storage/vector-index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "chronicle-v2-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeVector(seed: number): Float32Array {
  const vec = new Float32Array(EMBEDDING_DIMENSION);
  for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
    vec[i] = Math.sin(seed * 17 + i * 0.13);
  }
  return vec;
}

function createLegacyV1Schema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys = OFF;

    CREATE TABLE sessions (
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

    CREATE INDEX idx_sessions_parent ON sessions(parent_id);
    CREATE INDEX idx_sessions_root ON sessions(root_id);
    CREATE INDEX idx_sessions_role ON sessions(role);
    CREATE INDEX idx_sessions_project ON sessions(project_path);
    CREATE INDEX idx_sessions_active ON sessions(last_active_at DESC);

    CREATE TABLE session_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      step_index INTEGER NOT NULL,
      content TEXT
    );

    CREATE TABLE session_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      chunk_text TEXT
    );

    CREATE TABLE transcript_turns (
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

    CREATE INDEX idx_turns_session ON transcript_turns(session_id, turn_index);
    CREATE INDEX idx_turns_undone ON transcript_turns(session_id, is_undone);
    CREATE INDEX idx_turns_errors ON transcript_turns(session_id, error_count);

    CREATE VIRTUAL TABLE transcript_turns_fts USING fts5(
      user_prompt,
      assistant_response,
      turn_text,
      content='transcript_turns',
      content_rowid='id'
    );

    CREATE TRIGGER trg_turns_ai AFTER INSERT ON transcript_turns BEGIN
      INSERT INTO transcript_turns_fts(rowid, user_prompt, assistant_response, turn_text)
      VALUES (new.id, new.user_prompt, new.assistant_response, new.turn_text);
    END;

    CREATE TRIGGER trg_turns_ad AFTER DELETE ON transcript_turns BEGIN
      INSERT INTO transcript_turns_fts(transcript_turns_fts, rowid, user_prompt, assistant_response, turn_text)
      VALUES ('delete', old.id, old.user_prompt, old.assistant_response, old.turn_text);
    END;

    CREATE TRIGGER trg_turns_au AFTER UPDATE ON transcript_turns BEGIN
      INSERT INTO transcript_turns_fts(transcript_turns_fts, rowid, user_prompt, assistant_response, turn_text)
      VALUES ('delete', old.id, old.user_prompt, old.assistant_response, old.turn_text);
      INSERT INTO transcript_turns_fts(rowid, user_prompt, assistant_response, turn_text)
      VALUES (new.id, new.user_prompt, new.assistant_response, new.turn_text);
    END;

    CREATE TABLE transcript_steps (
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

    CREATE INDEX idx_steps_session_turn ON transcript_steps(session_id, turn_index, step_order);
    CREATE INDEX idx_steps_category ON transcript_steps(session_id, category);
    CREATE INDEX idx_steps_tool ON transcript_steps(tool_name, server_name);
    CREATE INDEX idx_steps_filepath ON transcript_steps(file_path);
    CREATE INDEX idx_steps_status ON transcript_steps(session_id, status);
    CREATE INDEX idx_steps_subagent ON transcript_steps(subagent_session_id);
    CREATE INDEX idx_steps_type ON transcript_steps(type);
  `);
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }
});

describe("Payload Codec — Canonical Framing, Zstd Compression & Bounds", () => {
  it("encodes null/undefined/empty to null, frames at exact UTF-8 128/129 byte boundary, and achieves >=2x compression on repetitive JSON", () => {
    expect(encodePayload(null)).toBeNull();
    expect(encodePayload(undefined)).toBeNull();
    expect(encodePayload("")).toBeNull();
    expect(decodePayload(null)).toBeNull();
    expect(decodePayload(undefined)).toBeNull();

    // ASCII 128 bytes -> raw 0x00, 129 bytes -> zstd 0x01
    const ascii128 = encodePayload("a".repeat(128));
    expect(ascii128).not.toBeNull();
    expect(ascii128?.[0]).toBe(RAW_PAYLOAD_PREFIX);
    expect(decodePayload(ascii128)).toBe("a".repeat(128));

    const ascii129 = encodePayload("a".repeat(129));
    expect(ascii129).not.toBeNull();
    expect(ascii129?.[0]).toBe(ZSTD_PAYLOAD_PREFIX);
    expect(decodePayload(ascii129)).toBe("a".repeat(129));

    // Multi-byte UTF-8: "🚀".repeat(40) has JS length 80 (<= 128) but UTF-8 byteLength 160 (> 128)
    const emojiStr = "🚀".repeat(40);
    expect(emojiStr.length).toBe(80);
    expect(Buffer.byteLength(emojiStr, "utf8")).toBe(160);
    const encodedEmoji = encodePayload(emojiStr);
    expect(encodedEmoji?.[0]).toBe(ZSTD_PAYLOAD_PREFIX);
    expect(decodePayload(encodedEmoji)).toBe(emojiStr);

    // Surrogates & mixed Unicode round-trip for both raw and zstd frames
    const shortUnicode = "Hi 🚀 日本語 \uD83D\uDE00";
    const encShort = encodePayload(shortUnicode);
    expect(encShort?.[0]).toBe(RAW_PAYLOAD_PREFIX);
    expect(decodePayload(encShort)).toBe(shortUnicode);

    // Realistic >4 KB repetitive JSON compresses by >=2x
    const largeJson = JSON.stringify({
      files: Array.from({ length: 80 }, (_, idx) => ({
        path: `src/storage/module_${idx % 5}.ts`,
        status: "ok",
        linesChanged: 42,
        summary: "Updated schema vertical partitioning and payload compression metadata",
      })),
    });
    const rawBytes = Buffer.byteLength(largeJson, "utf8");
    expect(rawBytes).toBeGreaterThan(4096);
    const compressed = encodePayload(largeJson);
    expect(compressed?.[0]).toBe(ZSTD_PAYLOAD_PREFIX);
    expect(rawBytes / (compressed?.byteLength ?? rawBytes)).toBeGreaterThanOrEqual(2);
    expect(decodePayload(compressed)).toBe(largeJson);
  });

  it("enforces adversarial framing, decompression bomb, exact-limit, invalid-option, and non-Buffer Uint8Array offset tests", () => {
    expect(DEFAULT_MAX_DECOMPRESSED_BYTES).toBe(64 * 1024 * 1024);

    // Empty buffer and unknown prefix throw PayloadCodecError
    expect(() => decodePayload(Buffer.alloc(0))).toThrow(PayloadCodecError);
    expect(() => decodePayload(Buffer.from([0x02, 0x41, 0x42]))).toThrow(PayloadCodecError);
    expect(() => decodePayload(Buffer.from([0xff, 0x01, 0x02]))).toThrow(PayloadCodecError);

    // 1 MiB decompression bomb fails fast with RangeError + ERR_BUFFER_TOO_LARGE
    const oneMiB = encodePayload("A".repeat(1024 * 1024));
    expect(oneMiB?.[0]).toBe(ZSTD_PAYLOAD_PREFIX);
    let bombErr: unknown;
    try {
      decodePayload(oneMiB, { maxDecompressedBytes: 1024 });
    } catch (err) {
      bombErr = err;
    }
    expect(bombErr).toBeInstanceOf(RangeError);
    expect((bombErr as NodeJS.ErrnoException).code).toBe("ERR_BUFFER_TOO_LARGE");

    // Exact-limit boundary: raw (0x00) 4 bytes passes at 4, 5 bytes fails at 4
    const raw4 = encodePayload("abcd");
    const raw5 = encodePayload("abcde");
    expect(decodePayload(raw4, { maxDecompressedBytes: 4 })).toBe("abcd");
    expect(() => decodePayload(raw5, { maxDecompressedBytes: 4 })).toThrow(RangeError);

    // Exact-limit boundary: zstd (0x01) 1024 bytes passes at 1024, 1025 bytes fails at 1024
    const zstd1024 = encodePayload("Z".repeat(1024));
    const zstd1025 = encodePayload("Z".repeat(1025));
    expect(zstd1024?.[0]).toBe(ZSTD_PAYLOAD_PREFIX);
    expect(zstd1025?.[0]).toBe(ZSTD_PAYLOAD_PREFIX);
    expect(decodePayload(zstd1024, { maxDecompressedBytes: 1024 })).toBe("Z".repeat(1024));
    expect(() => decodePayload(zstd1025, { maxDecompressedBytes: 1024 })).toThrow(RangeError);

    // Invalid maxDecompressedBytes options throw RangeError
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => decodePayload(raw4, { maxDecompressedBytes: bad })).toThrow(RangeError);
    }

    // Non-Buffer Uint8Array subarray with byteOffset > 0 (matching node:sqlite BLOB returns)
    const rawEncoded = encodePayload("offset-raw-payload") as Buffer;
    const rawBacking = new ArrayBuffer(rawEncoded.byteLength + 16);
    const rawView = new Uint8Array(rawBacking, 7, rawEncoded.byteLength);
    rawView.set(rawEncoded);
    expect(Buffer.isBuffer(rawView)).toBe(false);
    expect(rawView.byteOffset).toBe(7);
    expect(decodePayload(rawView)).toBe("offset-raw-payload");
    expect(() => decodePayload(rawView, { maxDecompressedBytes: 4 })).toThrow(RangeError);

    const zstdEncoded = encodePayload("offset-zstd-payload-".repeat(20)) as Buffer;
    const zstdBacking = new ArrayBuffer(zstdEncoded.byteLength + 16);
    const zstdView = new Uint8Array(zstdBacking, 5, zstdEncoded.byteLength);
    zstdView.set(zstdEncoded);
    expect(Buffer.isBuffer(zstdView)).toBe(false);
    expect(zstdView.byteOffset).toBe(5);
    expect(decodePayload(zstdView)).toBe("offset-zstd-payload-".repeat(20));
  });
});

describe("Schema V2 Initialization, V1->V2 Migration & FTS5 Integrity", () => {
  it("initializes fresh DBs directly to user_version = 1 with exact V2 tables, column order, CHECKs, and indexes", () => {
    const db = new DatabaseSync(":memory:");
    try {
      initDatabaseSchema(db);

      expect(LATEST_SCHEMA_VERSION).toBe(1);
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });

      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      expect(tables.has("sessions")).toBe(true);
      expect(tables.has("transcript_turns")).toBe(true);
      expect(tables.has("turn_embeddings")).toBe(true);
      expect(tables.has("transcript_turns_fts")).toBe(true);
      expect(tables.has("transcript_steps")).toBe(true);
      expect(tables.has("step_payloads")).toBe(true);
      expect(tables.has("session_steps")).toBe(false);
      expect(tables.has("session_chunks")).toBe(false);

      // Verify step_payloads column order places error_message before the 4 BLOB columns
      const payloadCols = (db.prepare("PRAGMA table_info(step_payloads);").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(payloadCols).toEqual([
        "step_id",
        "error_message",
        "content_z",
        "thinking_z",
        "tool_args_z",
        "tool_result_z",
      ]);

      // Verify exact 10 V2 indexes (no legacy unused indexes)
      const indexes = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%';")
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      expect(indexes).toEqual(
        new Set([
          "idx_sessions_active",
          "idx_sessions_created",
          "idx_sessions_parent",
          "idx_sessions_root",
          "idx_sessions_id_lower",
          "idx_sessions_log_stats",
          "idx_steps_session_turn",
          "idx_steps_exec_stats",
          "idx_steps_exec_err",
          "idx_steps_subagent",
        ]),
      );

      // Verify stub INSERT OR IGNORE applies CHECK-constrained defaults cleanly
      db.prepare(`
        INSERT OR IGNORE INTO sessions (id, adapter, title, created_at, last_active_at, first_prompt)
        VALUES ('stub-1', 'antigravity', 'Stub', 1000, 1000, '')
      `).run();
      const stub = db
        .prepare(
          "SELECT depth, total_tokens, error_count, lifecycle_status, has_turn_completion FROM sessions WHERE id = 'stub-1';",
        )
        .get();
      expect(stub).toEqual({
        depth: 0,
        total_tokens: 0,
        error_count: 0,
        lifecycle_status: "completed",
        has_turn_completion: 1,
      });

      // Invalid lifecycle_status and has_turn_completion fail CHECK constraints
      expect(() =>
        db
          .prepare(
            "INSERT INTO sessions (id, adapter, title, created_at, last_active_at, lifecycle_status) VALUES ('bad-1', 'a', 't', 1, 1, 'invalid')",
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            "INSERT INTO sessions (id, adapter, title, created_at, last_active_at, has_turn_completion) VALUES ('bad-2', 'a', 't', 1, 1, 2)",
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);
    } finally {
      db.close();
    }
  });

  it("migrates a full synthetic V1 DB losslessly with legacy broken FKs, nullable cols, malformed vectors, and FTS5 integrity", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "legacy-v1.db");
    const db = new DatabaseSync(dbPath);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      db.exec("PRAGMA foreign_keys = OFF;");
      db.exec("BEGIN;");
      createLegacyV1Schema(db);

      // Broken FKs in legacy 1-layer tables
      db.exec(`
        INSERT INTO session_steps (session_id, step_index, content) VALUES ('nonexistent-sess', 1, 'orphan step');
        INSERT INTO session_chunks (session_id, chunk_text) VALUES ('nonexistent-sess', 'orphan chunk');
      `);

      // Full session + nullable depth/total_tokens session + stub session with NULL lifecycle/has_turn_completion
      db.exec(`
        INSERT INTO sessions (
          id, adapter, title, role, project_path, created_at, last_active_at,
          depth, total_turns, total_steps, total_tokens,
          lifecycle_status, has_turn_completion, last_step_index, last_tool_executed
        ) VALUES
          ('sess-1', 'antigravity', 'Primary V1 Session', 'Architect', 'd:/projects/app', 1000, 2000,
           2, 2, 2, 12345, 'interrupted_mid_turn', 0, 7, 'patch_file'),
          ('sess-nulls', 'antigravity', 'Nullable Counts', NULL, NULL, 1100, 1100,
           NULL, NULL, NULL, NULL, 'legacy_unknown', NULL, NULL, NULL),
          ('sess-stub', 'antigravity', 'Stub Session', NULL, NULL, 1200, 1200,
           0, 0, 0, 0, NULL, NULL, NULL, NULL);
      `);

      const vec1 = makeVector(1);
      const vec1Blob = encodeVectorBlob(vec1, EMBEDDING_DIMENSION);
      const vec2 = makeVector(2);
      const vec2Blob = encodeVectorBlob(vec2, EMBEDDING_DIMENSION);
      const malformedBlob = Buffer.from([1, 2, 3, 4]);

      const insertV1Turn = db.prepare(`
        INSERT INTO transcript_turns (
          session_id, turn_index, user_prompt, assistant_response, turn_summary,
          turn_text, turn_vector, error_count, is_undone, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertV1Turn.run(
        "sess-1",
        1,
        "Optimize PostgreSQL index",
        "Use covering B-tree indexes.",
        "sum1",
        "txt1",
        vec1Blob,
        2,
        0,
        1001,
      );
      insertV1Turn.run("sess-1", 2, "Retry failed patch", "Patched cleanly.", "sum2", "txt2", vec2Blob, 1, 0, 1002);
      // Undone turn with error_count=9 must NOT be counted in sessions.error_count
      insertV1Turn.run("sess-1", 2, "Undone attempt", "Rolled back.", "sumU", "txtU", malformedBlob, 9, 1, 1003);

      const largeToolResult = JSON.stringify({
        entries: Array.from({ length: 100 }, (_, i) => ({
          id: i,
          message: "Repeated diagnostic payload for zstd compression benchmark",
        })),
      });
      const emojiThinking = "Evaluating unicode 🚀🎉 surrogates \uD83D\uDE80 across migration";

      const insertV1Step = db.prepare(`
        INSERT INTO transcript_steps (
          session_id, turn_index, step_index, step_order, category, kind, status,
          content, thinking, tool_name, server_name, error_message, tool_args, tool_result, created_at, is_undone
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertV1Step.run(
        "sess-1",
        1,
        1,
        1,
        "execution",
        "mcp",
        "DONE",
        "step content",
        emojiThinking,
        "query_db",
        "chronicle",
        null,
        '{"q":"select 1"}',
        largeToolResult,
        1001,
        0,
      );
      // Step with all-NULL / empty payload columns -> must create zero step_payloads row
      insertV1Step.run("sess-1", 1, 2, 2, "system", null, "DONE", null, "", null, null, "", null, null, 1002, 0);
      db.exec("COMMIT;");

      runMigrations(db);

      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });
      expect(db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      // Legacy tables dropped; idx_sessions_id_lower created
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      expect(tables.has("session_steps")).toBe(false);
      expect(tables.has("session_chunks")).toBe(false);

      const idLowerIdx = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_id_lower';")
        .get();
      expect(idLowerIdx).toEqual({ name: "idx_sessions_id_lower" });

      // Sessions preserved & normalized
      const s1 = db
        .prepare(
          "SELECT depth, total_tokens, error_count, lifecycle_status, has_turn_completion, last_step_index, last_tool_executed FROM sessions WHERE id = 'sess-1';",
        )
        .get();
      expect(s1).toEqual({
        depth: 2,
        total_tokens: 12345,
        error_count: 3, // 2 + 1 active turns; excludes undone turn's 9
        lifecycle_status: "interrupted_mid_turn",
        has_turn_completion: 0,
        last_step_index: 7,
        last_tool_executed: "patch_file",
      });

      const sNulls = db
        .prepare(
          "SELECT depth, total_turns, total_steps, total_tokens, error_count, lifecycle_status, has_turn_completion FROM sessions WHERE id = 'sess-nulls';",
        )
        .get();
      expect(sNulls).toEqual({
        depth: 0,
        total_turns: 0,
        total_steps: 0,
        total_tokens: 0,
        error_count: 0,
        lifecycle_status: "completed",
        has_turn_completion: 1,
      });

      const sStub = db
        .prepare("SELECT lifecycle_status, has_turn_completion FROM sessions WHERE id = 'sess-stub';")
        .get();
      expect(sStub).toEqual({ lifecycle_status: "completed", has_turn_completion: 1 });

      // FTS5 integrity-check and hits
      expect(() =>
        db.exec("INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('integrity-check');"),
      ).not.toThrow();
      const ftsHits = db
        .prepare("SELECT rowid, user_prompt FROM transcript_turns_fts WHERE transcript_turns_fts MATCH 'PostgreSQL';")
        .all() as Array<{ rowid: number; user_prompt: string }>;
      expect(ftsHits).toHaveLength(1);
      expect(ftsHits[0].user_prompt).toBe("Optimize PostgreSQL index");

      // step_payloads: only 1 row (empty step skipped), >=2x compression, exact UTF-8 round-trip
      const payloadRows = db.prepare("SELECT * FROM step_payloads;").all() as Array<{
        step_id: number;
        error_message: string | null;
        content_z: Uint8Array | null;
        thinking_z: Uint8Array | null;
        tool_args_z: Uint8Array | null;
        tool_result_z: Uint8Array | null;
      }>;
      expect(payloadRows).toHaveLength(1);
      expect(decodePayload(payloadRows[0].content_z)).toBe("step content");
      expect(decodePayload(payloadRows[0].thinking_z)).toBe(emojiThinking);
      expect(decodePayload(payloadRows[0].tool_args_z)).toBe('{"q":"select 1"}');
      expect(decodePayload(payloadRows[0].tool_result_z)).toBe(largeToolResult);
      expect(
        Buffer.byteLength(largeToolResult, "utf8") / (payloadRows[0].tool_result_z?.byteLength ?? 1),
      ).toBeGreaterThanOrEqual(2);

      // turn_embeddings: 2 valid vectors migrated, 1 malformed skipped
      const embRows = db
        .prepare(
          `SELECT t.id, t.user_prompt, t.assistant_response, te.turn_id, te.text_hash, te.vector
           FROM transcript_turns t
           JOIN turn_embeddings te ON te.turn_id = t.id
           ORDER BY t.id ASC;`,
        )
        .all() as Array<{
        id: number;
        user_prompt: string;
        assistant_response: string | null;
        turn_id: number;
        text_hash: string;
        vector: Uint8Array;
      }>;
      expect(embRows).toHaveLength(2);
      expect(Buffer.from(embRows[0].vector)).toEqual(vec1Blob);
      expect(embRows[0].text_hash).toBe(
        computeTurnTextHash("Optimize PostgreSQL index", "Use covering B-tree indexes."),
      );
      expect(Buffer.from(embRows[1].vector)).toEqual(vec2Blob);
      expect(embRows[1].text_hash).toBe(computeTurnTextHash("Retry failed patch", "Patched cleanly."));

      // Stderr progress summary emitted, zero stdout writes
      expect(errorSpy).toHaveBeenCalledWith("[Chronicle DB] Migrating schema v0 -> v1...");
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/Migrated schema v0 -> v1 in \d+ms.*skippedMalformedVectors=1/),
      );
      expect(stdoutSpy).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("migrates a partial V1 DB containing only a minimal sessions table without transcript_turns or optional columns", () => {
    const db = new DatabaseSync(":memory:");
    vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          adapter TEXT NOT NULL,
          title TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_active_at INTEGER NOT NULL,
          first_prompt TEXT
        );
        INSERT INTO sessions (id, adapter, title, created_at, last_active_at, first_prompt)
        VALUES ('partial-1', 'cursor', 'Minimal Legacy', 5000, 6000, 'hello');
      `);

      runMigrations(db);

      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });
      expect(db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      const row = db
        .prepare(
          "SELECT id, root_id, log_mtime, error_count, lifecycle_status, has_turn_completion FROM sessions WHERE id = 'partial-1';",
        )
        .get();
      expect(row).toEqual({
        id: "partial-1",
        root_id: null,
        log_mtime: null,
        error_count: 0,
        lifecycle_status: "completed",
        has_turn_completion: 1,
      });
      expect(db.prepare("SELECT COUNT(*) AS cnt FROM transcript_turns;").get()).toEqual({ cnt: 0 });
      expect(db.prepare("SELECT COUNT(*) AS cnt FROM transcript_steps;").get()).toEqual({ cnt: 0 });
      expect(db.prepare("SELECT COUNT(*) AS cnt FROM turn_embeddings;").get()).toEqual({ cnt: 0 });
      expect(db.prepare("SELECT COUNT(*) AS cnt FROM step_payloads;").get()).toEqual({ cnt: 0 });
    } finally {
      db.close();
    }
  });

  it("preserves non-contiguous transcript_turns rowid gaps [1, 3] with exact id/turn_id, vector bytes, and text_hash", () => {
    const db = new DatabaseSync(":memory:");
    vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      createLegacyV1Schema(db);
      db.exec(`
        INSERT INTO sessions (id, adapter, title, created_at, last_active_at)
        VALUES ('gap-sess', 'antigravity', 'Gap Test', 1000, 2000);
      `);

      const vecA = encodeVectorBlob(makeVector(11), EMBEDDING_DIMENSION);
      const vecB = encodeVectorBlob(makeVector(22), EMBEDDING_DIMENSION);
      const vecC = encodeVectorBlob(makeVector(33), EMBEDDING_DIMENSION);

      const insertTurn = db.prepare(`
        INSERT INTO transcript_turns (
          session_id, turn_index, user_prompt, assistant_response, turn_text, turn_vector, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insertTurn.run("gap-sess", 1, "Prompt One", "Answer One", "P1 A1", vecA, 1001);
      insertTurn.run("gap-sess", 2, "Prompt Two", "Answer Two", "P2 A2", vecB, 1002);
      insertTurn.run("gap-sess", 3, "Prompt Three", "Answer Three", "P3 A3", vecC, 1003);

      // Delete middle row so surviving IDs are [1, 3]
      db.exec("DELETE FROM transcript_turns WHERE id = 2;");

      runMigrations(db);

      expect(db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      const rows = db
        .prepare(
          `SELECT t.id, t.user_prompt, t.assistant_response, te.turn_id, te.text_hash, te.vector
           FROM transcript_turns t
           JOIN turn_embeddings te ON te.turn_id = t.id
           ORDER BY t.id ASC;`,
        )
        .all() as Array<{
        id: number;
        user_prompt: string;
        assistant_response: string | null;
        turn_id: number;
        text_hash: string;
        vector: Uint8Array;
      }>;

      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.id)).toEqual([1, 3]);
      for (const r of rows) {
        expect(r.turn_id).toBe(r.id);
      }
      expect(Buffer.from(rows[0].vector)).toEqual(vecA);
      expect(rows[0].text_hash).toBe(computeTurnTextHash("Prompt One", "Answer One"));
      expect(Buffer.from(rows[1].vector)).toEqual(vecC);
      expect(rows[1].text_hash).toBe(computeTurnTextHash("Prompt Three", "Answer Three"));
    } finally {
      db.close();
    }
  });

  it("migrates 2,500 V1 transcript_steps with deleted middle range (950..1050) across multiple keyset batches without skips or duplicates", () => {
    const db = new DatabaseSync(":memory:");
    vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      createLegacyV1Schema(db);
      db.exec(`
        INSERT INTO sessions (id, adapter, title, created_at, last_active_at)
        VALUES ('batch-sess', 'antigravity', 'Multi-Batch', 1000, 2000);
      `);

      const insertStep = db.prepare(`
        INSERT INTO transcript_steps (
          session_id, turn_index, step_index, step_order, category, status, content, created_at
        ) VALUES ('batch-sess', 1, ?, ?, 'agent', 'DONE', ?, ?)
      `);
      db.exec("BEGIN;");
      for (let i = 1; i <= 2500; i++) {
        insertStep.run(i, i, `payload-${i}`, 1000 + i);
      }
      db.exec("DELETE FROM transcript_steps WHERE id BETWEEN 950 AND 1050;");
      db.exec("COMMIT;");

      runMigrations(db);

      expect(db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      const rows = db
        .prepare(
          `SELECT st.id, st.step_order, sp.step_id, sp.content_z
           FROM transcript_steps st
           JOIN step_payloads sp ON sp.step_id = st.id
           ORDER BY st.id ASC;`,
        )
        .all() as Array<{ id: number; step_order: number; step_id: number; content_z: Uint8Array }>;

      expect(rows).toHaveLength(2399);
      const seenIds = new Set<number>();
      for (const r of rows) {
        expect(seenIds.has(r.id)).toBe(false);
        seenIds.add(r.id);
        expect(r.id < 950 || r.id > 1050).toBe(true);
        expect(r.step_id).toBe(r.id);
        expect(r.step_order).toBe(r.id);
        expect(decodePayload(r.content_z)).toBe(`payload-${r.id}`);
      }
      // Verify exact boundary rows around batch threshold (1000) and gap (949, 1051)
      expect(seenIds.has(949)).toBe(true);
      expect(seenIds.has(950)).toBe(false);
      expect(seenIds.has(1050)).toBe(false);
      expect(seenIds.has(1051)).toBe(true);
      expect(seenIds.has(2000)).toBe(true);
      expect(seenIds.has(2500)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("handles postCommit VACUUM SQLITE_FULL failure gracefully with structured stderr warning and zero stdout writes", () => {
    const db = new DatabaseSync(":memory:");
    const origExec = db.exec.bind(db);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      vi.spyOn(db, "exec").mockImplementation((sql: string) => {
        if (sql.includes("VACUUM")) {
          throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
        }
        return origExec(sql);
      });

      expect(() => runMigrations(db)).not.toThrow();
      expect(db.prepare("PRAGMA user_version;").get()).toEqual({ user_version: 1 });
      expect(errorSpy).toHaveBeenCalledWith(
        "[Chronicle DB] Post-migration VACUUM skipped:",
        expect.objectContaining({
          operation: "migration.postCommit.vacuum",
          version: 1,
          error: "database or disk is full",
        }),
      );
      expect(stdoutSpy).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});

describe("SqliteHistoryStore — Schema V2 Runtime Contracts & EQP", () => {
  it("supports includePayloads: false, sparse step_payloads, sparse turn_embeddings, getTurns non-join, tokens, thrashing sampleError, and FTS5 conflict replacement", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "runtime-v2.db");
    const store = new SqliteHistoryStore(dbPath);
    let inspector: DatabaseSync | undefined;

    try {
      // normalizeTurnVector rejects empty and oversized vectors
      expect(() => normalizeTurnVector([])).toThrow(RangeError);
      expect(() => normalizeTurnVector(new Float32Array(0))).toThrow(RangeError);
      expect(() => normalizeTurnVector(new Float32Array(EMBEDDING_DIMENSION + 1))).toThrow(RangeError);

      const session: SessionData = {
        id: "v2-sess-1",
        adapter: "antigravity",
        title: "V2 Runtime Test",
        projectPath: "d:/projects/v2",
        createdAt: 10000,
        lastActiveAt: 11000,
        firstPrompt: "test v2",
      };

      const turns: TurnData[] = [
        {
          turnIndex: 1,
          userPrompt: "Turn with undefined vector",
          assistantResponse: "Alpha response",
          turnVector: undefined,
          errorCount: 2,
          createdAt: 10001,
        },
        {
          turnIndex: 2,
          userPrompt: "Turn with empty array vector",
          assistantResponse: "Beta response",
          turnVector: [],
          errorCount: 0,
          createdAt: 10002,
        },
        {
          turnIndex: 3,
          userPrompt: "Turn with explicit zero-magnitude 384 vector",
          assistantResponse: "Gamma response",
          turnVector: new Float32Array(EMBEDDING_DIMENSION),
          errorCount: 1,
          createdAt: 10003,
        },
      ];

      const steps: StepData[] = [
        {
          stepIndex: 1,
          turnIndex: 1,
          stepOrder: 1,
          category: undefined,
          kind: "mcp",
          status: "ERROR",
          toolName: "patch_file",
          serverName: "patchitright",
          filePath: "src/app.ts",
          content: "Applying patch 1",
          thinking: "Need to fix line 42",
          toolArgs: JSON.stringify({ file: "src/app.ts", line: 42 }),
          toolResult: "Error: target mismatch".repeat(20),
          errorMessage: "Patch target mismatch at line 42",
          inputTokens: 1500,
          cacheReadTokens: 1200,
          cacheWriteTokens: 0,
          contextTokens: 2700,
          thinkingTokens: 300,
          outputTokens: 120,
          tokenSource: "exact",
          createdAt: 10001,
        },
        {
          stepIndex: 2,
          turnIndex: 1,
          stepOrder: 2,
          category: "execution",
          kind: "mcp",
          status: "ERROR",
          toolName: "patch_file",
          serverName: "patchitright",
          filePath: "src/app.ts",
          errorMessage: "Patch target mismatch at line 42",
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          contextTokens: 0,
          thinkingTokens: 0,
          outputTokens: 0,
          tokenSource: "estimated",
          createdAt: 10002,
        },
        {
          stepIndex: 3,
          turnIndex: 1,
          stepOrder: 3,
          category: "execution",
          kind: "mcp",
          status: "ERROR",
          toolName: "patch_file",
          serverName: "patchitright",
          filePath: "src/app.ts",
          errorMessage: "Patch target mismatch at line 42",
          createdAt: 10003,
        },
        {
          // All-NULL/empty payload step -> must skip step_payloads INSERT
          stepIndex: 4,
          turnIndex: 1,
          stepOrder: 4,
          category: "system",
          status: "DONE",
          content: "",
          createdAt: 10004,
        },
      ];

      store.saveSession(session, turns, steps);

      // Verify getTurns() does NOT hydrate turnVector
      const fetchedTurns = store.getTurns("v2-sess-1");
      expect(fetchedTurns).toHaveLength(3);
      for (const t of fetchedTurns) {
        expect(t.turnVector).toBeUndefined();
      }

      // Verify sparse turn_embeddings and sparse step_payloads via a second DatabaseSync handle
      const inspectDb = new DatabaseSync(dbPath);
      inspector = inspectDb;
      expect(inspectDb.prepare("SELECT COUNT(*) AS cnt FROM transcript_turns;").get()).toEqual({ cnt: 3 });
      expect(inspectDb.prepare("SELECT COUNT(*) AS cnt FROM turn_embeddings;").get()).toEqual({ cnt: 1 });
      const embJoin = inspectDb
        .prepare("SELECT t.turn_index FROM turn_embeddings te JOIN transcript_turns t ON t.id = te.turn_id;")
        .get();
      expect(embJoin).toEqual({ turn_index: 3 });

      expect(inspectDb.prepare("SELECT COUNT(*) AS cnt FROM transcript_steps;").get()).toEqual({ cnt: 4 });
      expect(inspectDb.prepare("SELECT COUNT(*) AS cnt FROM step_payloads;").get()).toEqual({ cnt: 3 });

      // Invalid token_source rejected by CHECK constraint
      expect(() =>
        inspectDb
          .prepare(
            `INSERT INTO transcript_steps (
               session_id, turn_index, step_index, step_order, category, status, created_at, token_source
             ) VALUES ('v2-sess-1', 1, 99, 99, 'system', 'DONE', 10099, 'bogus')`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);

      // Default getSteps hydrates all 5 payload fields + per-step tokens (positive, explicit 0, undefined)
      const fullSteps = store.getSteps("v2-sess-1");
      expect(fullSteps).toHaveLength(4);
      expect(fullSteps[0]).toMatchObject({
        content: "Applying patch 1",
        thinking: "Need to fix line 42",
        toolArgs: JSON.stringify({ file: "src/app.ts", line: 42 }),
        toolResult: "Error: target mismatch".repeat(20),
        errorMessage: "Patch target mismatch at line 42",
        inputTokens: 1500,
        cacheReadTokens: 1200,
        cacheWriteTokens: 0,
        contextTokens: 2700,
        thinkingTokens: 300,
        outputTokens: 120,
        tokenSource: "exact",
      });
      expect(fullSteps[1]).toMatchObject({
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        contextTokens: 0,
        thinkingTokens: 0,
        outputTokens: 0,
        tokenSource: "estimated",
      });
      expect(fullSteps[2].inputTokens).toBeUndefined();
      expect(fullSteps[2].tokenSource).toBeUndefined();
      expect(fullSteps[3]).toMatchObject({ stepIndex: 4, category: "system", status: "DONE" });
      expect(fullSteps[3].category === "system" ? fullSteps[3].content : undefined).toBeUndefined();
      expect(fullSteps[3].category === "execution" ? fullSteps[3].errorMessage : undefined).toBeUndefined();

      // Verify default getStepsForTurns hydrates payloads and per-step tokens identically
      const fullByTurn = store.getStepsForTurns("v2-sess-1", [1]).get(1) ?? [];
      expect(fullByTurn).toHaveLength(4);
      expect(fullByTurn[0]).toMatchObject({
        content: "Applying patch 1",
        thinking: "Need to fix line 42",
        toolArgs: JSON.stringify({ file: "src/app.ts", line: 42 }),
        toolResult: "Error: target mismatch".repeat(20),
        errorMessage: "Patch target mismatch at line 42",
        inputTokens: 1500,
        cacheReadTokens: 1200,
        cacheWriteTokens: 0,
        contextTokens: 2700,
        thinkingTokens: 300,
        outputTokens: 120,
        tokenSource: "exact",
      });
      expect(fullByTurn[1]).toMatchObject({
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        contextTokens: 0,
        thinkingTokens: 0,
        outputTokens: 0,
        tokenSource: "estimated",
      });
      expect(fullByTurn[2].inputTokens).toBeUndefined();
      expect(fullByTurn[2].tokenSource).toBeUndefined();

      // includePayloads: false skips compressed payloads while preserving errorMessage & hot metadata
      const slimSteps = store.getSteps("v2-sess-1", { includePayloads: false });
      const slim0 = slimSteps[0];
      expect(slim0.category === "agent" || slim0.category === undefined ? slim0.content : undefined).toBeUndefined();
      expect(slim0.category === "agent" || slim0.category === undefined ? slim0.thinking : undefined).toBeUndefined();
      expect(
        slim0.category === "execution" || slim0.category === undefined ? slim0.toolArgs : undefined,
      ).toBeUndefined();
      expect(
        slim0.category === "execution" || slim0.category === undefined ? slim0.toolResult : undefined,
      ).toBeUndefined();
      expect(slim0.category === "execution" || slim0.category === undefined ? slim0.errorMessage : undefined).toBe(
        "Patch target mismatch at line 42",
      );
      expect(slim0.category === "execution" || slim0.category === undefined ? slim0.toolName : undefined).toBe(
        "patch_file",
      );
      expect(slim0.category === "execution" || slim0.category === undefined ? slim0.filePath : undefined).toBe(
        "src/app.ts",
      );
      expect(slim0.status).toBe("ERROR");
      expect(slim0.inputTokens).toBe(1500);

      const slimByTurn = store.getStepsForTurns("v2-sess-1", [1], { includePayloads: false }).get(1) ?? [];
      expect(slimByTurn).toHaveLength(4);
      const slimTurn0 = slimByTurn[0];
      expect(
        slimTurn0.category === "agent" || slimTurn0.category === undefined ? slimTurn0.content : undefined,
      ).toBeUndefined();
      expect(
        slimTurn0.category === "agent" || slimTurn0.category === undefined ? slimTurn0.thinking : undefined,
      ).toBeUndefined();
      expect(
        slimTurn0.category === "execution" || slimTurn0.category === undefined ? slimTurn0.toolArgs : undefined,
      ).toBeUndefined();
      expect(
        slimTurn0.category === "execution" || slimTurn0.category === undefined ? slimTurn0.toolResult : undefined,
      ).toBeUndefined();
      expect(
        slimTurn0.category === "execution" || slimTurn0.category === undefined ? slimTurn0.errorMessage : undefined,
      ).toBe("Patch target mismatch at line 42");
      expect(
        slimTurn0.category === "execution" || slimTurn0.category === undefined ? slimTurn0.toolName : undefined,
      ).toBe("patch_file");

      // Thrashing sampleError joined from step_payloads
      const report = store.getToolUsageStats({ projectPath: "d:/projects/v2" });
      expect(report.thrashingTools).toHaveLength(1);
      expect(report.thrashingTools[0].sampleError).toBe("Patch target mismatch at line 42");

      // Metadata-only saveSession preserves error_count, total_turns, total_steps
      store.saveSession({
        id: "v2-sess-1",
        adapter: "antigravity",
        title: "V2 Runtime Test Updated",
        createdAt: 10000,
        lastActiveAt: 12000,
        firstPrompt: "test v2",
      });
      const updated = store.getSession("v2-sess-1");
      expect(updated?.errorCount).toBe(3);
      expect(updated?.totalTurns).toBe(3);
      expect(updated?.totalSteps).toBe(4);
      expect(store.listSessions({ hasErrors: true }).map((s) => s.id)).toEqual(["v2-sess-1"]);
      expect(store.listSessions({ hasErrors: false })).toEqual([]);

      // ON CONFLICT REPLACE on duplicate turn keys leaves zero FTS5 ghost hits
      inspectDb.exec("PRAGMA recursive_triggers = ON;");
      inspectDb
        .prepare(
          `INSERT INTO transcript_turns (session_id, turn_index, user_prompt, assistant_response, is_undone, created_at)
           VALUES ('v2-sess-1', 1, 'ReplacementUniqueKeyword', 'Updated answer', 0, 10050)`,
        )
        .run();
      expect(() =>
        inspectDb.exec("INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('integrity-check');"),
      ).not.toThrow();
      expect(store.searchTurnsFTS("Alpha", 5)).toEqual([]);
      expect(store.searchTurnsFTS("ReplacementUniqueKeyword", 5)).toHaveLength(1);
    } finally {
      inspector?.close();
      store.close();
    }
  });

  it("chains PayloadCodecError with entity context in mapRowToStepData on both getSteps and getStepsForTurns", () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "corrupt-payload.db");
    const store = new SqliteHistoryStore(dbPath);
    let corruptor: DatabaseSync | undefined;

    try {
      store.saveSession(
        {
          id: "corrupt-sess",
          adapter: "antigravity",
          title: "Corrupt Payload Test",
          createdAt: 1000,
          firstPrompt: "corrupt",
        },
        [
          {
            turnIndex: 1,
            userPrompt: "corrupt",
            assistantResponse: "resp",
            createdAt: 1000,
          },
        ],
        [
          {
            stepIndex: 1,
            turnIndex: 1,
            stepOrder: 7,
            category: "execution",
            status: "DONE",
            toolName: "read_file",
            toolResult: "valid initial payload",
            createdAt: 1001,
          },
        ],
      );

      corruptor = new DatabaseSync(dbPath);
      const payloadColumns = ["content_z", "thinking_z", "tool_args_z", "tool_result_z"] as const;
      for (const col of payloadColumns) {
        corruptor.exec(
          "UPDATE step_payloads SET content_z = NULL, thinking_z = NULL, tool_args_z = NULL, tool_result_z = NULL;",
        );
        corruptor.exec(`UPDATE step_payloads SET ${col} = X'ff0102';`);

        let getStepsErr: unknown;
        try {
          store.getSteps("corrupt-sess");
        } catch (err) {
          getStepsErr = err;
        }
        expect(getStepsErr).toBeInstanceOf(Error);
        const err1 = getStepsErr as Error & { cause?: unknown };
        expect(err1.message).toContain("corrupt-sess");
        expect(err1.message).toContain("turn_index=1");
        expect(err1.message).toContain("step_order=7");
        expect(err1.message).toContain(col);
        expect(err1.cause).toBeInstanceOf(PayloadCodecError);

        let getStepsForTurnsErr: unknown;
        try {
          store.getStepsForTurns("corrupt-sess", [1]);
        } catch (err) {
          getStepsForTurnsErr = err;
        }
        expect(getStepsForTurnsErr).toBeInstanceOf(Error);
        const err2 = getStepsForTurnsErr as Error & { cause?: unknown };
        expect(err2.message).toContain("corrupt-sess");
        expect(err2.message).toContain("turn_index=1");
        expect(err2.message).toContain("step_order=7");
        expect(err2.message).toContain(col);
        expect(err2.cause).toBeInstanceOf(PayloadCodecError);
      }
    } finally {
      corruptor?.close();
      store.close();
    }
  });

  it("verifies EXPLAIN QUERY PLAN for buildListSessionsSql(created) and buildToolUsageStatsSql before and after ANALYZE", () => {
    const db = new DatabaseSync(":memory:");
    try {
      initDatabaseSchema(db);

      const insertSession = db.prepare(`
        INSERT INTO sessions (id, adapter, title, created_at, last_active_at, first_prompt)
        VALUES (?, 'antigravity', ?, ?, ?, 'prompt')
      `);
      const insertStep = db.prepare(`
        INSERT INTO transcript_steps (
          session_id, turn_index, step_index, step_order, category, status,
          server_name, tool_name, tool_duration_ms, created_at, is_undone
        ) VALUES (?, 1, ?, ?, 'execution', ?, 'patchitright', 'patch_file', 45, ?, 0)
      `);

      for (let i = 1; i <= 25; i++) {
        insertSession.run(`s-${i}`, `Session ${i}`, 1000 + i * 10, 2000 + i * 10);
        insertStep.run(`s-${i}`, 1, 1, i % 4 === 0 ? "ERROR" : "DONE", 1000 + i);
      }

      const listQuery = buildListSessionsSql({ sortBy: "created" });
      const statsSql = buildToolUsageStatsSql("SELECT id FROM sessions ORDER BY last_active_at DESC LIMIT ?");

      const assertPlans = () => {
        const listPlan = (
          db.prepare(`EXPLAIN QUERY PLAN ${listQuery.sql}`).all(...listQuery.params) as Array<{ detail: string }>
        )
          .map((r) => r.detail)
          .join("\n");
        expect(listPlan).toContain("SCAN s USING INDEX idx_sessions_created");
        expect(listPlan).not.toContain("TEMP B-TREE FOR ORDER BY");

        const statsPlan = (db.prepare(`EXPLAIN QUERY PLAN ${statsSql}`).all(10) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join("\n");
        expect(statsPlan).toMatch(/SEARCH st USING (?:COVERING )?INDEX idx_steps_exec_stats/);
      };

      // Before ANALYZE
      assertPlans();

      // After ANALYZE
      db.exec("ANALYZE;");
      assertPlans();

      // Verify extreme limit/offset clamping does not cause SQLite REAL datatype mismatch
      const clampedQuery = buildListSessionsSql({ limit: 1e25, offset: 1e25 });
      expect(() => db.prepare(clampedQuery.sql).all(...clampedQuery.params)).not.toThrow();
    } finally {
      db.close();
    }
  });
});
