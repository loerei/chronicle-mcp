# 01 — Remove `js-tiktoken`, add fallback token estimator and cross-platform parsing utilities

## Epic
PRD: Ingestion Pipeline, Vendor Adapter Isolation, and Embedding Hardening

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Remove `js-tiktoken` BPE tokenization overhead and consolidate fallback token estimation and hand-rolled string/path parsing into shared, ReDoS-safe, cross-platform utility seams.

- [ ] 1. **Remove `js-tiktoken` and create zero-dependency fallback token estimator utility**:
  - **Target Area / Seam:** Shared utilities layer (`token-estimator` seam, TBD post-`!REC`) and `package.json`
  - Remove `js-tiktoken` from `package.json` and eliminate both separate `cl100k_base` BPE tokenizer initializations (saving ~173–250 ms boot, +114 MB RSS, and 59%–89% JSONL parse CPU).
  - Provide a pure, zero-dependency UTF-8 byte-length fallback estimator (`estimateTokensFromText(text): number` returning `0` for empty input and `Math.ceil(Buffer.byteLength(text.toWellFormed(), "utf8") / 4)` otherwise) that never throws on `<|endoftext|>`, special tokens, or lone UTF-16 surrogates, used whenever exact server-side usage telemetry is unavailable (e.g., Cursor adapter or legacy/fallback steps).

- [ ] 2. **Create linear-time prompt sanitization and cross-platform path/URI parsing utilities**:
  - **Target Area / Seam:** Shared parsing utilities seam (TBD post-`!REC`)
  - Replace quadratic $O(n^2)$ tag-stripping regexes (`ADDITIONAL_METADATA`, `SYSTEM_PROMPT`, `user_instructions`) with a single-pass linear $O(n)$ scanner immune to unclosed-tag ReDoS.
  - Replace hand-rolled `file:///` URI stripping and ANSI color regexes with Node built-in `url.fileURLToPath` (inside safe fallback handling for malformed percent-encoding and Windows UNC paths) and `util.stripVTControlCharacters`.
  - Remove hardcoded personal/Windows project path heuristics (`d:\Projects\`) and support cross-platform workspace inference across Windows drive paths (including spaces), UNC paths, and POSIX roots (`/Users/...`, `/home/...`).

- [ ] 3. **Add unit tests for fallback token estimation, ReDoS linearity, and cross-platform URI/path handling**:
  - **Target Area / Seam:** Unit test suite (TBD post-`!REC`)
  - Verify `js-tiktoken` is absent from runtime imports and `package.json`.
  - Verify `estimateTokensFromText` handles empty strings, `<|endoftext|>`, multi-byte UTF-8, and lone UTF-16 surrogates deterministically without throwing.
  - Verify adversarial input with 8,000+ unclosed XML tags completes in linear time (<10 ms).
  - Verify Windows drive paths with spaces, UNC URIs, POSIX `file:///Users/...` URIs, and malformed `%` sequences resolve cleanly without throwing `URIError`.

## Acceptance Criteria
- [ ] `js-tiktoken` is removed from `package.json` and zero BPE vocab tables are loaded at boot or parse time.
- [ ] Fallback token estimation never throws on `<|endoftext|>`, special tokens, or lone surrogates.
- [ ] Prompt sanitization scales linearly on repeated unclosed tags and preserves `<USER_REQUEST>` extraction parity.
- [ ] File URI and workspace path normalization works identically across Windows, macOS, and Linux inputs with zero hardcoded `d:\Projects\` patterns.
- [ ] Execute automated verification command: `pnpm run check` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check
```
