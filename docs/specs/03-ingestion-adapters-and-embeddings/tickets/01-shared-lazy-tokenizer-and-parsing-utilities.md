# 01 — Extract shared lazy tokenizer and cross-platform parsing utilities

## Epic
PRD: Ingestion Pipeline, Vendor Adapter Isolation, and Embedding Hardening

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Consolidate duplicate eager tokenization and hand-rolled string/path parsing into shared, lazy, ReDoS-safe, cross-platform utility seams.

- [ ] 1. **Create unified lazy, special-token-safe tokenizer utility**:
  - **Target Area / Seam:** Shared utilities layer (`tokenizer` seam, TBD post-`!REC`)
  - Replace the two separate `cl100k_base` BPE tokenizer initializations (one eager at module load costing ~173–250 ms and +114 MB RSS; a second inside the parser) with a single lazily-initialized tokenizer module (evaluating `gpt-tokenizer/encoding/cl100k_base` vs single lazy `js-tiktoken` during `!REC`).
  - Ensure all token counting normalizes malformed UTF-16 surrogates (`toWellFormed()`), permits special tokenizer strings (`<|endoftext|>`, `<|fim_prefix|>`, `<|im_start|>`) without throwing, and provides a safe bounded fallback if encoding fails.

- [ ] 2. **Create linear-time prompt sanitization and cross-platform path/URI parsing utilities**:
  - **Target Area / Seam:** Shared parsing utilities seam (TBD post-`!REC`)
  - Replace quadratic $O(n^2)$ tag-stripping regexes (`ADDITIONAL_METADATA`, `SYSTEM_PROMPT`, `user_instructions`) with a single-pass linear $O(n)$ scanner immune to unclosed-tag ReDoS.
  - Replace hand-rolled `file:///` URI stripping and ANSI color regexes with Node built-in `url.fileURLToPath` (inside safe fallback handling for malformed percent-encoding and Windows UNC paths) and `util.stripVTControlCharacters`.
  - Remove hardcoded personal/Windows project path heuristics (`d:\Projects\`) and support cross-platform workspace inference across Windows drive paths (including spaces), UNC paths, and POSIX roots (`/Users/...`, `/home/...`).

- [ ] 3. **Add unit tests for tokenizer safety, ReDoS linearity, and cross-platform URI/path handling**:
  - **Target Area / Seam:** Unit test suite (TBD post-`!REC`)
  - Verify zero tokenizer initialization occurs on module import.
  - Verify `<|endoftext|>` and lone UTF-16 surrogates tokenize without throwing.
  - Verify adversarial input with 8,000+ unclosed XML tags completes in linear time (<10 ms).
  - Verify Windows drive paths with spaces, UNC URIs, POSIX `file:///Users/...` URIs, and malformed `%` sequences resolve cleanly without throwing `URIError`.

## Acceptance Criteria
- [ ] Importing server/search/parser modules triggers zero BPE table loads and initializes at most one tokenizer instance per process on first use.
- [ ] Token counting never throws on `<|endoftext|>`, special tokens, or lone surrogates.
- [ ] Prompt sanitization scales linearly on repeated unclosed tags and preserves `<USER_REQUEST>` extraction parity.
- [ ] File URI and workspace path normalization works identically across Windows, macOS, and Linux inputs with zero hardcoded `d:\Projects\` patterns.
- [ ] Execute automated verification command: `pnpm run check` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check
```
