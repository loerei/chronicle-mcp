# 03 — Harden confined output writer, artifact reads, and prompt-injection fences

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
- `01` — Add centralized boot config and structured stderr observability

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Close practical filesystem, path-traversal, symlink-escape, oversized-read, and markdown-fence defects across disk export and artifact retrieval paths (sized for a local single-user offline MCP server).

- [ ] 1. **Build unified symlink-safe confined output writer and route all tools through it**:
  - **Files:** **[NEW]** [`src/output.ts`](file:///d:/Projects/chronicle-mcp/src/output.ts), **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts), **[MODIFY]** [`src/search/transcript.ts`](file:///d:/Projects/chronicle-mcp/src/search/transcript.ts)
  - Narrow authorized export roots to workspace `cwd`, `os.tmpdir()`, and explicitly configured export/brain directories (remove unrestricted `HOME`/`USERPROFILE` and `APPDATA` roots from `src/index.ts:788-789`, and explicitly block Chronicle's own database directory).
  - Resolve the nearest existing ancestor via `fs.realpathSync` before validating containment (using OS-aware `path.relative`, rejecting `..`, absolute escapes, and symlink escapes).
  - Fix non-existent directory detection (infer directory intent explicitly from trailing separator or absence of allowed extension outside `catch`, never creating extensionless files).
  - Remove the unconfined direct `fs.writeFileSync` inside `src/search/transcript.ts` (lines 523-525) and route `query_transcript(output=...)` through `src/output.ts`, logging structured errors to `stderr` and returning `isError: true` on failure.

- [ ] 2. **Harden `get_session_artifacts` against `sessionId` traversal, symlink escape, and oversized reads**:
  - **Files:** **[MODIFY]** [`src/index.ts`](file:///d:/Projects/chronicle-mcp/src/index.ts)
  - Validate raw `sessionId` against a strict identifier allowlist (`/^[a-zA-Z0-9_-]+$/`) before any fallback disk path construction, and use the storage-resolved canonical `session.id` + adapter artifact path seam.
  - Resolve both `brainDir` and target artifact paths via `fs.realpathSync`, enforce case-safe `path.relative` containment strictly inside `brainDir` (and target session dir), reject symlinks via `lstatSync`, and enforce the `.md` allowlist after symlink resolution.
  - Check `fs.statSync(filePath).size <= MAX_ARTIFACT_BYTES` (`512 KB`) before reading so oversized files are rejected or flagged cleanly without loading them into memory.

- [ ] 3. **Add breakout-safe markdown fencing and scrub hardcoded personal paths from `chronicle_guide`**:
  - **Files:** **[MODIFY]** [`src/presentation.ts`](file:///d:/Projects/chronicle-mcp/src/presentation.ts), **[MODIFY]** [`src/search/transcript.ts`](file:///d:/Projects/chronicle-mcp/src/search/transcript.ts), **[MODIFY]** [`src/guide.ts`](file:///d:/Projects/chronicle-mcp/src/guide.ts)
  - Implement a dynamic backtick-fence helper (`Math.max(3, maxRun + 1)` backticks) and apply it around untrusted tool results, tool args, and artifact contents so embedded backticks do not break Markdown formatting.
  - Replace hardcoded `C:/Users/sayus/.gemini/antigravity/brain/105081dd/full_transcript.md` in `src/guide.ts` (line 274) with `<workspace>/.scratch/full_transcript.md` and align guide text with structured stderr logging and narrowed export roots.

- [ ] 4. **Add focused security regression tests**:
  - **Files:** **[NEW]** [`src/__tests__/SecurityHardening.test.ts`](file:///d:/Projects/chronicle-mcp/src/__tests__/SecurityHardening.test.ts)
  - Verify `queryTranscript(output=...)` rejects out-of-root paths identically to all other tools and sets `isError: true` on write failure.
  - Verify non-existent directory targets create the directory and write `<defaultFilename>` inside it.
  - Verify `get_session_artifacts` blocks `sessionId: "../outside"`, blocks `.md -> secret.env` symlinks, and rejects a `>512 KB` fixture without reading its body.
  - Verify payloads containing embedded triple/quadruple backticks never break out of generated markdown fences.

## Acceptance Criteria
- [ ] Zero unconfined `fs.writeFileSync` paths exist in `src/search/transcript.ts` or tool handlers; all exports route through `src/output.ts`.
- [ ] `get_session_artifacts` blocks `sessionId` traversal, rejects symlinks, enforces containment inside `brainDir`, and rejects files larger than `512 KB` before reading.
- [ ] Non-existent directory `output` paths create the directory and write the default filename instead of creating an extensionless file.
- [ ] Embedded backticks in tool outputs/artifacts are safely fenced, and zero personal user paths remain in `src/guide.ts`.
- [ ] Execute automated verification command: `pnpm run check && pnpm run build`.

## Verification Command
```bash
pnpm run check && pnpm run build
```
