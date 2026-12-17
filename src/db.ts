import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getAntigravityAdapter } from "./adapters/Antigravity.js";
import type {
  ArtifactDescriptor,
  PerToolStat,
  SessionData,
  SessionRelationshipNode,
  SessionRelationshipResult,
  StepData,
  ThrashingTool,
  ToolUsageReport,
  ToolUsageStatsOptions,
  TurnData,
} from "./adapters/types.js";
import { cosineSimilarityFloat32, EMBEDDING_DIMENSION } from "./embeddings.js";
import { parseTimeRange } from "./storage/filters.js";
import { initDatabaseSchema } from "./storage/migrations.js";
import { openDatabase } from "./storage/pragmas.js";
import {
  buildToolUsageReport,
  legacyQueryShim,
  legacySaveShim,
  legacySearchShim,
  normalizeQueryVector,
  SqliteHistoryStore,
} from "./storage/SqliteHistoryStore.js";
import type {
  FTSSearchResult,
  GetStepsOptions,
  GetTurnsOptions,
  HistoryStore,
  ListSessionsOptions,
  QueryOptions,
  QueryResult,
  SearchHistoryFilter,
  SearchResult,
  SessionEmbeddings,
  StepCategory,
  VectorInput,
  VectorSearchResult,
} from "./storage/types.js";

export { parseTimeRange, sanitizeFts5Query } from "./storage/filters.js";
export { computeTurnTextHash, initDatabaseSchema } from "./storage/migrations.js";
export { legacyQueryShim, legacySaveShim, legacySearchShim, SqliteHistoryStore } from "./storage/SqliteHistoryStore.js";
export type {
  FTSSearchResult,
  GetStepsOptions,
  GetTurnsOptions,
  HistoryStore,
  ListSessionsOptions,
  OpenDatabaseOptions,
  QueryOptions,
  QueryResult,
  SearchHistoryFilter,
  SearchResult,
  SessionEmbeddings,
  StepCategory,
  StepSortMode,
  VectorInput,
  VectorSearchResult,
} from "./storage/types.js";

// ============================================================
// 2. Helper Functions
// ============================================================

function matchInMemoryTurnFilter(
  session: SessionData,
  turn: TurnData,
  resolvedProjectPath: string | undefined,
  filter: SearchHistoryFilter | undefined,
): boolean {
  if (
    resolvedProjectPath !== undefined &&
    !session.projectPath?.toLowerCase().includes(resolvedProjectPath.toLowerCase())
  ) {
    return false;
  }

  if (filter?.role !== undefined && !session.role?.toLowerCase().includes(filter.role.toLowerCase())) {
    return false;
  }

  if (filter?.onlySubagents === true && !session.parentId) {
    return false;
  }

  const errCount = turn.errorCount ?? 0;
  if ((filter?.hasErrors === true && errCount <= 0) || (filter?.hasErrors === false && errCount > 0)) {
    return false;
  }

  if (filter?.timeRange !== undefined) {
    const range = parseTimeRange(filter.timeRange);
    if (range) {
      const turnTime = turn.createdAt ?? session.createdAt;
      if (range.start !== null && turnTime < range.start) return false;
      if (range.end !== null && turnTime > range.end) return false;
    }
  }

  return true;
}

export function matchToolCall(call: any, targetServer?: string, targetTool?: string | string[]): boolean {
  const name = call.name || "";
  let callServer = "";
  let callTool = "";

  if (name === "call_mcp_tool" && call.args) {
    callServer = call.args.ServerName || "";
    callTool = call.args.ToolName || "";
  } else {
    const parts = name.split("/");
    if (parts.length === 2) {
      callServer = parts[0];
      callTool = parts[1];
    } else {
      callTool = name;
    }
  }

  let matchesTool = true;
  let matchesServer = true;

  if (targetTool !== undefined) {
    if (Array.isArray(targetTool)) {
      matchesTool = targetTool.some(
        (t) => callTool === t || callTool.endsWith("/" + t) || name === t || name.endsWith("/" + t),
      );
    } else {
      matchesTool =
        callTool === targetTool ||
        callTool.endsWith("/" + targetTool) ||
        name === targetTool ||
        name.endsWith("/" + targetTool);
    }
  }
  if (targetServer !== undefined) {
    matchesServer =
      callServer === targetServer || name.startsWith(targetServer + "/") || name.includes("_" + targetServer + "_");
  }

  return matchesTool && matchesServer;
}

export function isConversationStep(step: StepData): boolean {
  if (step.category === "user" || step.type === "USER_INPUT") return true;
  return !!((step.category === "agent" || step.type === "PLANNER_RESPONSE") && step.content?.trim());
}

