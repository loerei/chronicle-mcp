# PRD: Ingestion Pipeline, Vendor Adapter Isolation, and Embedding Hardening

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `7556ad5f9e08075c080042d521b6931fa467fa2e`
- **Upstream Prerequisite:** `02-storage-engine-and-schema-v2`

## Problem Statement

Audits and T2 profiling of log parsing, vendor adapters, embedding generation, and incremental synchronization exposed major performance, memory, correctness, and extensibility defects:
1. **Duplicate eager tokenization and ONNX memory bloat:** Two independent `cl100k_base` BPE tokenizer instances are allocated (one eagerly at server boot costing 173–250 ms and +114 MB RSS; a second lazily inside the parser). `js-tiktoken` accounts for 59%–89% of Antigravity JSONL parse time, and unguarded tokenization crashes on `<|endoftext|>` special tokens. Meanwhile, `@huggingface/transformers` is eagerly imported at boot (+110 ms, +23 MB RSS), `batchSize = 16` balloons ONNX Runtime RSS to **1,017.9 MB** (+781 MB arena vs 380.4 MB and 5% faster at `batchSize = 4`), and embedding outputs undergo two unnecessary array copies (`Float32Array` -> `number[]` -> `Float32Array`).
2. **Broken incremental sync and permanent search poisoning:** Modifying a single turn in an active session triggers CPU ONNX re-embedding of every historical turn from scratch. If one transient embedding error occurs, the singleton pipeline promise permanently caches the rejection for the process lifetime, while sync saves all-zero vectors alongside `logMtime`/`logSize` so future incremental syncs skip those sessions forever. Furthermore, `syncHistory` coalescing silently downgrades `force = true` requests when an incremental sync is in flight, `--auto-sync` lacks a monotonic cooldown, persistence failures are reported as success, and `ProgressReporter` couples to adapters without `.unref()`ing its stall timer.
3. **Critical parser and vendor-isolation bugs:**
   - Antigravity parsing sorts JSONL events by `step_index` *before* rollback detection, allowing rewound steps to survive as active on newer turns while leaving undone assistant text and errors in turn metrics. Subagent extraction matches any `"conversationId"` in arbitrary tool output rather than subagent-spawning calls only. Artifact directory `mtime` changes are ignored by the stat cache, huge JSONL files are read unbounded with `readFileSync`, and project-path inference hardcodes Windows `d:\Projects\`.
   - Cursor parsing drops all AI bubbles after the first per user turn, crashes SQLite persistence on object `toolResult` or invalid (`NaN`) timestamps, never populates `filesTouched`, executes N+1 `cursorDiskKV` queries per bubble without stat-caching `state.vscdb` or setting `busy_timeout`, and hand-rolls `file://` URI decoding (crashing on malformed `%` and corrupting UNC paths).
   - Both vendor codecs sit inside a single 1,024-line parser monolith while Antigravity-specific inbox, delivery, and brain-path logic leaks across 6 files, failing the Deletion Test.

## Solution

Isolate vendor adapters behind a cohesive capability interface, replace duplicate eager dependencies with lazy single-instance seams, fix all parser/sync/embedding bugs, and populate per-step token counts once at ingest:
1. **Shared Lazy Tokenizer & Cross-Platform Parsing Utilities:** Consolidate tokenization behind one lazy, special-token-safe (`<|endoftext|>`, lone surrogates) utility (evaluating `gpt-tokenizer/encoding/cl100k_base` or hardened single lazy tokenizer), replace hand-rolled `file://` and ANSI stripping with Node built-ins (`fileURLToPath`, `stripVTControlCharacters`), replace quadratic ReDoS tag-stripping regexes with a linear $O(n)$ scanner, and remove hardcoded personal/Windows path heuristics.
2. **Self-Contained Vendor Adapter Modules & Parser Fixes:** Decompose the parser monolith into isolated Antigravity and Cursor adapter folders behind an extended `HistoryAdapter` capability contract (optional inbox, delivery check, artifact path resolution, session link formatting). Fix Antigravity rewind ordering, strict subagent extraction, artifact freshness, and bounded/streaming JSONL reads; fix Cursor multi-bubble AI loops, payload/timestamp normalization, batched `cursorDiskKV` reads, and `state.vscdb` stat-caching; compute per-step token counts once at parse time for Schema V2; model step and session lifecycle states as discriminated unions.
3. **Hardened Embeddings & Incremental Sync Orchestrator:** Extract sync orchestration out of the MCP entrypoint into a dedicated module; lazy-import `@huggingface/transformers`, clear rejected singleton promises on failure, set `batchSize = 4` (-637.5 MB RSS, +5% faster), and return `Float32Array[]` directly; reuse stored turn embeddings via content hash (`text_hash`) so only new/changed turns run ONNX; withhold `logMtime`/`logSize` persistence on vectorization failure so sync retries cleanly; fix `force = true` coalescing, add monotonic `performance.now()` auto-sync cooldown, surface `failedCount`, thread `AbortSignal`, and decouple progress reporting via pure `onProgress` callbacks with `.unref()`ed timers.

