---
bump: major
---
Remove `js-tiktoken` and add shared linear-time parsing utilities, isolate Antigravity and Cursor adapters behind the unified `src/adapters/index.ts` capability seam, add read-only Protobuf server-side Antigravity token telemetry (`conversations/<id>.db`), fix Antigravity rewind/subagent/streaming and Cursor multi-bubble/batching/stat-cache bugs, delete `SessionParser.ts`, harden lazy `@huggingface/transformers` embeddings (`batchSize = 4`, `Float32Array[]`, retryable init), remove duplicate vector helpers and `MockEmbeddingClient` from `src/embeddings.ts`, decouple `ProgressReporter` via `onProgress`/`AbortSignal` with `.unref()` timers, and extract the incremental `src/sync.ts` orchestrator with `text_hash` vector reuse.
