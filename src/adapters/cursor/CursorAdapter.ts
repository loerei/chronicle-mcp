import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProgressReporter } from "../../progress.js";
import type { DiscoverSessionsOptions, HistoryAdapter, SessionData } from "../types.js";
import { normalizeFileUriOrPath } from "../utils.js";
import { parseCursorComposer } from "./parser.js";

const BUBBLE_BATCH_SIZE = 500;
const SQLITE_BUSY_TIMEOUT_MS = 3000;

export interface CursorAdapterOptions {
  dbPath?: string;
  db?: DatabaseSync;
}

export class CursorAdapter implements HistoryAdapter {
  readonly name = "cursor";
  private readonly customDbPath?: string;
  private readonly customDb?: DatabaseSync;
  private readonly lastDbRuns = new Map<string, { logMtime: number; logSize: number; sessionIds: string[] }>();

  constructor(options?: string | DatabaseSync | CursorAdapterOptions) {
    if (typeof options === "string") {
      this.customDbPath = options;
    } else if (options && typeof options === "object") {
      if ("prepare" in options) {
        this.customDb = options as DatabaseSync;
      } else {
        this.customDbPath = options.dbPath;
        this.customDb = options.db;
      }
    }
  }

  private getDbPath(): string {
    if (this.customDbPath) {
      return this.customDbPath;
    }

    const homedir = os.homedir();
    let dbPath = path.join(homedir, "AppData", "Roaming", "Cursor", "User", "globalStorage", "state.vscdb");

    if (!fs.existsSync(dbPath)) {
      if (os.platform() === "darwin") {
        dbPath = path.join(homedir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
      } else if (os.platform() === "linux") {
        dbPath = path.join(homedir, ".config", "Cursor", "User", "globalStorage", "state.vscdb");
      }
    }
    return dbPath;
  }

  private parseComposers(data: any, sessions: SessionData[]): void {
    if (!data.composers || typeof data.composers !== "object") return;
    for (const compId of Object.keys(data.composers)) {
      const comp = data.composers[compId];
      const parsed = parseCursorComposer(compId, comp);
      if (parsed) sessions.push(parsed);
    }
  }

  private parseComposerRow(row: any, sessions: SessionData[]): void {
    try {
      const rawVal = row.value;
      if (!rawVal) return;

      const data = JSON.parse(rawVal);
      if (row.key.includes("composerStates")) {
        this.parseComposers(data, sessions);
      } else {
        const compId = row.key.replace("composer.composerState.", "");
        const parsed = parseCursorComposer(compId, data);
        if (parsed) sessions.push(parsed);
      }
    } catch (e) {
      console.warn("CursorAdapter failed to parse composer row:", e);
    }
  }

  private parseWorkspacePath(workspaceJson: any): string | null {
    const uriStr = workspaceJson?.folder || workspaceJson?.workspace || null;
    if (!uriStr || typeof uriStr !== "string") return null;
    return normalizeFileUriOrPath(uriStr);
  }

  private resolveDiskKVWorkspacePath(composerData: any, dbPath: string): string | null {
    if (composerData.workspaceIdentifier?.uri?.fsPath) {
      return normalizeFileUriOrPath(String(composerData.workspaceIdentifier.uri.fsPath));
    }
    if (composerData.workspaceIdentifier?.id) {
      const wsId = String(composerData.workspaceIdentifier.id);
      if (!wsId || wsId === "." || wsId === ".." || wsId.includes("/") || wsId.includes("\\") || wsId.includes("\0")) {
        return null;
      }

      const storageRoot = path.resolve(path.dirname(path.dirname(dbPath)), "workspaceStorage");
      const workspaceDir = path.resolve(storageRoot, wsId);
      const relative = path.relative(storageRoot, workspaceDir);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        return null;
      }

      const workspaceJsonPath = path.join(workspaceDir, "workspace.json");
      if (fs.existsSync(workspaceJsonPath)) {
        try {
          const wsJson = JSON.parse(fs.readFileSync(workspaceJsonPath, "utf-8"));
          return this.parseWorkspacePath(wsJson);
        } catch {}
      }
    }
    return null;
  }

  private retrieveConversationBubbles(db: DatabaseSync, composerId: string, composerData: any): any[] {
    const bubbleHeaders = Array.isArray(composerData.fullConversationHeadersOnly)
      ? composerData.fullConversationHeadersOnly
      : [];
    if (bubbleHeaders.length === 0) return [];

    const orderedKeys: string[] = [];
    for (const header of bubbleHeaders) {
      if (header?.bubbleId !== undefined && header?.bubbleId !== null) {
        orderedKeys.push(`bubbleId:${composerId}:${header.bubbleId}`);
      }
    }
    if (orderedKeys.length === 0) return [];

    const bubbleMap = new Map<string, any>();
    for (let offset = 0; offset < orderedKeys.length; offset += BUBBLE_BATCH_SIZE) {
      const batch = orderedKeys.slice(offset, offset + BUBBLE_BATCH_SIZE);
      const placeholders = batch.map(() => "?").join(",");
      const stmt = db.prepare(`SELECT key, value FROM cursorDiskKV WHERE key IN (${placeholders})`);
      const rows = stmt.all(...batch) as Array<{ key: string; value?: string }>;
      for (const row of rows) {
        if (row?.value) {
          try {
            bubbleMap.set(row.key, JSON.parse(row.value));
          } catch {}
        }
      }
    }

    const conversationBubbles: any[] = [];
    for (const key of orderedKeys) {
      const parsed = bubbleMap.get(key);
      if (parsed !== undefined) {
        conversationBubbles.push(parsed);
      }
    }
    return conversationBubbles;
  }

