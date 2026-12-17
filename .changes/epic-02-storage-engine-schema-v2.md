---
bump: major
---
Overhaul the SQLite storage engine with Schema V2 vertical partitioning (`step_payloads` with zstd compression and `turn_embeddings`), versioned `PRAGMA user_version` migrations, safe WAL/PRAGMA bootstrap with corruption quarantine, lazy packed Float32/SQ8 vector search, batched `BEGIN IMMEDIATE` writes, metadata-only `getSession`, `AntigravityAdapter` decoupling, SQLite query/filter/CTE bug fixes, Node.js `>=22.15.0` runtime requirement, and removal of `InMemoryHistoryStore` and legacy storage shims.
