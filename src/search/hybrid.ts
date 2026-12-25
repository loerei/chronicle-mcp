import {
  type GranularDetailLevel,
  ToolDomainError,
  type ToolWarningCode,
  type TranscriptComponentDetailLevel,
  type TranscriptDetailLevel,
} from "../adapters/types.js";
import { stripAnsi } from "../adapters/utils.js";
import { type SearchResult as DbSearchResult, getStore, type HistoryStore, type SearchHistoryFilter } from "../db.js";
import { type EmbeddingClient, getEmbeddingClient } from "../embeddings.js";
import { logger } from "../logger.js";
import { sliceSafeUtf16, truncateField } from "../presentation.js";
import type { HydratedTurnRow, VectorSearchResult } from "../storage/types.js";

export type { GranularDetailLevel, TranscriptComponentDetailLevel, TranscriptDetailLevel };

export type SearchResult = DbSearchResult;

export type { SearchHistoryFilter };

export const MAX_SEARCH_CANDIDATE_POOL = 5_000;
export const DEFAULT_SEARCH_MAX_FIELD_CHARS = 200;

export interface FormatPayloadOptions {
  pretty?: boolean;
}

export interface SearchEngineDeps {
  store?: HistoryStore;
  embeddingClient?: EmbeddingClient;
  expandTurn?: (sessionId: string, turnIndex: number, detail?: TranscriptDetailLevel) => Promise<string>;
}

export interface SearchHistoryOptions {
  query?: string;
  mode?: "hybrid" | "semantic" | "keyword";
  scope?: "workspace" | "all";
  projectPath?: string;
  filter?: SearchHistoryFilter;
  adapter?: string;
  sessionId?: string;
  rootId?: string;
  onlyRoot?: boolean;
  offset?: number;
  limit?: number;
  maxFieldChars?: number | null;
  maxTotalChars?: number | null;
  expandTop?: number;
  expandDetail?: TranscriptDetailLevel;
  format?: "markdown" | "json";
  detailLevel?: "compact" | "full";
  fields?: string[] | string;
  order?: string[] | string;
  output?: string;
}

export interface SearchHistoryResult {
  sessionId: string;
  turnIndex: number;
  title: string;
  role?: string;
  projectPath?: string | null;
  score: number;
  matchedUserPrompt: string;
  matchedAssistantSnippet: string;
  matchedField: "user" | "assistant";
  createdAt: number;
  conversationLink: string;
  expanded?: string;
}

export interface SearchHistoryResponse {
  results: SearchHistoryResult[];
  requestedMode: "hybrid" | "semantic" | "keyword";
  effectiveMode: "hybrid" | "semantic" | "keyword";
  scoreKind: "rrf" | "cosine" | "rank_reciprocal";
  resolvedProjectPath: string | null;
  warnings: Array<{ code: ToolWarningCode; message: string }>;
}

interface RankedCandidate {
  turnId: number;
  sessionId: string;
  turnIndex: number;
  title: string;
  role?: string;
  projectPath?: string | null;
  score: number;
  createdAt: number;
}

export function dotProduct(a: number[], b: number[]): number {
  let val = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    val += a[i] * b[i];
  }
  return val;
}

export function tryFormatPayload(data: unknown, maxChars: number, options?: FormatPayloadOptions): string {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    throw new RangeError(`maxChars must be a non-negative safe integer, got ${String(maxChars)}.`);
  }
  if (data === undefined || data === null) return "";
  const pretty = options?.pretty !== false;
  let text = "";
  if (typeof data === "string") {
    const stripped = stripAnsi(data);
    if ((maxChars > 0 && stripped.length > maxChars) || !pretty) {
      text = stripped;
    } else {
      try {
        const parsed = JSON.parse(stripped);
        text = JSON.stringify(parsed, null, 2);
      } catch {
        text = stripped;
      }
    }
  } else {
    try {
      text = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    } catch {
      text = String(data);
    }
  }

  if (maxChars > 0 && text.length > maxChars) {
    return `${sliceSafeUtf16(text, maxChars)}\n... [Truncated: output exceeded ${maxChars} characters]`;
  }
  return text;
}

function getScoreKind(mode: "hybrid" | "semantic" | "keyword"): "rrf" | "cosine" | "rank_reciprocal" {
  if (mode === "hybrid") return "rrf";
  if (mode === "semantic") return "cosine";
  return "rank_reciprocal";
}