export function matchStepCategory(step: StepData, categories: StepCategory[]): boolean {
  if (categories.includes("conversation_steps") && isConversationStep(step)) return true;
  if (categories.includes("tool_calls") && (step.toolName || step.toolCalls || step.category === "execution"))
    return true;
  if (
    categories.includes("tool_results") &&
    (step.kind === "mcp" ||
      step.kind === "command" ||
      step.type === "MCP_TOOL" ||
      step.type === "COMMAND" ||
      step.source === "SYSTEM" ||
      step.toolResult)
  )
    return true;
  if (categories.includes("thinking") && step.thinking && step.thinking.trim() !== "") return true;
  if (
    categories.includes("system_events") &&
    (step.category === "system" ||
      step.type === "CHECKPOINT" ||
      step.status === "ERROR" ||
      step.kind === "subagent" ||
      step.type === "INVOKE_SUBAGENT" ||
      step.source === "SYSTEM")
  )
    return true;
  return false;
}

// ============================================================
// 3. Database Initialization & DDL
// ============================================================

function getDefaultDbPath(): string {
  return path.join(os.homedir(), ".config", "chronicle-mcp", "history.db");
}

let dbInstance: DatabaseSync | null = null;

export function setDb(db: DatabaseSync): void {
  dbInstance = db;
}

let storeInstance: HistoryStore | null = null;

export function setStore(store: HistoryStore): void {
  storeInstance = store;
}

export function getStore(): HistoryStore {
  if (storeInstance) {
    return storeInstance;
  }
  storeInstance = new SqliteHistoryStore(getDefaultDbPath());
  return storeInstance;
}

export function getDb(): DatabaseSync {
  if (dbInstance) {
    return dbInstance;
  }

  const db = openDatabase(getDefaultDbPath());
  try {
    initDatabaseSchema(db);
    dbInstance = db;
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {}
    throw err;
  }
}

// ============================================================
// 4. In-Memory History Store (Test Double & Cache)
// ============================================================

export class InMemoryHistoryStore implements HistoryStore {
  private readonly sessionsMap = new Map<string, SessionData>();
  private readonly turnsMap = new Map<string, TurnData[]>();
  private readonly stepsMap = new Map<string, StepData[]>();

