import { readPackageVersion } from "./config.js";

export interface ChronicleGuideArgs {
  topic?: string | string[];
  topics?: string | string[];
}

export type ChronicleGuideTopic = "general" | "search" | "artifacts" | "subagents" | "benchmarks" | "debug_errors";

export interface NormalizedTopicResult {
  validTopics: ChronicleGuideTopic[];
  invalidTopics: string[];
}

export const CANONICAL_TOPICS: ChronicleGuideTopic[] = [
  "general",
  "search",
  "artifacts",
  "subagents",
  "benchmarks",
  "debug_errors",
];

const DISCOVERABILITY_FOOTER =
  "---\n*Topics: `general` | `search` | `artifacts` | `subagents` | `benchmarks` | `debug_errors` | `all` — Resources: `chronicle://guide/{topic}`, `chronicle://status`, `chronicle://sessions/{sessionId}/artifacts/{filename}`, `chronicle://sessions/{sessionId}/inbox`*";

export function normalizeTopics(args?: ChronicleGuideArgs): NormalizedTopicResult {
  const rawTokens: string[] = [];

  const extractTokens = (val: unknown) => {
    if (typeof val === "string") {
      rawTokens.push(...val.split(","));
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string") {
          rawTokens.push(...item.split(","));
        }
      }
    }
  };

  if (args) {
    extractTokens(args.topic);
    extractTokens(args.topics);
  }

  const sanitizedTokens = rawTokens.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0);

  const expandedTokens: string[] = [];
  for (const token of sanitizedTokens) {
    if (token === "all") {
      expandedTokens.push(...CANONICAL_TOPICS);
    } else {
      expandedTokens.push(token);
    }
  }

  const validTopics: ChronicleGuideTopic[] = [];
  const invalidTopics: string[] = [];
  const seenValid = new Set<ChronicleGuideTopic>();
  const seenInvalid = new Set<string>();

  for (const token of expandedTokens) {
    if ((CANONICAL_TOPICS as string[]).includes(token)) {
      const topic = token as ChronicleGuideTopic;
      if (!seenValid.has(topic)) {
        seenValid.add(topic);
        validTopics.push(topic);
      }
    } else {
      if (!seenInvalid.has(token)) {
        seenInvalid.add(token);
        invalidTopics.push(token);
      }
    }
  }

  if (validTopics.length === 0) {
    validTopics.push("general");
  }

  return { validTopics, invalidTopics };
}

