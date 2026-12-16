# Profiling, Bottleneck Attribution & Benchmark Discipline

Load whenever auditing performance optimization plans, suspected hot-path bottlenecks, or executing empirical verification in `<review_dir>/sandbox/Performance/`.

## 1. Measure-First & Single-Variable Ablation Invariant

NEVER recommend or approve invasive structural rewrites (replacing core layout/runtime containers, re-architecting threading/IPC topologies, or rewriting standard library behaviors) based solely on static intuition.

1. **Multi-Dimensional Cost Grounding**: Measure the metric matching the failure mode—never treat average wall-clock `ms` as the sole signal:
   - **Latency & Stalls**: `p50` / `p95` / `p99` / max duration, event-loop lag, main-thread block duration.
   - **Throughput & Contention**: Ops/sec, queue depth, lock wait time, IPC/RPC call frequency.
   - **Memory & GC**: Allocation rate (bytes/op), peak RSS/heap delta, retained objects, GC pause share.
   - **I/O & Amplification**: Disk `fsync` counts, query rows scanned vs. returned, bytes serialized per boundary crossing, cache miss ratio, or layout/invalidation cascade counts.
2. **Attribute Dominant Bottleneck (Amdahl's Law)**: Partition end-to-end cost across execution buckets (compute, layout/invalidation, serialization/IPC, I/O wait, lock/sync, memory/GC) on realistic target scale before prescribing a fix.
3. **Controlled Ablation Before Structural Rewrites**: When multiple mechanisms are suspected on a hot path, isolate variables one at a time (e.g., disable a suspected watcher/callback, measure serialization separately from compute, inspect an isolated query plan) while keeping surrounding structure constant. Reject high-blast-radius rewrites if a localized change eliminates the dominant bottleneck with lower regression surface.
4. **Net Gain Verification**: Verify that the optimization's own cost (worker/IPC structured-clone overhead, cache memory footprint, index write amplification, cold-start latency) does not outweigh savings at the system's real operating scale.

## 2. Runtime Profiler Selection (Prefer Real Traces Over Guesses)

Use the lowest-overhead profiler that captures real execution for the target runtime; fall back to controlled sandbox benchmarks only when live execution is impossible:

| Runtime / Subsystem | Primary Measurement Tooling | Headless / Plan-Time Fallback |
| :--- | :--- | :--- |
| **SQL / Embedded DB** | `EXPLAIN (ANALYZE, BUFFERS)` (Postgres/MySQL) or `EXPLAIN QUERY PLAN` + transaction timing (SQLite) | In-memory fixture DB at target row count verifying index usage and `fsync`/statement counts |
| **Node / JS Runtime** | `node --cpu-prof`, `--heap-prof`, `perf_hooks` (`monitorEventLoopDelay`, ELU) | Sandbox harness measuring `p50`/`p95`, `process.memoryUsage().heapUsed` delta, and async lag |
| **Browser / Desktop Renderer** | DevTools Performance trace, Long Task attribution, Heap Snapshot comparison | Isolated render/layout/diff harness counting DOM mutations, forced reads, or diff allocations |
| **Python / Native** | `cProfile`, `py-spy`, `tracemalloc`, `perf` / `cargo flamegraph` | Sandbox benchmark comparing algorithmic scaling ($N = 10^3 \dots 10^5$), peak memory, and syscalls |

## 3. Sandbox Benchmark Hygiene (`<review_dir>/sandbox/Performance/`)

When authoring empirical benchmarks (`bench_<name>.*`), enforce strict scientific controls with bounded execution:

- **Warmup Phase**: Execute unmeasured warmup iterations first so JIT compilation, regex caching, and allocator pools stabilize before recording samples.
- **Scale & Input Fidelity**: Test realistic sizes ($N = 10^4 \dots 10^5$, production payload shapes, pathological regex/edge inputs); state input dimensions explicitly alongside results.
- **Distribution & Resource Deltas**: Report at least **median (`p50`) + tail (`p95`/`max`)** AND the relevant resource counter (**heap/allocation delta**, **op/scan count**, or **payload bytes**) across identical inputs for baseline vs. candidate.
- **Prevent Dead-Code Elimination (DCE)**: Consume benchmark return values into an external sink/checksum printed outside the timed loop so compilers/JIT cannot elide dead work.
- **Proof Honesty**: Explicitly distinguish live full-stack profiler traces from synthetic `sandbox/Performance/` micro-benchmarks in `<review_dir>/reports/Performance.md` `Proof`.