  saveSession(session: SessionData, turns?: TurnData[], steps?: StepData[]): void {
    const safeSteps = steps || session.steps || [];
    const existing = this.sessionsMap.get(session.id);

    let effectiveParentId = session.parentId || null;
    if (!effectiveParentId && existing?.parentId) {
      const pCheck = this.sessionsMap.get(existing.parentId);
      if (pCheck && pCheck.createdAt <= (session.createdAt ?? Date.now())) {
        effectiveParentId = existing.parentId;
      }
    }
    if (effectiveParentId === session.id || session.rootId === session.id) {
      effectiveParentId = null;
    }

    const parent = effectiveParentId ? this.sessionsMap.get(effectiveParentId) : undefined;
    let resolvedDepth = session.depth && session.depth > 0 ? session.depth : 0;
    if (!resolvedDepth) {
      resolvedDepth = parent ? (parent.depth ?? 0) + 1 : (existing?.depth ?? 0);
    }
    const resolvedRootId =
      session.rootId || parent?.rootId || parent?.id || effectiveParentId || existing?.rootId || null;

    let title = session.title ?? existing?.title ?? "Untitled Session";
    if (existing?.title) {
      const isGeneric = (t: string) =>
        t.startsWith("Session ") || t.startsWith("Untitled") || t.startsWith("Unknown") || t === "";
      if (isGeneric(title) && !isGeneric(existing.title)) {
        title = existing.title;
      }
    }

    const effectiveArtifacts =
      session.artifacts && session.artifacts.length > 0 ? session.artifacts : existing?.artifacts || [];
    const effectiveFilesTouched =
      session.filesTouched && session.filesTouched.length > 0 ? session.filesTouched : existing?.filesTouched || [];
    const effectiveMetadata =
      session.metadata && Object.keys(session.metadata).length > 0 ? session.metadata : existing?.metadata || {};
    const effectiveFirstPrompt =
      session.firstPrompt && session.firstPrompt !== "" ? session.firstPrompt : existing?.firstPrompt || "";
    const effectiveRole = session.role ?? existing?.role ?? undefined;
    const effectiveProjectPath = session.projectPath ?? existing?.projectPath ?? null;
    const effectiveLogMtime = session.logMtime ?? existing?.logMtime ?? undefined;
    const effectiveLogSize = session.logSize ?? existing?.logSize ?? undefined;

    const stepTimestamps = safeSteps.map((s) => s.createdAt).filter((t): t is number => t !== undefined);
    const lastActiveAt =
      stepTimestamps.length > 0
        ? Math.max(...stepTimestamps)
        : (session.lastActiveAt ?? session.createdAt ?? Date.now());

    const totalTurns = turns ? turns.length : (session.totalTurns ?? existing?.totalTurns ?? 0);
    const totalSteps = steps ? steps.length : (session.totalSteps ?? existing?.totalSteps ?? safeSteps.length);

    let effectiveTurns: TurnData[] = [];
    if (turns) {
      effectiveTurns = turns.map((t) => ({ ...t }));
    } else if (existing?.turns) {
      effectiveTurns = [...existing.turns];
    }

    let effectiveSteps: StepData[] = [];
    if (steps) {
      effectiveSteps = steps.map((s) => ({ ...s }));
    } else if (existing?.steps) {
      effectiveSteps = [...existing.steps];
    }

    const sessionCopy: SessionData = {
      ...session,
      title,
      role: effectiveRole,
      projectPath: effectiveProjectPath,
      parentId: effectiveParentId,
      rootId: resolvedRootId,
      depth: resolvedDepth,
      createdAt: session.createdAt ?? existing?.createdAt ?? Date.now(),
      lastActiveAt,
      totalTurns,
      totalSteps,
      totalTokens: session.totalTokens ?? existing?.totalTokens ?? 0,
      artifacts: [...effectiveArtifacts],
      filesTouched: [...effectiveFilesTouched],
      firstPrompt: effectiveFirstPrompt,
      metadata: { ...effectiveMetadata },
      logMtime: effectiveLogMtime,
      logSize: effectiveLogSize,
      lifecycle: session.lifecycle ?? existing?.lifecycle,
      turns: effectiveTurns,
      steps: effectiveSteps,
    };
    this.sessionsMap.set(session.id, sessionCopy);

    if (turns) {
      this.turnsMap.set(
        session.id,
        turns.map((t) => {
          let vec: Float32Array;
          if (!t.turnVector || t.turnVector.length === 0) {
            vec = new Float32Array(EMBEDDING_DIMENSION);
          } else if (t.turnVector.length === EMBEDDING_DIMENSION) {
            vec =
              t.turnVector instanceof Float32Array ? new Float32Array(t.turnVector) : Float32Array.from(t.turnVector);
          } else {
            vec = new Float32Array(EMBEDDING_DIMENSION);
            vec.set(t.turnVector);
          }
          return {
            ...t,
            turnVector: vec,
          };
        }),
      );
    }

    if (steps) {
      this.stepsMap.set(
        session.id,
        steps.map((s) => ({ ...s })),
      );
    }

    const referencedChildIds = new Set<string>([
      ...(Array.isArray(session.subagentIds) ? session.subagentIds : []),
      ...safeSteps.filter((st: any) => st?.subagentSessionId).map((st: any) => st.subagentSessionId as string),
    ]);
    for (const childId of referencedChildIds) {
      if (childId && childId !== session.id) {
        let child = this.sessionsMap.get(childId);
        if (!child) {
          child = {
            id: childId,
            adapter: session.adapter || "unknown",
            title: "Unknown Subagent",
            createdAt: session.createdAt || Date.now(),
            lastActiveAt: session.lastActiveAt || Date.now(),
            firstPrompt: "",
            parentId: session.id,
            rootId: resolvedRootId || session.id,
            depth: resolvedDepth + 1,
          };
          this.sessionsMap.set(childId, child);
        } else {
          child.parentId = child.parentId || session.id;
          child.rootId = child.rootId || resolvedRootId || session.id;
          if ((child.depth ?? 0) === 0 && resolvedDepth + 1 > 0) {
            child.depth = resolvedDepth + 1;
          }
        }
      }
    }

    const updateDescendants = (parentId: string, newRoot: string, curDepth: number) => {
      if (curDepth >= 20) return;
      for (const s of this.sessionsMap.values()) {
        if (s.parentId === parentId && s.id !== parentId) {
          s.rootId = newRoot;
          s.depth = curDepth + 1;
          updateDescendants(s.id, newRoot, curDepth + 1);
        }
      }
    };
    updateDescendants(session.id, resolvedRootId || session.id, resolvedDepth);
  }

  getSessionLogStats(): Map<string, { logMtime: number; logSize: number }> {
    const result = new Map<string, { logMtime: number; logSize: number }>();
    for (const [id, s] of this.sessionsMap.entries()) {
      if (s.logMtime !== undefined && s.logSize !== undefined) {
        result.set(id, { logMtime: s.logMtime, logSize: s.logSize });
      }
    }
    return result;
  }

