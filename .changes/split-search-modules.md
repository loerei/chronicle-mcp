---
bump: patch
---
Split `src/search.ts` into focused modules under `src/search/` (`hybrid.ts`, `transcript.ts`, `benchmarks.ts`, `chart.ts`) while keeping `src/search.ts` as a backwards-compatible barrel re-export.