  private parseDiskKVRow(row: any, db: DatabaseSync, dbPath: string, sessions: SessionData[]): void {
    try {
      const composerId = row.key.replace("composerData:", "");
      const composerData = JSON.parse(row.value);
      if (!composerData) return;

      const resolvedWorkspacePath = this.resolveDiskKVWorkspacePath(composerData, dbPath);
      const conversationBubbles = this.retrieveConversationBubbles(db, composerId, composerData);

      if (conversationBubbles.length > 0) {
        const state = {
          createdAt: composerData.createdAt || Date.now(),
          workspacePath: resolvedWorkspacePath,
          conversation: conversationBubbles,
        };
        const parsed = parseCursorComposer(composerId, state);
        if (parsed) {
          sessions.push(parsed);
        }
      }
    } catch (rowErr) {
      console.warn("CursorAdapter failed to parse cursorDiskKV composer row:", rowErr);
    }
  }

  async discoverSessions(options?: DiscoverSessionsOptions | ProgressReporter): Promise<SessionData[]> {
    const opts: DiscoverSessionsOptions =
      options && typeof options === "object" && "update" in options
        ? { reporter: options as ProgressReporter }
        : ((options as DiscoverSessionsOptions) ?? {});

    let db: DatabaseSync | null = null;
    let shouldClose = false;
    let statMtime: number | undefined;
    let statSize: number | undefined;
    const resolvedDbPath = this.getDbPath();

    if (this.customDb) {
      db = this.customDb;
    } else {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolvedDbPath);
      } catch (err: any) {
        if (err?.code !== "ENOENT") {
          console.error(`CursorAdapter failed to stat SQLite database at ${resolvedDbPath}:`, err?.message || err);
        }
        return [];
      }

      const currentMtime = Math.floor(stat.mtimeMs);
      const currentSize = stat.size;
      statMtime = currentMtime;
      statSize = currentSize;

      if (!opts.force && opts.cachedStats !== undefined) {
        const lastRun = this.lastDbRuns.get(resolvedDbPath);
        if (
          lastRun &&
          lastRun.logMtime === currentMtime &&
          lastRun.logSize === currentSize &&
          lastRun.sessionIds.every((sid) => {
            const cached = opts.cachedStats!.get(sid);
            return cached !== undefined && cached.logMtime === currentMtime && cached.logSize === currentSize;
          })
        ) {
          return [];
        }
      }

      try {
        db = new DatabaseSync(resolvedDbPath, { readOnly: true });
        shouldClose = true;
        db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      } catch (openErr) {
        if (db) {
          try {
            db.close();
          } catch {}
        }
        console.warn("CursorAdapter failed to open SQLite database in readOnly mode:", openErr);
        return [];
      }
    }

    const sessions: SessionData[] = [];

    try {
      // 1. Try cursorDiskKV first
      const diskKVCheck = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cursorDiskKV'")
        .get() as any;

      if (diskKVCheck) {
        const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all() as any[];

        for (const row of rows) {
          this.parseDiskKVRow(row, db, resolvedDbPath, sessions);
        }
      }

      // 2. Fall back to ItemTable if no sessions found
      if (sessions.length === 0) {
        const tableCheck = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ItemTable'")
          .get() as any;

        if (tableCheck) {
          const rows = db
            .prepare(
              "SELECT key, value FROM ItemTable WHERE key LIKE 'composer.composerState%' OR key LIKE 'composer.composerStates%'",
            )
            .all() as any[];

          for (const row of rows) {
            this.parseComposerRow(row, sessions);
          }
        }
      }

      if (!this.customDb && statMtime !== undefined && statSize !== undefined) {
        for (const s of sessions) {
          s.logMtime = statMtime;
          s.logSize = statSize;
        }
        this.lastDbRuns.set(resolvedDbPath, {
          logMtime: statMtime,
          logSize: statSize,
          sessionIds: sessions.map((s) => s.id),
        });
      }
    } catch (e) {
      console.warn("CursorAdapter discoverSessions database error:", e);
    } finally {
      if (shouldClose && db) {
        try {
          db.close();
        } catch {}
      }
    }

    return sessions;
  }
}