  getSession(id: string): SessionData | null {
    if (!id || typeof id !== "string") return null;
    let session = this.sessionsMap.get(id);
    const cleanId = id.trim().toLowerCase();
    if (!session) {
      session = this.sessionsMap.get(cleanId);
    }
    if (!session) {
      for (const [sId, s] of this.sessionsMap.entries()) {
        if (sId.toLowerCase() === cleanId) {
          session = s;
          break;
        }
      }
    }
    if (!session && cleanId.length >= 6) {
      const matches: SessionData[] = [];
      for (const [sId, s] of this.sessionsMap.entries()) {
        if (sId.toLowerCase().startsWith(cleanId)) {
          matches.push(s);
        }
      }
      if (matches.length > 0) {
        matches.sort((a, b) => {
          const aTime = a.lastActiveAt ?? a.createdAt ?? 0;
          const bTime = b.lastActiveAt ?? b.createdAt ?? 0;
          if (bTime !== aTime) return bTime - aTime;
          return (b.createdAt ?? 0) - (a.createdAt ?? 0);
        });
        session = matches[0];
      }
    }
    if (!session) return null;

    const actualId = session.id;
    return {
      ...session,
      turns: this.getTurns(actualId, { includeUndone: true }),
      steps: this.getSteps(actualId, { includeUndone: true }),
    };
  }

  listSessions(options: ListSessionsOptions = {}): SessionData[] {
    let sessions = Array.from(this.sessionsMap.values());

    if (options.adapter !== undefined) {
      sessions = sessions.filter((s) => s.adapter === options.adapter);
    }

    if (options.parentId !== undefined) {
      if (options.parentId === "root" || options.parentId === "null") {
        sessions = sessions.filter((s) => !s.parentId);
      } else {
        sessions = sessions.filter((s) => s.parentId === options.parentId);
      }
    }

    if (options.role !== undefined) {
      sessions = sessions.filter((s) => s.role === options.role);
    }

    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    if (resolvedProjectPath !== undefined) {
      const pathFilter = resolvedProjectPath.toLowerCase();
      sessions = sessions.filter((s) => s.projectPath?.toLowerCase().includes(pathFilter));
    }

    if (options.hasErrors === true) {
      sessions = sessions.filter((s) => {
        const turns = this.turnsMap.get(s.id) || [];
        return turns.some((t) => (t.errorCount ?? 0) > 0);
      });
    } else if (options.hasErrors === false) {
      sessions = sessions.filter((s) => {
        const turns = this.turnsMap.get(s.id) || [];
        return !turns.some((t) => (t.errorCount ?? 0) > 0);
      });
    }

    if (options.timeRange !== undefined) {
      const range = parseTimeRange(options.timeRange);
      if (range) {
        sessions = sessions.filter((s) => {
          const activeTime = s.lastActiveAt ?? s.createdAt;
          if (range.start !== null && activeTime < range.start) return false;
          if (range.end !== null && activeTime > range.end) return false;
          return true;
        });
      }
    }

    const sortBy = options.sortBy || "active";
    sessions.sort((a, b) => {
      const timeA = sortBy === "created" ? a.createdAt : (a.lastActiveAt ?? a.createdAt);
      const timeB = sortBy === "created" ? b.createdAt : (b.lastActiveAt ?? b.createdAt);
      return timeB - timeA;
    });

    let limit: number | undefined;
    if (typeof options.limit === "number" && Number.isFinite(options.limit)) {
      limit = Math.max(1, Math.floor(options.limit));
    } else if (options.offset !== undefined) {
      limit = 10;
    }

    const offset =
      typeof options.offset === "number" && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;

    if (offset > 0) {
      sessions = sessions.slice(offset);
    }
    if (limit !== undefined) {
      sessions = sessions.slice(0, limit);
    }

    return sessions.map((s) => ({
      ...s,
      errorCount: (this.turnsMap.get(s.id) || []).reduce((acc, t) => acc + (t.errorCount || 0), 0),
    }));
  }

  private resolveActualSessionId(id: string): string {
    if (!id || typeof id !== "string") return id;
    if (this.sessionsMap.has(id)) return id;
    const cleanId = id.trim().toLowerCase();
    for (const sid of this.sessionsMap.keys()) {
      if (sid.toLowerCase() === cleanId || (cleanId.length >= 6 && sid.toLowerCase().startsWith(cleanId))) {
        return sid;
      }
    }
    return id;
  }