export function renderGeneralGuide(): string {
  const version = readPackageVersion();
  return `## Topic: General Quickstart & Tool Surface

### chronicle-mcp (v${version})

Local conversation history, execution steps, subagent hierarchies, artifacts, and token benchmarks across Antigravity and Cursor workspaces. Pure-retriever v3 surface: 8 tools, \`ServerOptions.instructions\`, and 4 MCP resources.

### Four Orthogonal Retrieval Axes

| Axis | Parameters | Contract |
| :--- | :--- | :--- |
| **Select** | Flat predicates, \`scope: "all" \\| "workspace"\` (default \`"all"\`), \`timeRange: { start?, end? }\`, \`groupBy\` (\`query_steps\`) | Strict ISO-8601 dates (\`YYYY-MM-DD\`) or datetimes with \`Z\`/offset. Unknown keys and invalid cross-field combinations are rejected. |
| **Slice** | \`offset\` (\`>= 0\`), \`limit\` (\`>= 1\`, no artificial 100 cap), \`turnIndex\` / \`startTurn\`-\`endTurn\` / \`lastTurns\`, \`startStep\`-\`endStep\`, \`startLine\`-\`endLine\`, literal \`matchText\` | Case-insensitive literal substring matching only (no RegExp). Responses report \`totalCount\` / \`hasMore\` or continuation hints. |
| **Include / Project** | \`fields\` (\`camelCase\` enum array), \`detailLevel\` (\`"compact" \\| "full"\` preset, or \`{ dialogue?, executions?, thinking?, system? }\` on \`query_transcript\`), \`headingsOnly\`, \`includePayloads\`, \`includeHealth\`, \`includeSubtree\` | Independent toggles; no implicit \`executions -> thinking\` coupling. All JSON keys use \`camelCase\`. |
| **Budget** | \`maxFieldChars\` (\`>= 0 \\| null\`), \`maxTotalChars\` (\`>= 0 \\| null\`), \`output\` | \`0\` or \`null\` disables inline truncation. Omitting uses each tool's documented compact default. \`output\` writes full payload to disk, bypassing inline limits. |

### 8 Tools

| Tool | Grain / Use When | Do Not Use When |
| :--- | :--- | :--- |
| \`list_sessions\` | Browse or filter sessions (\`view: "sessions"\`, default \`limit: 10\`) or aggregated projects (\`view: "projects"\`). Supports \`sessionIds\`, \`rootId\`, \`parentId\`, \`lifecycleStatus\`, \`filePath\`, \`hasErrors\`, \`includeHealth\`. | Searching turn content (\`search_history\`) or reading dialogue (\`query_transcript\`). |
| \`search_history\` | Search turns across sessions (\`mode: "hybrid" \\| "semantic" \\| "keyword"\`, default \`"hybrid"\`, \`limit: 5\`). Supports \`expandTop\`, \`expandDetail\`, \`rootId\`, \`onlyRoot\`, \`onlyUserPrompts\` (keyword only). | Searching execution step rows (\`query_steps\`) or reading a known session (\`query_transcript\`). |
| \`query_steps\` | Filter execution/transcript step rows (\`toolName\`, \`serverName\`, \`status\`, \`kind\`, \`filePath\`, \`exitCode\`, \`nonZeroExitOnly\`, \`minDurationMs\`, \`subagentSessionId\`) and optional \`groupBy\`. Default \`limit: 50\`, \`includePayloads: false\`. | Reading conversational turn narrative (\`query_transcript\`). |
| \`inspect_session\` | Single-session inspection: \`view: "overview"\` (default metadata + artifact list without bodies), \`"relationship"\` (subagent tree), \`"artifacts"\` (markdown reads with \`headingsOnly\`, \`startLine\`/\`endLine\`, \`matchText\`), or \`"delivery"\` (inbox verification). | Comparing multiple sessions (\`get_session_benchmarks\`) or reading turn transcripts (\`query_transcript\`). |
| \`query_transcript\` | Read turns and steps from a session or subtree (\`includeSubtree: true\`). Supports \`order: "chronological" \\| "reverse_chronological"\`, \`turnIndex\`, \`startTurn\`/\`endTurn\`, \`lastTurns\`, \`startStep\`/\`endStep\`, \`matchText\`, \`omitEmptyTurns\`, \`includeUndone\`. | Searching across all sessions (\`search_history\`). |
| \`get_tool_usage_stats\` | Per-tool call counts, failure rates, duration stats, and \`## Thrashing Loops\` markdown table. Default \`format: "markdown"\`, \`limit: 30\`. Supports \`topN\`, \`minCalls\`, \`thrashThreshold\`, \`onlyThrashing\`, \`sortBy\`. | Inspecting individual step rows (\`query_steps\`). |
| \`get_session_benchmarks\` | Compare duration, tool calls, token provenance, cache efficiency, and errors across sessions or \`groups\`. Supports \`includeSubtree\`, \`includeToolBreakdown\`, \`topTools\`, \`chartOutput\`, \`includeChartPayloads\`. | Reading conversation text (\`query_transcript\`). |
| \`sync_history\` | Always registered (even when \`autoSyncEnabled=true\`). Incremental sync by default (\`force: false\`). Sole tool with \`outputSchema\` / \`structuredContent\`. | Routine reads when \`autoSyncEnabled=true\`. |

Opt-in fallback: start server with \`--guide-tool\` (or \`CHRONICLE_ENABLE_GUIDE_TOOL=true\`) to expose \`chronicle_guide({ topic? })\` on tool-only hosts.

### 4 MCP Resources

| URI | MIME | Purpose |
| :--- | :--- | :--- |
| \`chronicle://guide/{topic}\` | \`text/markdown\` | Workflow guides (\`general\`, \`search\`, \`artifacts\`, \`subagents\`, \`benchmarks\`, \`debug_errors\`, \`all\`). |
| \`chronicle://status\` | \`application/json\` | Index health, non-sensitive config, and \`authorizedExportRoots\` (omits \`dbPath\`). |
| \`chronicle://sessions/{sessionId}/artifacts/{filename}\` | \`text/markdown\` | Exact top-level \`.md\` artifact read (\`<= 512 KB\`). Rejects traversal, symlinks, and non-\`.md\` files. |
| \`chronicle://sessions/{sessionId}/inbox\` | \`application/json\` | Undelivered inbox messages (\`supported: false\` when adapter lacks inbox support). |

### Multi-Tool Workflows

1. **Locate and read past work**: \`search_history(query="...")\` -> note \`[prefix:T<n>]\` -> \`query_transcript(sessionId="<prefix>", turnIndex=<n>, detailLevel="compact")\`.
2. **Orient in a session**: \`inspect_session(sessionId="<id>")\` (overview lists artifact names, byte sizes, and line counts without dumping bodies) -> drill into \`view="relationship"\`, \`view="artifacts"\`, or \`query_transcript\`.
3. **Debug failures**: \`get_tool_usage_stats(onlyThrashing=true)\` -> \`query_steps(status="ERROR", toolName="...")\` -> \`query_transcript(sessionId="<id>", turnIndex=<n>, detailLevel={ executions: "error", dialogue: "user" })\`.
4. **Trace subagents**: \`inspect_session(sessionId="<root>", view="relationship", maxDepth=3)\` -> \`query_transcript(sessionId="<root>", includeSubtree=true, detailLevel="compact")\`.
5. **Export large payloads**: pass \`output="<workspace>/.scratch/out.md"\` (or \`.json\`) on any of the 7 read tools.

### Defaults & Recovery Rules

- **Format**: \`"markdown"\` (default) or \`"json"\` on all 7 read tools. JSON keys are always \`camelCase\`.
- **Session IDs**: Accept full IDs or unique prefixes (\`>= 6\` chars matching \`[a-zA-Z0-9_-]{1,128}\`).
- **Errors**: Returned as structured JSON \`{ error: { code, message, recovery?, details? } }\`:
  - \`AMBIGUOUS_SESSION_ID\`: Supply a longer prefix or full ID from the listed candidates.
  - \`SESSION_NOT_FOUND\`: Verify ID via \`list_sessions\` or run \`sync_history\`.
  - \`INVALID_ARGUMENT\` / \`INVALID_TIME_RANGE\`: Fix unknown keys, invalid bounds, or non-ISO dates (remove legacy aliases).
  - \`PATH_BLOCKED\` / \`INVALID_OUTPUT_PATH\`: Write inside an authorized root reported by \`chronicle://status\` or \`sync_history.authorizedExportRoots\`, with an extension matching \`format\`.
  - \`EMBEDDING_UNAVAILABLE\`: Use \`mode: "keyword"\` (or allow \`hybrid\` fallback, which emits \`Warning [EMBEDDING_FALLBACK_TO_KEYWORD]\`).
- **Never** read raw \`transcript.jsonl\` or \`state.vscdb\` files directly.`;
}