function tokenizeQueryForFieldMatch(query: string): string[] {
  const lowered = query.toLowerCase().trim();
  if (!lowered) return [];
  const rawTokens = lowered
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""))
    .filter(Boolean);
  if (rawTokens.length === 0) return [lowered];
  return [...new Set(rawTokens)];
}

function detectMatchedField(query: string, userPrompt: string, assistantResponse: string): "user" | "assistant" {
  const tokens = tokenizeQueryForFieldMatch(query);
  if (tokens.length === 0) return "user";
  const userLower = userPrompt.toLowerCase();
  const assistantLower = assistantResponse.toLowerCase();
  let userHits = 0;
  let assistantHits = 0;
  for (const token of tokens) {
    if (userLower.includes(token)) userHits++;
    if (assistantLower.includes(token)) assistantHits++;
  }
  return assistantHits > userHits ? "assistant" : "user";
}

async function acquireQueryVector(client: EmbeddingClient, query: string): Promise<Float32Array> {
  const embedded = await client.embed([query]);
  const queryVec = Array.isArray(embedded) ? embedded[0] : undefined;
  if (!queryVec || queryVec.length === 0) {
    throw new ToolDomainError("EMBEDDING_UNAVAILABLE", "Embedding provider returned an empty query vector.");
  }
  return queryVec;
}