  getTurns(sessionId: string, options: GetTurnsOptions = {}): TurnData[] {
    const resolvedSessionId = this.resolveActualSessionId(sessionId);
    let turns = (this.turnsMap.get(resolvedSessionId) || []).map((t) => ({ ...t }));

    if (!options.includeUndone) {
      turns = turns.filter((t) => !t.isUndone);
    }

    const maxTurnIndex = turns.length > 0 ? Math.max(...turns.map((t) => t.turnIndex)) : 0;

    let targetTurn = options.turnIndex;
    if (targetTurn !== undefined && targetTurn < 0) {
      targetTurn = maxTurnIndex + 1 + targetTurn;
    }

    let startTurn = options.startTurn;
    if (startTurn !== undefined && startTurn < 0) {
      startTurn = maxTurnIndex + 1 + startTurn;
    }

    let endTurn = options.endTurn;
    if (endTurn !== undefined && endTurn < 0) {
      endTurn = maxTurnIndex + 1 + endTurn;
    }

    if (targetTurn !== undefined) {
      turns = turns.filter((t) => t.turnIndex === targetTurn);
    }
    if (startTurn !== undefined) {
      turns = turns.filter((t) => t.turnIndex >= startTurn!);
    }
    if (endTurn !== undefined) {
      turns = turns.filter((t) => t.turnIndex <= endTurn!);
    }

    turns.sort((a, b) => a.turnIndex - b.turnIndex);

    if (options.lastTurns !== undefined && options.lastTurns > 0) {
      turns = turns.slice(-options.lastTurns);
    }

    if (options.order === "reverse_chronological") {
      turns.reverse();
    }

    if (options.limit !== undefined) {
      turns = turns.slice(0, options.limit);
    }

    return turns;
  }

  getSteps(sessionId: string, options: GetStepsOptions = {}): StepData[] {
    const resolvedSessionId = this.resolveActualSessionId(sessionId);
    let steps = (this.stepsMap.get(resolvedSessionId) || []).map((s) => ({ ...s }));

    if (!options.includeUndone) {
      steps = steps.filter((s) => !s.isUndone);
    }

    if (options.turnIndex !== undefined) {
      const turns = this.turnsMap.get(resolvedSessionId) || [];
      const maxTurn = turns.length > 0 ? Math.max(...turns.map((t) => t.turnIndex)) : 0;
      const resolvedTurn = options.turnIndex < 0 ? maxTurn + 1 + options.turnIndex : options.turnIndex;
      steps = steps.filter((s) => s.turnIndex === resolvedTurn);
    }

    if (options.stepIndex !== undefined) {
      steps = steps.filter((s) => s.stepIndex === options.stepIndex);
    }
    if (options.category !== undefined) {
      steps = steps.filter((s) => s.category === options.category);
    }
    if (options.kind !== undefined) {
      steps = steps.filter((s) => s.kind === options.kind);
    }
    if (options.status !== undefined) {
      steps = steps.filter((s) => s.status === options.status);
    }
    if (options.filePath !== undefined) {
      const fp = options.filePath.replaceAll("\\", "/").toLowerCase();
      steps = steps.filter((s) => s.filePath?.replaceAll("\\", "/").toLowerCase().includes(fp));
    }
    if (options.toolName !== undefined || options.serverName !== undefined) {
      steps = steps.filter((s) => {
        if (options.toolName !== undefined) {
          if (!s.toolName) return false;
          if (Array.isArray(options.toolName)) {
            if (options.toolName.length === 0 || !options.toolName.includes(s.toolName)) return false;
          } else if (s.toolName !== options.toolName) {
            return false;
          }
        }
        if (options.serverName !== undefined) {
          if (!s.serverName || s.serverName !== options.serverName) return false;
        }
        return true;
      });
    }

    steps.sort((a, b) => {
      const turnDiff = (a.turnIndex ?? 0) - (b.turnIndex ?? 0);
      if (turnDiff !== 0) return turnDiff;
      return (a.stepOrder ?? a.stepIndex) - (b.stepOrder ?? b.stepIndex);
    });

    if (options.limit !== undefined) {
      steps = steps.slice(0, options.limit);
    }

    return steps;
  }

  getStepsForTurns(sessionId: string, turnIndices: number[], options: GetStepsOptions = {}): Map<number, StepData[]> {
    const result = new Map<number, StepData[]>();
    if (!turnIndices || turnIndices.length === 0) {
      return result;
    }
    const turnIndexSet = new Set(turnIndices);
    for (const tIdx of turnIndexSet) {
      result.set(tIdx, []);
    }
    const allSteps = this.getSteps(sessionId, options);
    for (const step of allSteps) {
      if (step.turnIndex !== undefined && turnIndexSet.has(step.turnIndex)) {
        result.get(step.turnIndex)!.push(step);
      }
    }
    return result;
  }

