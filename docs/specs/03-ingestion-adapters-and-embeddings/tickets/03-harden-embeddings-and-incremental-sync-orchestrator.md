# 03 — Harden lazy embeddings, incremental vector reuse, and sync orchestrator

## Epic
PRD: Ingestion Pipeline, Vendor Adapter Isolation, and Embedding Hardening

## Status
planned

## Blocked by
- `02` — Isolate vendor adapters and fix Antigravity and Cursor parser bugs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Eliminate cold-start ONNX import overhead and the 1 GB RSS spike, stop re-embedding unchanged historical turns, eliminate poisoned singleton promises and zero-vector cache lock-in, and extract a clean, cancellable sync orchestrator.

- [ ] 1. **Harden lazy embeddings client (`batchSize = 4`, retryable init, zero-copy `Float32Array[]`)**:
  - **Target Area / Seam:** Embeddings module (TBD post-`!REC`)
  - Move `@huggingface/transformers` import to a dynamic `await import(...)` inside `getExtractor()` and apply `env.cacheDir` inside initialization rather than at module import time (eliminating ~110 ms cold boot and +23 MB idle RSS).
  - Clear the cached `extractorPromise` inside `.catch(...)` on initialization failure so transient network/cache errors never permanently poison the server process.
  - Lower default CPU ONNX `batchSize` from `16` to `4` (empirically verified -637.5 MB RSS and +5% throughput on 512-token batches), make model name / cache dir / batch size injectable constructor options, and return `Float32Array[]` directly from `EmbeddingClient.embed()` (eliminating `Array.from` -> `Float32Array.from` churn).
  - Delete dead `getEmbedding()` and production-bundled `MockEmbeddingClient` (relocated to test doubles in Epic 01).

- [ ] 2. **Extract incremental sync orchestrator with hash-based embedding reuse and failure safety**:
  - **Target Area / Seam:** Sync orchestration module (TBD post-`!REC`)
  - Extract `syncHistory` and `syncSingleSession` out of the MCP entrypoint into a dedicated dependency-injected sync orchestrator accepting `(store, adapters, embeddingClient, options)`.
  - Compute a deterministic content hash (`text_hash`) per turn; query existing turn embedding metadata from Epic 02's storage seam before calling `embeddingClient.embed()`, reusing stored vectors verbatim for unchanged turns and running ONNX strictly on new or modified turns.
  - If embedding generation fails for a session, save the parsed session/turns WITHOUT persisting `logMtime`/`logSize` (or mark embeddings pending) so the next incremental sync retries embedding automatically instead of locking in all-zero vectors permanently.
  - Fix `activeSync` coalescing: if `force = true` arrives while a non-force sync is in flight, await the active pass and then run the forced pass instead of silently dropping it.
  - Add a configurable monotonic cooldown (`performance.now()`, default 5s) for `--auto-sync` calls, track `failedCount` separately from `unchangedCount` (surfacing failures to callers rather than reporting unqualified success), and thread `AbortSignal` across adapter discovery, embedding batches, and persistence loops.

- [ ] 3. **Decouple progress reporting and fix timer/state leaks**:
  - **Target Area / Seam:** Progress governance utility (TBD post-`!REC`)
  - Replace adapter duck-typing of `ProgressReporter` with a pure `onProgress?: (event: { current: number; total: number; detail?: string }) => void` callback.
  - Model reporter lifecycle as a discriminated union (`idle | running | stalled | finished`), switch interval throttling from `Date.now()` to monotonic `performance.now()`, call `.unref()` on the stall `setTimeout`, always invoke `reporter.stop()` in `finally` blocks, and emit progress ticks during per-session embedding so legitimate CPU inference does not trigger false `[STALLED]` alerts.

- [ ] 4. **Add unit tests for embedding recovery, incremental reuse, coalescing, and cancellation**:
  - **Target Area / Seam:** Sync & embeddings unit test suite (TBD post-`!REC`)
  - Verify a failing first `getExtractor()` call recovers cleanly on retry.
  - Verify re-syncing a 10-turn session with 1 new turn invokes `embeddingClient.embed()` with exactly 1 text (reusing 9 vectors).
  - Verify an embedding failure does not lock in `logMtime`/`logSize` and retries on the next incremental sync.
  - Verify concurrent `syncHistory(false)` + `syncHistory(true)` runs the forced pass, auto-sync respects monotonic cooldown, `failedCount` is surfaced, and `AbortSignal` aborts cleanly without dangling timers.

## Acceptance Criteria
- [ ] Importing server modules triggers zero `@huggingface/transformers` loads until first semantic search or embedding sync.
- [ ] Transient embedding initialization errors self-heal on subsequent calls, and failed turn embeddings do not permanently lock out incremental retries.
- [ ] Incremental session sync embeds only newly added or modified turns via `text_hash` reuse, using `batchSize = 4` by default.
- [ ] `syncHistory` honors concurrent `force = true` requests, enforces monotonic auto-sync cooldown, reports `failedCount`, respects `AbortSignal`, and leaves zero unref'd timers active on error.
- [ ] Execute automated verification command: `pnpm run check` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check
```