export function renderSearchGuide(): string {
  return `## Topic: Search, Steps & Transcript Slicing

### Search Workflow
1. **Cross-session turn search (\`search_history\`)**:
   \`\`\`json
   {
     "query": "sqlite schema validation",
     "mode": "hybrid",
     "scope": "workspace",
     "limit": 5,
     "expandTop": 1
   }
   \`\`\`
   - Modes: \`"hybrid"\` (default; keyword + semantic), \`"keyword"\` (exact identifiers/error codes; supports \`onlyUserPrompts: true\`), \`"semantic"\` (conceptual similarity).
   - If embeddings fail in \`hybrid\` mode, the server falls back to keyword search and emits \`Warning [EMBEDDING_FALLBACK_TO_KEYWORD]\`.
   - Use \`maxFieldChars: 0\` (or \`null\`) to fetch untruncated \`userPrompt\` and \`assistantResponse\` text for winning rows.
   - Use \`detailLevel: "full"\` or explicit \`fields\` array (e.g. \`["sessionId", "turnIndex", "score", "snippet"]\`) in JSON mode.
2. **Cross-session step search (\`query_steps\`)**:
   \`\`\`json
   {
     "status": "ERROR",
     "serverName": "patchitright",
     "filePath": "src/index.ts",
     "groupBy": "tool",
     "includePayloads": false
   }
   \`\`\`
   - Payloads are omitted by default (\`includePayloads: false\`). Set \`includePayloads: true\` only when inspecting \`input\`/\`output\`/\`error\` bodies.
   - \`groupBy\`: \`"none"\` (default), \`"file"\`, \`"tool"\`, \`"session"\`, or \`"status"\`.
   - Filter by \`exitCode\`, \`nonZeroExitOnly\`, \`minDurationMs\`, \`subagentSessionId\`, \`kind\`, \`category\`, \`includeUndone\`, and \`timeRange: { start, end }\`.
3. **Read and slice a session (\`query_transcript\`)**:
   \`\`\`json
   {
     "sessionId": "105081dd",
     "startTurn": 5,
     "endTurn": 10,
     "startStep": 0,
     "endStep": 20,
     "detailLevel": {
       "dialogue": "both",
       "executions": "error",
       "thinking": false,
       "system": false
     },
     "matchText": "SQLITE_BUSY",
     "omitEmptyTurns": true,
     "order": "chronological"
   }
   \`\`\`
   - Turn slicing: \`turnIndex\` (supports negative indices like \`-1\`), \`startTurn\`/\`endTurn\` (non-zero ints), or \`lastTurns\`.
   - Step slicing: \`stepIndex\` or \`startStep\`/\`endStep\` (0-indexed).
   - \`detailLevel\`: \`"compact"\` (default), \`"full"\`, or granular \`{ dialogue?: "off"|"user"|"assistant"|"both", executions?: "off"|"summary"|"args"|"result"|"error"|"both", thinking?: boolean, system?: boolean }\`. At least one component must stay enabled.
   - \`order\`: \`"chronological"\` (default) or \`"reverse_chronological"\`.
   - \`matchText\`: case-insensitive literal substring filter inside selected turns (no RegExp).
4. **Export full transcript to disk**:
   \`\`\`json
   {
     "sessionId": "105081dd",
     "detailLevel": "full",
     "output": "<workspace>/.scratch/full_transcript.md",
     "includeSubtree": true
   }
   \`\`\`

### Recovery & Budget Hints
- Inline budgets (\`maxFieldChars\`, \`maxTotalChars\`) accept \`0\` or \`null\` for unlimited output. When truncated, responses include omitted counts and a continuation hint.
- Unknown \`sessionId\` returns \`SESSION_NOT_FOUND\`; colliding prefixes return \`AMBIGUOUS_SESSION_ID\` with up to 5 candidates.
- \`onlyUserPrompts: true\` requires \`mode: "keyword"\`. \`onlyRoot\` and \`onlySubagents\` are mutually exclusive.`;
}

