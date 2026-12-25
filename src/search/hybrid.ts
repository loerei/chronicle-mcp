import type { GranularDetailLevel, TranscriptComponentDetailLevel, TranscriptDetailLevel } from "../adapters/types.js";
import { stripAnsi } from "../adapters/utils.js";
import { type SearchResult as DbSearchResult, getStore, type SearchHistoryFilter } from "../db.js";
import { getEmbeddingClient } from "../embeddings.js";
import { formatSearchHistoryMarkdown, projectFields } from "../presentation.js";

export type { GranularDetailLevel, TranscriptComponentDetailLevel, TranscriptDetailLevel };

export type SearchResult = DbSearchResult;

export type { SearchHistoryFilter };

export interface SearchHistoryOptions {
  query?: string;
  mode?: "hybrid" | "semantic" | "keyword";
  scope?: "workspace" | "all";
  projectPath?: string;
  filter?: SearchHistoryFilter;
  limit?: number;
  format?: "markdown" | "json";
  detailLevel?: "compact" | "full";
  fields?: string[] | string;
  order?: string[] | string;
  maxSnippetChars?: number;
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
  createdAt: number;
  conversationLink: string;
}

export function dotProduct(a: number[], b: number[]): number {
  let val = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    val += a[i] * b[i];
  }
  return val;
}

export function tryFormatPayload(data: any, maxChars: number): string {
  if (data === undefined || data === null) return "";
  let text = "";
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      text = JSON.stringify(parsed, null, 2);
    } catch {
      text = stripAnsi(data);
    }
  } else {
    try {
      text = JSON.stringify(data, null, 2);
    } catch {
      text = String(data);
    }
  }

  if (maxChars > 0 && text.length > maxChars) {
    return text.slice(0, maxChars) + `\n... [Truncated: output exceeded ${maxChars} characters]`;
  }
  return text;
}

export async function searchHistory(
  optionsOrQueryVector: SearchHistoryOptions | number[] | Float32Array,
  legacyLimit = 5,
  legacyOptions: {
    projectPath?: string;
    scope?: "workspace" | "all";
    filter?: SearchHistoryFilter;
  } = {},
): Promise<any> {
  const store = getStore();

  // Handle legacy signature (queryVector, limit, options)
  if (Array.isArray(optionsOrQueryVector) || optionsOrQueryVector instanceof Float32Array) {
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

  const options: SearchHistoryOptions = optionsOrQueryVector || {};
  const query = options.query ? options.query.trim() : "";
  if (!query) {
    if (options.format === "markdown") {
      return `No matching history turns found for "${query}".`;
    }
    return [];
  }

  const mode = options.mode || "hybrid";
  const limit =
    typeof options.limit === "number" && !Number.isNaN(options.limit)
      ? Math.max(1, Math.min(Math.floor(options.limit), 100))
      : 5;
  const maxSnippetChars =
    typeof options.maxSnippetChars === "number" && !Number.isNaN(options.maxSnippetChars)
      ? Math.max(20, Math.min(Math.floor(options.maxSnippetChars), 500))
      : 120;
  const candidateLimit = Math.max(limit * 3, 20);
  const projectPath = options.projectPath;
  const scope = options.scope ?? "workspace";
  const filter = options.filter;

  let candidates: SearchHistoryResult[] = [];

  if (mode === "keyword") {
    const ftsResults = store.searchTurnsFTS(query, candidateLimit, {
      projectPath,
      scope,
      filter,
    });
    candidates = ftsResults.map((r, idx) => ({
      sessionId: r.sessionId,
      turnIndex: r.turnIndex,
      title: r.title,
      role: r.role,
      projectPath: r.projectPath,
      score: 1 / (60 + idx + 1),
      matchedUserPrompt: r.userPrompt,
      matchedAssistantSnippet: r.assistantSnippet,
      createdAt: r.createdAt,
      conversationLink: `conversation://${r.sessionId}`,
    }));
  } else if (mode === "semantic") {
    const [queryVec] = await getEmbeddingClient().embed([query]);
    const vecResults = store.searchTurnsVector(queryVec, candidateLimit, {
      projectPath,
      scope,
      filter,
    });
    candidates = vecResults.map((r) => ({
      sessionId: r.sessionId,
      turnIndex: r.turnIndex,
      title: r.title,
      role: r.role,
      projectPath: r.projectPath,
      score: r.similarity,
      matchedUserPrompt: r.userPrompt,
      matchedAssistantSnippet: r.assistantSnippet,
      createdAt: r.createdAt,
      conversationLink: `conversation://${r.sessionId}`,
    }));
  } else {
    // mode === "hybrid" (Default)
    const ftsResults = store.searchTurnsFTS(query, candidateLimit, {
      projectPath,
      scope,
      filter,
    });
    let vecResults: any[] = [];
    try {
      const [queryVec] = await getEmbeddingClient().embed([query]);
      vecResults = store.searchTurnsVector(queryVec, candidateLimit, {
        projectPath,
        scope,
        filter,
      });
    } catch (e: any) {
      console.error("[Chronicle Search] Embedding generation fallback to keyword-only:", e?.message || String(e));
    }

    const rrfScores = new Map<string, { item: any; rrfScore: number }>();

    // Reciprocal Rank Fusion: RRF(d) = sum 1 / (k + rank), k = 60
    ftsResults.forEach((r, idx) => {
      const key = `${r.sessionId}:${r.turnIndex}`;
      const rank = idx + 1;
      const score = 1 / (60 + rank);
      rrfScores.set(key, { item: r, rrfScore: score });
    });

    vecResults.forEach((r, idx) => {
      const key = `${r.sessionId}:${r.turnIndex}`;
      const rank = idx + 1;
      const score = 1 / (60 + rank);
      if (rrfScores.has(key)) {
        rrfScores.get(key)!.rrfScore += score;
      } else {
        rrfScores.set(key, { item: r, rrfScore: score });
      }
    });

    candidates = Array.from(rrfScores.values()).map(({ item, rrfScore }) => ({
      sessionId: item.sessionId,
      turnIndex: item.turnIndex,
      title: item.title,
      role: item.role,
      projectPath: item.projectPath,
      score: rrfScore,
      matchedUserPrompt: item.userPrompt,
      matchedAssistantSnippet: item.assistantSnippet,
      createdAt: item.createdAt,
      conversationLink: `conversation://${item.sessionId}`,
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

  const slicedCandidates = candidates.slice(0, limit);

  if (options.format === "markdown") {
    return formatSearchHistoryMarkdown(query, slicedCandidates, mode, maxSnippetChars);
  }

  if (options.format === "json") {
    if (options.fields || options.order) {
      return projectFields(slicedCandidates, options.fields ?? options.order, "search");
    }
    if (options.detailLevel === "compact") {
      return projectFields(slicedCandidates, undefined, "search");
    }
    return slicedCandidates;
  }

  if (options.fields || options.order) {
    return projectFields(slicedCandidates, options.fields ?? options.order, "search");
  }

  return slicedCandidates;
}