## User Stories

1. As a developer running active multi-turn sessions with auto-sync enabled, I want incremental syncs to reuse existing turn embeddings and keep process memory under ~400 MB instead of spiking past 1 GB.
2. As a Cursor or Antigravity user, I want multi-step agent turns, rewound branches, artifacts, and cross-platform workspace paths (Windows, macOS, Linux) indexed accurately without crashes or dropped steps.
3. As a maintainer, I want adding or deleting a host IDE adapter to require touching only that adapter's folder and the bootstrap registry.

## Implementation Decisions

- **Tokenizer Consolidation:** One lazy tokenizer seam shared by ingestion and benchmark fallback; handles special tokens (`<|endoftext|>`, `<|im_start|>`, etc.) and lone UTF-16 surrogates without throwing. Evaluate swapping `js-tiktoken` to `gpt-tokenizer/encoding/cl100k_base` at `!REC` time to cut package size and RSS further.
- **Adapter Capability Seam:** Extend the host adapter contract with optional vendor capabilities (inbox lookup, message delivery status, artifact resolution, session URI formatting) so storage, transcript querying, and MCP handlers never import concrete vendor adapters or hardcode `.gemini/antigravity/brain` paths.
- **Incremental Embedding Reuse:** Before invoking ONNX inference during sync, query existing turn embedding metadata (`text_hash`, `model`, `vector`) from the Epic 02 storage seam, carry forward unchanged vectors verbatim, and embed only delta turns.
- **Bounded Memory & Cancellation:** Enforce `batchSize = 4` for CPU ONNX embedding, stream/guard oversized JSONL logs to avoid V8 string OOM, and thread `AbortSignal` across adapter discovery, embedding batches, and sync loops.
- **Illegal-State Elimination:** Express step categories (`user`, `agent`, `execution`, `system`), session lifecycles, and progress-reporter states as discriminated unions rather than flat optional-field bags or independent boolean flags.

## Upstream Assumptions

- Epic 02 (`02-storage-engine-and-schema-v2`) provides:
  - Schema V2 `transcript_steps` columns for persisted per-step token counts (`context_tokens`, `thinking_tokens`, `output_tokens`).
  - Schema V2 `turn_embeddings` storage with `model`, `dim`, `text_hash`, and `vector` plus a store read seam returning existing turn embedding metadata for a session.
  - Lock-safe `BEGIN IMMEDIATE` batched persistence on `SqliteHistoryStore` and storage decoupled from direct `AntigravityAdapter` imports.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Remove production export of test-only `MockEmbeddingClient` and dead standalone `getEmbedding()` helper from the embeddings module (unit tests already use `src/__tests__/doubles/` from Epic 01).
- **`INTENTIONALLY_CHANGED`**: Rewound Antigravity branches no longer leak into active turn responses or active token/error metrics; subagent linking triggers only on subagent-spawning tool calls rather than any `"conversationId"` substring in arbitrary tool output.
- **`INTENTIONALLY_CHANGED`**: Cursor multi-bubble AI responses are captured completely in a single turn instead of dropping bubbles after the first.
- **`INTENTIONALLY_CHANGED`**: Auto-sync enforces a configurable monotonic cooldown (`performance.now()`, default 5s) instead of rescanning disk on every sequential tool call, and sync returns explicit failure counts when sessions fail to persist.

## Testing Decisions

- Test each vendor parser directly through pure fixture inputs (rewound Antigravity JSONL, malformed timestamps, multi-bubble Cursor `cursorDiskKV` fixtures with object tool results and UNC/POSIX workspace URIs, ReDoS adversarial unclosed XML tags, `<|endoftext|>` special tokens).
- Test embedding retry recovery after a simulated first-load failure, hash-based incremental vector reuse (asserting `embed()` is called ONLY for modified/new turns), zero-vector retryability when `embed()` throws, `force = true` coalescing under concurrent sync, and `AbortSignal` cancellation.

## Out of Scope

- Storage schema, PRAGMAs, and SQLite query engine (handled in Epic 02).
- MCP server `McpServer` + Zod migration, boot config, disk output writer security, chart XSS, and `search.ts` decomposition (handled in Epic 04).

## Tickets

- `01` — Extract shared lazy tokenizer and cross-platform parsing utilities (`tickets/01-shared-lazy-tokenizer-and-parsing-utilities.md`)
- `02` — Isolate vendor adapters and fix Antigravity and Cursor parser bugs (`tickets/02-isolate-vendor-adapters-and-fix-parser-bugs.md`)
- `03` — Harden lazy embeddings, incremental vector reuse, and sync orchestrator (`tickets/03-harden-embeddings-and-incremental-sync-orchestrator.md`)