export function renderArtifactsGuide(): string {
  return `## Topic: Artifact Discovery & Direct Disk Export

### Artifact Retrieval Workflow (\`inspect_session\`)
1. **Metadata overview (default, no bodies)**:
   \`\`\`json
   {
     "sessionId": "105081dd"
   }
   \`\`\`
   - Lists discovered markdown artifacts (merged from index and live disk) with status, byte size, and line count.
2. **Read headings or sliced lines (safe for \`>512 KB\` files)**:
   \`\`\`json
   {
     "sessionId": "105081dd",
     "view": "artifacts",
     "artifactName": "PRD",
     "headingsOnly": true,
     "includeSubtree": true
   }
   \`\`\`
   \`\`\`json
   {
     "sessionId": "105081dd",
     "view": "artifacts",
     "artifactName": "implementation_plan.md",
     "startLine": 1,
     "endLine": 120,
     "matchText": "Acceptance Criteria"
   }
   \`\`\`
   - Files larger than \`512 KB\` refuse unbounded inline reads and \`chronicle://sessions/{sessionId}/artifacts/{filename}\` reads. Pass \`startLine\`/\`endLine\`, \`headingsOnly: true\`, \`matchText\`, \`maxTotalChars\`, or \`output\`.
3. **Single-file MCP resource**:
   - \`chronicle://sessions/{sessionId}/artifacts/{filename}\` reads exact top-level \`.md\` files up to \`512 KB\`.

### Direct Disk Export & Path Security
\`\`\`json
{
  "sessionId": "105081dd",
  "detailLevel": "full",
  "output": "<workspace>/.scratch/full_transcript.md"
}
\`\`\`
- **All 7 read tools support \`output\`**: \`list_sessions\`, \`search_history\`, \`query_steps\`, \`inspect_session\`, \`query_transcript\`, \`get_tool_usage_stats\`, and \`get_session_benchmarks\`.
- **Extension alignment**: \`format: "markdown"\` requires \`.md\` or \`.txt\`; \`format: "json"\` requires \`.json\`; HTML charts require \`.html\` or \`.htm\`. Trailing path separator or existing directory writes a default filename inside that directory.
- **Containment**: Enforces symlink-safe containment (\`fs.realpathSync\`) within authorized roots (workspace \`cwd\`, OS temp dir, \`CHRONICLE_EXPORT_DIR\`, and adapter brain dirs), excluding Chronicle's DB directory. Inspect authorized roots via \`chronicle://status\` or \`sync_history.authorizedExportRoots\`.
- **Artifact guards**: Enforces \`SAFE_SESSION_ID_RE\`, rejects symlinks on session dir/intermediate segments/target files, and allows top-level \`.md\` files only.`;
}