  getSubtreeSessionIds(sessionId: string): string[] {
    const visited = new Set<string>();
    const gather = (id: string, depth: number) => {
      if (depth > 10 || visited.has(id)) return;
      visited.add(id);
      const children = Array.from(this.sessionsMap.values()).filter((s) => s.parentId === id);
      for (const child of children) {
        gather(child.id, depth + 1);
      }
    };
    gather(sessionId, 0);
    return Array.from(visited);
  }

  getSessionRelationship(
    sessionId: string,
    maxDepth = 3,
    includeAncestors = true,
    includeMandate = false,
  ): SessionRelationshipResult | null {
    const currentSession = this.sessionsMap.get(sessionId);
    if (!currentSession) return null;

    const effectiveMaxDepth = Math.min(Math.max(1, maxDepth || 3), 10);

    const buildNode = (s: SessionData, currentDepth: number, visited: Set<string>): SessionRelationshipNode => {
      const turns = this.turnsMap.get(s.id) || [];
      const node: SessionRelationshipNode = {
        id: s.id,
        adapter: s.adapter,
        title: s.title,
        role: s.role,
        projectPath: s.projectPath,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt,
        parentId: s.parentId,
        rootId: s.rootId,
        depth: currentDepth,
        totalTurns: turns.length,
        ...(includeMandate && s.firstPrompt ? { mandate: s.firstPrompt } : {}),
        artifacts: s.artifacts ? [...s.artifacts] : [],
        lifecycle: s.lifecycle || { status: "completed", hasTurnCompletion: true },
      };
      if (s.adapter === "antigravity") {
        node.inbox = getAntigravityAdapter().getInbox(s.id);
      }

      if (currentDepth < effectiveMaxDepth) {
        const directChildren = Array.from(this.sessionsMap.values()).filter(
          (cand) => cand.parentId === s.id && !visited.has(cand.id),
        );
        if (directChildren.length > 0) {
          node.children = directChildren.map((c) => {
            const branchVisited = new Set(visited);
            branchVisited.add(c.id);
            return buildNode(c, currentDepth + 1, branchVisited);
          });
        }
      }
      return node;
    };

    const ancestors: SessionRelationshipNode[] = [];
    let rootSessionId = currentSession.rootId || currentSession.parentId || currentSession.id;

    if (includeAncestors) {
      let curParentId = currentSession.parentId;
      let depthCounter = 1;
      const ancVisited = new Set<string>([currentSession.id]);
      while (curParentId && depthCounter <= 10 && !ancVisited.has(curParentId)) {
        ancVisited.add(curParentId);
        const pSession = this.sessionsMap.get(curParentId);
        if (!pSession) break;
        ancestors.unshift({
          id: pSession.id,
          adapter: pSession.adapter,
          title: pSession.title,
          role: pSession.role,
          projectPath: pSession.projectPath,
          createdAt: pSession.createdAt,
          lastActiveAt: pSession.lastActiveAt,
          parentId: pSession.parentId,
          rootId: pSession.rootId,
          depth: depthCounter,
          ...(includeMandate && pSession.firstPrompt ? { mandate: pSession.firstPrompt } : {}),
          artifacts: pSession.artifacts ? [...pSession.artifacts] : [],
          lifecycle: pSession.lifecycle || { status: "completed", hasTurnCompletion: true },
          inbox: pSession.adapter === "antigravity" ? getAntigravityAdapter().getInbox(pSession.id) : undefined,
        });
        rootSessionId = pSession.id;
        curParentId = pSession.parentId;
        depthCounter++;
      }
    }

    const parentNode =
      currentSession.parentId && this.sessionsMap.get(currentSession.parentId)
        ? buildNode(
            this.sessionsMap.get(currentSession.parentId)!,
            0,
            new Set([currentSession.id, currentSession.parentId]),
          )
        : null;

    const visitedRoot = new Set<string>([currentSession.id]);
    const directChildren = Array.from(this.sessionsMap.values()).filter((s) => s.parentId === currentSession.id);
    const childrenNodes = directChildren.map((c) => {
      const branchVisited = new Set(visitedRoot);
      branchVisited.add(c.id);
      return buildNode(c, 1, branchVisited);
    });

    const siblings = currentSession.parentId
      ? Array.from(this.sessionsMap.values())
          .filter((s) => s.parentId === currentSession.parentId && s.id !== currentSession.id)
          .map((s) => buildNode(s, 0, new Set([s.id])))
      : [];

    const currentNode = buildNode(currentSession, 0, visitedRoot);
    delete currentNode.children;

    return {
      sessionId: currentSession.id,
      rootSessionId,
      parent: parentNode,
      ancestors,
      current: currentNode,
      children: childrenNodes,
      siblings,
    };
  }

