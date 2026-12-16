# 03 — Harden confined output writer, artifact reads, and prompt-injection fences

## Epic
PRD: MCP Server Modernization, Monolith Decomposition, and Security Hardening

## Status
planned

## Blocked by
- `01` — Add centralized boot config and structured stderr observability

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Close every empirically verified filesystem, path-traversal, symlink-escape, bounded-read, and prompt-injection security defect across disk export and artifact retrieval paths.

- [ ] 1. **Build unified atomic, symlink-safe confined output writer and route all tools through it**:
  - **Target Area / Seam:** Shared output-writer utility and all `output`-capable tool handlers (TBD post-`!REC`)
  - Narrow authorized export roots to workspace `cwd`, `os.tmpdir()`, and explicitly configured export/brain directories (remove unrestricted `HOME`/`USERPROFILE` and `APPDATA` roots, and explicitly block Chronicle's own database directory).
  - Resolve the nearest existing ancestor via `fs.realpathSync` before validating containment (using OS-aware `path.relative`, rejecting `..`, absolute escapes, and symlink/junction traversal on Windows and POSIX).
  - Fix the broken non-existent directory detection bug (infer directory intent explicitly from trailing separator or absence of allowed extension outside `catch`, never creating extensionless files).
  - Write atomically via a sibling `.tmp` file in `path.dirname(targetPath)` (preventing `EXDEV`), unlinking `.tmp` on `ENOSPC`/error, and retrying `rename` with bounded backoff on transient Windows `EBUSY`/`EPERM`.
  - Remove the unconfined direct file writer inside transcript querying and route `query_transcript(output=...)` through this single writer, always logging structured errors to `stderr` and returning `isError: true` on failure.

- [ ] 2. **Harden `get_session_artifacts` against `sessionId` traversal, symlink escape, and unbounded reads**:
  - **Target Area / Seam:** Artifact discovery and reader seam (TBD post-`!REC`)
  - Validate raw `sessionId` against a strict identifier allowlist (`/^[a-zA-Z0-9_-]+$/`) before any fallback disk path construction, and use the storage-resolved canonical `session.id` + adapter artifact path seam instead of raw prefixes or hardcoded `.gemini/antigravity/brain` strings.
  - Resolve both `brainDir` and target artifact paths via `fs.realpathSync`, enforce case-safe `path.relative` containment strictly inside `brainDir` (and target session dir), reject symlinks via `lstatSync`, and enforce the `.md` allowlist after symlink resolution.
  - Fix the read-before-size-check bug: open a file descriptor and read at most `MAX_ARTIFACT_BYTES` (512 KB) via bounded `readSync` inside `try/finally { closeSync(fd); }`, safely trimming trailing partial UTF-8/surrogate sequences without loading multi-hundred-MB files into RAM.

- [ ] 3. **Add breakout-safe markdown fencing and scrub hardcoded personal paths from `chronicle_guide`**:
  - **Target Area / Seam:** Presentation/transcript formatting & guide module (TBD post-`!REC`)
  - Implement a dynamic backtick-fence helper (computing longest consecutive backtick run in untrusted payload and wrapping with `Math.max(3, maxRun + 1)` backticks) and apply it around all untrusted tool results, tool args, and artifact contents to prevent indirect prompt-injection fence breakout.
  - Replace hardcoded `C:/Users/sayus/...` path in `chronicle_guide` with a generic placeholder path (`<workspace>/.scratch/full_transcript.md`) and align guide text with actual structured stderr logging and narrowed export roots.

- [ ] 4. **Add comprehensive security regression tests**:
  - **Target Area / Seam:** Security unit test suite (TBD post-`!REC`)
  - Verify `query_transcript(output=...)` rejects out-of-root paths identically to all other tools and sets `isError: true` on write failure.
  - Verify symlink/directory-junction escapes are rejected by both the output writer and `get_session_artifacts` (testing both POSIX symlinks and Windows junctions).
  - Verify non-existent directory targets create the directory and write `<defaultFilename>` inside it.
  - Verify `get_session_artifacts` blocks `sessionId: "../outside"`, blocks `.md -> secret.env` symlinks, and caps bytes read on a `>1 MB` fixture without reading the whole file.
  - Verify payloads containing embedded triple/quadruple backticks never break out of generated markdown fences.

## Acceptance Criteria
- [ ] Zero unconfined `fs.writeFileSync` paths exist anywhere in query or tool handlers; all exports route through the single atomic, symlink-safe confined writer.
- [ ] `get_session_artifacts` blocks `sessionId` traversal, rejects symlinks, enforces containment inside `brainDir`, and reads at most `512 KB` from disk.
- [ ] Non-existent directory `output` paths create the directory and write the default filename instead of creating an extensionless file.
- [ ] Embedded backticks in tool outputs/artifacts are safely fenced, and zero personal user paths remain in `chronicle_guide`.
- [ ] Execute automated verification command: `pnpm run check` (concretized post-`!REC`).

## Verification Command
```bash
pnpm run check
```