export function renderSubagentsGuide(): string {
  return `## Topic: Subagent Swarms & Delivery Inspection

### Swarm Tracing Workflow
1. **Inspect relationship tree (\`inspect_session\`, \`view: "relationship"\`)**:
   \`\`\`json
   {
     "sessionId": "105081dd",
     "view": "relationship",
     "maxDepth": 3,
     "includeAncestors": true,
     "includeMandate": false,
     "format": "markdown"
   }
   \`\`\`
   - Set \`format: "json"\` with \`detailLevel: "compact"\` (IDs only) or \`detailLevel: "full"\` (full node metadata, lifecycle, and optional inbox).
2. **Check inbox delivery (\`inspect_session\`, \`view: "delivery"\`)**:
   \`\`\`json
   {
     "sessionId": "105081dd",
     "view": "delivery",
     "messageId": "msg-123",
     "senderId": "root-id"
   }
   \`\`\`
   - Adapters without inbox support emit \`Warning [DELIVERY_UNVERIFIED]\` and \`supported: false\` (never fabricated \`isDelivered: true\`).
   - Resource equivalent: \`chronicle://sessions/{sessionId}/inbox\`.
3. **Read merged multi-agent timeline (\`query_transcript\`)**:
   \`\`\`json
   {
     "sessionId": "105081dd",
     "includeSubtree": true,
     "detailLevel": "compact"
   }
   \`\`\`
4. **Filter sessions by hierarchy (\`list_sessions\`)**:
   - Filter by \`rootId\`, \`parentId\` (ID or \`"root"\`), or \`onlySubagents: true\`.

### Lifecycle States
- \`completed\`, \`interrupted_mid_turn\`, \`in_flight\`, \`orphaned\` (filterable via \`list_sessions.lifecycleStatus\`).`;
}

export function renderBenchmarksGuide(): string {
  return `## Topic: Performance & Token Benchmarking

### Multi-Session & Grouped Comparison (\`get_session_benchmarks\`)
\`\`\`json
{
  "sessionIds": ["faf17406", "a65e04da", "f4c86ed6"],
  "groups": [
    { "name": "Variant A", "sessionIds": ["faf17406"] },
    { "name": "Variant B", "sessionIds": ["a65e04da"] }
  ],
  "includeSubtree": true,
  "includeToolBreakdown": true,
  "topTools": 5,
  "format": "markdown",
  "chartOutput": "<workspace>/.scratch/benchmark_chart.html",
  "includeChartPayloads": false
}
\`\`\`
- \`chartOutput\` validates target extension (\`.html\`, \`.htm\`, extensionless base path, or directory ending with separator) and export root containment before writing. Write failures return \`isError: true\`.
- \`includeChartPayloads\` defaults to \`false\` (metadata/previews only) to keep HTML charts small.
- \`missingSessionIds\` reports unresolved IDs explicitly with \`Warning [MISSING_SESSIONS_SKIPPED]\`.
- Mixed exact and estimated token provenance emits \`Warning [MIXED_TOKEN_SOURCES]\`.
- Use \`fields\` array (e.g. \`["sessionId", "durationMs", "totalTokens", "costSavingsPercent", "errorCount"]\`) for JSON projection.

### Metrics Dictionary
- **totalTurns / totalSteps / toolCount / errorCount**: Conversation and execution counts.
- **durationMs**: Wall-clock execution duration in milliseconds.
- **totalTokens / inputTokens / outputTokens**: Token usage (exact server values when recorded, BPE estimate fallback).
- **cacheHitTokens / cacheMissTokens / costSavingsPercent**: Prompt prefix caching metrics.
- **cacheWriteTokens / thinkingTokens / undoneStepCount / checkpointStepIndices**: Extended step telemetry when available.
- **tokenSource**: Provenance indicator distinguishing exact vs estimated metrics.`;
}