  getArtifactDescriptors(sessionId: string, includeSubtree = false, artifactName?: string): ArtifactDescriptor[] {
    const session = this.sessionsMap.get(sessionId);
    if (!session) return [];

    const descriptors: ArtifactDescriptor[] = [];
    const filterName = artifactName ? artifactName.toLowerCase() : undefined;

    const addArtifacts = (s: SessionData) => {
      if (s.artifacts) {
        for (const a of s.artifacts) {
          if (!filterName || a.toLowerCase().includes(filterName)) {
            descriptors.push({ sessionId: s.id, filename: a });
          }
        }
      }
    };

    addArtifacts(session);

    if (includeSubtree) {
      const subtreeIds = this.getSubtreeSessionIds(sessionId);
      for (const subId of subtreeIds) {
        if (subId !== sessionId) {
          const subSession = this.sessionsMap.get(subId);
          if (subSession) {
            addArtifacts(subSession);
          }
        }
      }
    }

    return descriptors;
  }

  getArtifacts(sessionId: string, includeSubtree = false, artifactName?: string): string[] {
    const descriptors = this.getArtifactDescriptors(sessionId, includeSubtree, artifactName);
    return Array.from(new Set(descriptors.map((d) => d.filename)));
  }

  getToolUsageStats(options: ToolUsageStatsOptions = {}): ToolUsageReport {
    const matchingSessions = this.listSessions({
      projectPath: options.projectPath,
      scope: options.scope,
      timeRange: options.timeRange,
      limit: options.limit ?? 30,
    });

    const sessionIds = new Set(matchingSessions.map((s) => s.id));
    const statsMap = new Map<
      string,
      {
        serverName: string;
        toolName: string;
        totalCalls: number;
        errorCount: number;
        successCount: number;
        totalDurationMs: number;
        durationCalls: number;
      }
    >();

    const thrashMap = new Map<
      string,
      {
        sessionId: string;
        turnIndex: number;
        serverName: string;
        toolName: string;
        consecutiveFailures: number;
        sampleError?: string;
      }
    >();

    let totalCalls = 0;
    let totalErrors = 0;

    for (const sid of sessionIds) {
      const steps = this.stepsMap.get(sid) || [];
      for (const step of steps) {
        if (step.isUndone || step.category !== "execution" || !step.toolName) {
          continue;
        }

        totalCalls++;
        const sName = step.serverName || "native";
        const tName = step.toolName || "unknown";
        const key = `${sName}::${tName}`;

        let entry = statsMap.get(key);
        if (!entry) {
          entry = {
            serverName: sName,
            toolName: tName,
            totalCalls: 0,
            errorCount: 0,
            successCount: 0,
            totalDurationMs: 0,
            durationCalls: 0,
          };
          statsMap.set(key, entry);
        }

        entry.totalCalls++;
        if (step.status === "ERROR") {
          totalErrors++;
          entry.errorCount++;

          const thrashKey = `${sid}::${step.turnIndex ?? 1}::${sName}::${tName}`;
          let thrash = thrashMap.get(thrashKey);
          if (!thrash) {
            thrash = {
              sessionId: sid,
              turnIndex: step.turnIndex ?? 1,
              serverName: sName,
              toolName: tName,
              consecutiveFailures: 0,
              sampleError: (step.errorMessage || "").slice(0, 500),
            };
            thrashMap.set(thrashKey, thrash);
          }
          thrash.consecutiveFailures++;
          if (step.errorMessage && !thrash.sampleError) {
            thrash.sampleError = step.errorMessage.slice(0, 500);
          }
        } else if (step.status === "DONE") {
          entry.successCount++;
        }

        if (typeof step.toolDurationMs === "number" && step.toolDurationMs >= 0) {
          entry.totalDurationMs += step.toolDurationMs;
          entry.durationCalls++;
        }
      }
    }

    const tools: PerToolStat[] = Array.from(statsMap.values())
      .map((e) => ({
        serverName: e.serverName,
        toolName: e.toolName,
        totalCalls: e.totalCalls,
        errorCount: e.errorCount,
        successCount: e.successCount,
        failureRate: e.totalCalls > 0 ? Math.round((e.errorCount * 1000.0) / e.totalCalls) / 10.0 : 0.0,
        avgDurationMs: e.durationCalls > 0 ? Math.round((e.totalDurationMs * 10.0) / e.durationCalls) / 10.0 : 0.0,
      }))
      .sort((a, b) => b.totalCalls - a.totalCalls);

    const thrashingTools: ThrashingTool[] = Array.from(thrashMap.values())
      .filter((t) => t.consecutiveFailures >= 3)
      .sort((a, b) => b.consecutiveFailures - a.consecutiveFailures);

    return buildToolUsageReport(tools, thrashingTools, totalCalls, totalErrors);
  }