export async function searchHistory(
  options: SearchHistoryOptions,
  deps?: SearchEngineDeps,
): Promise<SearchHistoryResponse>;
export async function searchHistory(
  queryVector: number[] | Float32Array,
  limit?: number,
  options?: {
    projectPath?: string;
    scope?: "workspace" | "all";
    filter?: SearchHistoryFilter;
  },
  deps?: SearchEngineDeps,
): Promise<DbSearchResult[]>;
export async function searchHistory(
  optionsOrQueryVector: SearchHistoryOptions | number[] | Float32Array,
  legacyLimitOrDeps: number | SearchEngineDeps = 5,
  legacyOptions: {
    projectPath?: string;
    scope?: "workspace" | "all";
    filter?: SearchHistoryFilter;
  } = {},
  legacyDeps?: SearchEngineDeps,
): Promise<SearchHistoryResponse | DbSearchResult[]> {
  // Handle legacy signature (queryVector, limit, options, deps?)
  if (Array.isArray(optionsOrQueryVector) || optionsOrQueryVector instanceof Float32Array) {
    const store = legacyDeps?.store ?? getStore();
    const legacyLimit = typeof legacyLimitOrDeps === "number" ? legacyLimitOrDeps : 5;
    const results = store.searchTurnsVector(optionsOrQueryVector, legacyLimit, legacyOptions);
    return results.map(
      (r): DbSearchResult => ({
        sessionId: r.sessionId,
        adapter: "",
        title: r.title,
        projectPath: r.projectPath,
        stepIndex: r.turnIndex,
        chunkText: r.userPrompt,
        similarity: r.similarity,
      }),
    );
  }

  const deps: SearchEngineDeps | undefined =
    typeof legacyLimitOrDeps === "object" && legacyLimitOrDeps !== null ? legacyLimitOrDeps : undefined;
  const store = deps?.store ?? getStore();
  const embeddingClient = deps?.embeddingClient ?? getEmbeddingClient();

  const options: SearchHistoryOptions = optionsOrQueryVector || {};
  const requestedMode = options.mode ?? "hybrid";
  let effectiveMode: "hybrid" | "semantic" | "keyword" = requestedMode;

  const effectiveFilter: SearchHistoryFilter | undefined =
    options.filter ||
    options.adapter !== undefined ||
    options.sessionId !== undefined ||
    options.rootId !== undefined ||
    options.onlyRoot !== undefined
      ? {
          ...options.filter,
          ...(options.adapter !== undefined ? { adapter: options.adapter } : {}),
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          ...(options.rootId !== undefined ? { rootId: options.rootId } : {}),
          ...(options.onlyRoot !== undefined ? { onlyRoot: options.onlyRoot } : {}),
        }
      : undefined;

  if (effectiveFilter?.onlyUserPrompts === true && requestedMode !== "keyword") {
    throw new ToolDomainError("INVALID_ARGUMENT", 'onlyUserPrompts: true is only supported when mode is "keyword".');
  }

  const maxFieldChars = options.maxFieldChars === undefined ? DEFAULT_SEARCH_MAX_FIELD_CHARS : options.maxFieldChars;
  if (maxFieldChars !== null && (!Number.isSafeInteger(maxFieldChars) || maxFieldChars < 0)) {
    throw new RangeError(`maxFieldChars must be a non-negative safe integer or null, got ${String(maxFieldChars)}.`);
  }

  const maxTotalChars = options.maxTotalChars;
  if (
    maxTotalChars !== undefined &&
    maxTotalChars !== null &&
    (!Number.isSafeInteger(maxTotalChars) || maxTotalChars < 0)
  ) {
    throw new RangeError(`maxTotalChars must be a non-negative safe integer or null, got ${String(maxTotalChars)}.`);
  }

  const expandTop = options.expandTop ?? 0;
  if (!Number.isSafeInteger(expandTop) || expandTop < 0 || expandTop > 5) {
    throw new RangeError(`expandTop must be an integer between 0 and 5, got ${String(options.expandTop)}.`);
  }

  const scope = options.scope ?? "all";
  const resolvedProjectPath =
    options.projectPath ?? (scope === "workspace" ? store.getActiveProjectPath() : undefined) ?? null;

  const limit =
    options.limit === undefined
      ? 5
      : Number.isFinite(options.limit)
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(options.limit)))
        : 5;
  const offset =
    typeof options.offset === "number" && Number.isFinite(options.offset)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(options.offset)))
      : 0;

  const query = options.query ? options.query.trim() : "";
  if (!query || limit === 0) {
    return {
      results: [],
      requestedMode,
      effectiveMode: requestedMode,
      scoreKind: getScoreKind(requestedMode),
      resolvedProjectPath,
      warnings: [],
    };
  }

  const warnings: Array<{ code: ToolWarningCode; message: string }> = [];
  const rawCandidateLimit = Math.max((offset + limit) * 3, 20);
  const candidateLimit = Math.min(rawCandidateLimit, MAX_SEARCH_CANDIDATE_POOL);
  if (rawCandidateLimit > MAX_SEARCH_CANDIDATE_POOL) {
    warnings.push({
      code: "FIELD_TRUNCATED",
      message: `Search candidate pool capped at ${MAX_SEARCH_CANDIDATE_POOL} (requested ${rawCandidateLimit} for offset=${offset}, limit=${limit}).`,
    });
  }

  const searchOpts = {
    projectPath: resolvedProjectPath ?? undefined,
    scope,
    filter: effectiveFilter,
    hydrateFullText: false as const,
  };

  let candidates: RankedCandidate[] = [];

  if (requestedMode === "keyword") {
    const ftsResults = store.searchTurnsFTS(query, candidateLimit, searchOpts);
    candidates = ftsResults.map((r, idx) => ({
      turnId: r.turnId,
      sessionId: r.sessionId,
      turnIndex: r.turnIndex,
      title: r.title,
      role: r.role,
      projectPath: r.projectPath,
      score: 1 / (60 + idx + 1),
      createdAt: r.createdAt,
    }));
  } else if (requestedMode === "semantic") {
    let queryVec: Float32Array;
    try {
      queryVec = await acquireQueryVector(embeddingClient, query);
    } catch (e: unknown) {
      if (e instanceof ToolDomainError && e.code === "EMBEDDING_UNAVAILABLE") {
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);
      throw new ToolDomainError("EMBEDDING_UNAVAILABLE", `Embedding generation failed: ${msg}`, { cause: e });
    }
    const vecResults = store.searchTurnsVector(queryVec, candidateLimit, searchOpts);
    candidates = vecResults.map((r) => ({
      turnId: r.turnId,
      sessionId: r.sessionId,
      turnIndex: r.turnIndex,
      title: r.title,
      role: r.role,
      projectPath: r.projectPath,
      score: r.similarity,
      createdAt: r.createdAt,
    }));
  } else {
    // requestedMode === "hybrid" (Default)
    const ftsResults = store.searchTurnsFTS(query, candidateLimit, searchOpts);
    let queryVec: Float32Array | null = null;
    try {
      queryVec = await acquireQueryVector(embeddingClient, query);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.warn("search.embedding_fallback", `Embedding generation fallback to keyword-only: ${msg}`, {
        tool: "search_history",
        code: "EMBEDDING_FALLBACK_TO_KEYWORD",
        error: e,
      });
      effectiveMode = "keyword";
      warnings.push({
        code: "EMBEDDING_FALLBACK_TO_KEYWORD",
        message: "Embedding generation failed; fell back to keyword search.",
      });
    }

    // Vector store query intentionally runs outside the embedding catch so DB/store errors propagate.
    const vecResults: VectorSearchResult[] = queryVec
      ? store.searchTurnsVector(queryVec, candidateLimit, searchOpts)
      : [];

    const rrfScores = new Map<
      string,
      {
        turnId: number;
        sessionId: string;
        turnIndex: number;
        title: string;
        role?: string;
        projectPath?: string | null;
        createdAt: number;
        rrfScore: number;
      }
    >();

    // Reciprocal Rank Fusion: RRF(d) = sum 1 / (k + rank), k = 60
    ftsResults.forEach((r, idx) => {
      const key = `${r.sessionId}:${r.turnIndex}`;
      const rank = idx + 1;
      rrfScores.set(key, {
        turnId: r.turnId,
        sessionId: r.sessionId,
        turnIndex: r.turnIndex,
        title: r.title,
        role: r.role,
        projectPath: r.projectPath,
        createdAt: r.createdAt,
        rrfScore: 1 / (60 + rank),
      });
    });

    vecResults.forEach((r, idx) => {
      const key = `${r.sessionId}:${r.turnIndex}`;
      const rank = idx + 1;
      const existing = rrfScores.get(key);
      if (existing) {
        existing.rrfScore += 1 / (60 + rank);
      } else {
        rrfScores.set(key, {
          turnId: r.turnId,
          sessionId: r.sessionId,
          turnIndex: r.turnIndex,
          title: r.title,
          role: r.role,
          projectPath: r.projectPath,
          createdAt: r.createdAt,
          rrfScore: 1 / (60 + rank),
        });
      }
    });

    candidates = Array.from(rrfScores.values()).map((entry) => ({
      turnId: entry.turnId,
      sessionId: entry.sessionId,
      turnIndex: entry.turnIndex,
      title: entry.title,
      role: entry.role,
      projectPath: entry.projectPath,
      score: entry.rrfScore,
      createdAt: entry.createdAt,
    }));
  }

  // Deterministic tie-breaking
  candidates.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
    const timeDiff = b.createdAt - a.createdAt;
    if (timeDiff !== 0) return timeDiff;
    const sessDiff = a.sessionId.localeCompare(b.sessionId);
    if (sessDiff !== 0) return sessDiff;
    return a.turnIndex - b.turnIndex;
  });

  const slicedCandidates = candidates.slice(offset, offset + limit);
  const hydratedMap: Map<number, HydratedTurnRow> =
    slicedCandidates.length > 0
      ? store.getTurnsByIds(slicedCandidates.map((c) => c.turnId))
      : new Map<number, HydratedTurnRow>();

  const results: SearchHistoryResult[] = [];
  for (const c of slicedCandidates) {
    const hydrated = hydratedMap.get(c.turnId);
    if (!hydrated) continue;

    const fullPrompt = hydrated.userPrompt ?? "";
    const fullAssistant = hydrated.assistantResponse ?? "";
    const matchedField = detectMatchedField(query, fullPrompt, fullAssistant);
    const matchedUserPrompt = truncateField(fullPrompt, maxFieldChars);
    const matchedAssistantSnippet = truncateField(fullAssistant, maxFieldChars);

    results.push({
      sessionId: c.sessionId,
      turnIndex: c.turnIndex,
      title: c.title,
      role: c.role,
      projectPath: c.projectPath,
      score: c.score,
      matchedUserPrompt,
      matchedAssistantSnippet,
      matchedField,
      createdAt: c.createdAt,
      conversationLink: `conversation://${c.sessionId}`,
    });
  }

  if (expandTop > 0 && deps?.expandTurn) {
    const expandCount = Math.min(expandTop, results.length);
    for (let i = 0; i < expandCount; i++) {
      results[i].expanded = await deps.expandTurn(results[i].sessionId, results[i].turnIndex, options.expandDetail);
    }
  }

  if (typeof maxTotalChars === "number" && maxTotalChars > 0) {
    let used = 0;
    const budgeted: SearchHistoryResult[] = [];
    let truncated = false;
    for (const r of results) {
      const size = r.matchedUserPrompt.length + r.matchedAssistantSnippet.length + (r.expanded?.length ?? 0);
      if (budgeted.length > 0 && used + size > maxTotalChars) {
        truncated = true;
        break;
      }
      budgeted.push(r);
      used += size;
    }
    if (truncated) {
      warnings.push({
        code: "FIELD_TRUNCATED",
        message: `Search results capped at maxTotalChars=${maxTotalChars} (showing ${budgeted.length}/${results.length} hits; pass offset=${offset + budgeted.length} or maxTotalChars=0).`,
      });
      results.length = 0;
      results.push(...budgeted);
    }
  }

  return {
    results,
    requestedMode,
    effectiveMode,
    scoreKind: getScoreKind(effectiveMode),
    resolvedProjectPath,
    warnings,
  };
}