export function renderDebugErrorsGuide(): string {
  return `## Topic: Error Diagnosis & Thrashing Detection

### Tool Error Diagnosis Workflow
1. **Audit tool health & thrashing loops (\`get_tool_usage_stats\`)**:
   \`\`\`json
   {
     "format": "markdown",
     "limit": 30,
     "topN": 10,
     "thrashThreshold": 3,
     "onlyThrashing": false,
     "sortBy": "errors"
   }
   \`\`\`
   - Defaults to \`format: "markdown"\` and renders both the aggregate table and \`## Thrashing Loops\` (showing session ID, turn index, consecutive failures, and latest untruncated sample error subject to \`maxFieldChars\`).
   - Supports \`sessionIds\`, \`includeSubtree\`, \`adapter\`, \`serverName\`, \`toolName\`, \`minCalls\`, \`timeRange\`, and \`output\`.
2. **Filter sessions with errors (\`list_sessions\`)**:
   \`\`\`json
   {
     "scope": "workspace",
     "hasErrors": true,
     "lifecycleStatus": "interrupted_mid_turn",
     "limit": 10
   }
   \`\`\`
3. **Query failed step rows (\`query_steps\`)**:
   \`\`\`json
   {
     "status": "ERROR",
     "nonZeroExitOnly": true,
     "includePayloads": true,
     "maxFieldChars": 500
   }
   \`\`\`
   - Use \`serverName: "native"\` to match native tool steps (including \`NULL\` server names).
4. **Inspect full failure context (\`query_transcript\`)**:
   \`\`\`json
   {
     "sessionId": "105081dd",
     "status": "ERROR",
     "detailLevel": {
       "dialogue": "user",
       "executions": "error",
       "thinking": false,
       "system": false
     }
   }
   \`\`\`

### Error & Recovery Reference
- **Composite key**: Thrashing loops group by \`\${serverName}::\${toolName}\` with configurable \`thrashThreshold\` (default \`3\`).
- **Sync recovery**: Run \`sync_history({ force: false })\` for incremental catch-up or \`sync_history({ force: true })\` to bypass stat caching. Inspect \`sync_history.warnings\` (\`SYNC_SKIPPED_COOLDOWN\`, \`SYNC_CANCELLED\`, \`SYNC_PARTIAL_FAILURE\`).
- **Observability**: Unhandled tool and resource exceptions log structured JSON records with redacted paths to \`process.stderr\`.`;
}

export function handleChronicleGuide(args?: ChronicleGuideArgs): { content: Array<{ type: "text"; text: string }> } {
  const { validTopics, invalidTopics } = normalizeTopics(args);

  const topicRenderers: Record<ChronicleGuideTopic, () => string> = {
    general: renderGeneralGuide,
    search: renderSearchGuide,
    artifacts: renderArtifactsGuide,
    subagents: renderSubagentsGuide,
    benchmarks: renderBenchmarksGuide,
    debug_errors: renderDebugErrorsGuide,
  };

  const renderedSections = validTopics.map((topic) => topicRenderers[topic]());
  let fullContent = renderedSections.join("\n\n---\n\n");

  if (invalidTopics.length > 0) {
    const invalidList = invalidTopics.join(", ");
    const isSingleGeneralDefault =
      validTopics.length === 1 && validTopics[0] === "general" && !JSON.stringify(args || "").includes("general");

    if (isSingleGeneralDefault) {
      fullContent = `> [!NOTE]\n> Unrecognized topic(s): "${invalidList}". Defaulting to "general" overview. Available topics: general, search, artifacts, subagents, benchmarks, debug_errors, all.\n\n${fullContent}`;
    } else {
      const validList = validTopics.join(", ");
      fullContent = `> [!NOTE]\n> Unrecognized topic(s): "${invalidList}". Showing requested valid topic(s): "${validList}". Available topics: general, search, artifacts, subagents, benchmarks, debug_errors, all.\n\n${fullContent}`;
    }
  }

  fullContent = `${fullContent}\n\n${DISCOVERABILITY_FOOTER}`;

  const guideResponse = {
    version: readPackageVersion(),
    content: fullContent,
  };

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(guideResponse, null, 2),
      },
    ],
  };
}