  searchTurnsVector(
    queryVector: VectorInput,
    limit: number,
    options: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
    } = {},
  ): VectorSearchResult[] {
    const floatVec = normalizeQueryVector(queryVector);

    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    const results: VectorSearchResult[] = [];

    for (const [sid, turns] of this.turnsMap.entries()) {
      const session = this.sessionsMap.get(sid);
      if (!session) continue;

      for (const turn of turns) {
        if (turn.isUndone || !turn.turnVector) continue;
        if (!matchInMemoryTurnFilter(session, turn, resolvedProjectPath, options.filter)) {
          continue;
        }

        const tVec =
          turn.turnVector instanceof Float32Array ? turn.turnVector : Float32Array.from(turn.turnVector as number[]);
        const similarity = cosineSimilarityFloat32(floatVec, tVec);
        const safeSimilarity = Number.isNaN(similarity) ? 0 : similarity;

        results.push({
          sessionId: sid,
          turnIndex: turn.turnIndex,
          title: session.title,
          role: session.role,
          projectPath: session.projectPath,
          similarity: safeSimilarity,
          userPrompt: (turn.userPrompt || "").slice(0, 500),
          assistantSnippet: (turn.assistantResponse || "").slice(0, 200),
          createdAt: turn.createdAt ?? session.createdAt,
        });
      }
    }

    results.sort((a, b) => b.similarity - a.similarity);
    return results.slice(0, limit);
  }

  searchTurnsFTS(
    queryText: string,
    limit: number,
    options: {
      projectPath?: string;
      scope?: "workspace" | "all";
      filter?: SearchHistoryFilter;
    } = {},
  ): FTSSearchResult[] {
    const query = queryText.toLowerCase();
    if (!query || query.trim().length === 0) {
      return [];
    }

    let resolvedProjectPath = options.projectPath;
    if (resolvedProjectPath === undefined && options.scope === "workspace") {
      resolvedProjectPath = this.getActiveProjectPath();
    }

    const results: FTSSearchResult[] = [];

    for (const [sid, turns] of this.turnsMap.entries()) {
      const session = this.sessionsMap.get(sid);
      if (!session) continue;

      for (const turn of turns) {
        if (turn.isUndone) continue;
        if (!matchInMemoryTurnFilter(session, turn, resolvedProjectPath, options.filter)) {
          continue;
        }

        let isMatch = false;
        if (options.filter?.onlyUserPrompts === true) {
          isMatch = (turn.userPrompt || "").toLowerCase().includes(query);
        } else {
          const promptMatch = (turn.userPrompt || "").toLowerCase().includes(query);
          const respMatch = (turn.assistantResponse || "").toLowerCase().includes(query);
          const textMatch = (turn.turnText || "").toLowerCase().includes(query);
          isMatch = promptMatch || respMatch || textMatch;
        }

        if (isMatch) {
          results.push({
            sessionId: sid,
            turnIndex: turn.turnIndex,
            title: session.title,
            role: session.role,
            projectPath: session.projectPath,
            rank: -1,
            userPrompt: (turn.userPrompt || "").slice(0, 500),
            assistantSnippet: (turn.assistantResponse || "").slice(0, 200),
            createdAt: turn.createdAt ?? session.createdAt,
          });
        }
      }
    }

    return results.slice(0, limit);
  }

  getActiveProjectPath(): string | undefined {
    let mostRecentTime = -1;
    let mostRecentPath: string | undefined;

    for (const session of this.sessionsMap.values()) {
      if (!session.projectPath) continue;
      const sessionTime = session.lastActiveAt ?? session.createdAt;
      if (sessionTime > mostRecentTime) {
        mostRecentTime = sessionTime;
        mostRecentPath = session.projectPath;
      }
    }
    return mostRecentPath;
  }

  close(): void {
    // No-op for in-memory store
  }

  // ============================================================
  // Transitional Shims for S2 Compatibility
  // ============================================================

  save(session: SessionData, embeddings?: SessionEmbeddings): void {
    legacySaveShim(this, session, embeddings);
  }

  query(options: QueryOptions): QueryResult {
    return legacyQueryShim(this, options);
  }

  search(
    queryVector: number[],
    limit: number,
    options?: { projectPath?: string; scope?: "workspace" | "all" },
  ): SearchResult[] {
    return legacySearchShim(this, queryVector, limit, options);
  }
}
