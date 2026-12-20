# 01 — Remove `js-tiktoken`, add fallback token estimator, `search.ts` estimator cutover, and cross-platform parsing utilities

## Epic
PRD: Ingestion Pipeline, Vendor Adapter Isolation, and Embedding Hardening

## Status
planned

## Blocked by
- None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Remove `js-tiktoken` BPE tokenization overhead completely (eliminating both runtime `cl100k_base` initializations in `SessionParser.ts` and `search.ts`) and consolidate fallback token estimation, linear-time prompt sanitization, ANSI stripping, and cross-platform URI/path parsing into shared utilities.

- [ ] 1. **Remove `js-tiktoken` dependency and add shared `src/adapters/utils.ts` utility module**:
  - **Files:**
    - **[MODIFY]** [package.json](file:///d:/Projects/chronicle-mcp/package.json)
    - **[MODIFY]** [pnpm-lock.yaml](file:///d:/Projects/chronicle-mcp/pnpm-lock.yaml)
    - **[NEW]** [utils.ts](file:///d:/Projects/chronicle-mcp/src/adapters/utils.ts)
    - **[MODIFY]** [SessionParser.ts](file:///d:/Projects/chronicle-mcp/src/adapters/SessionParser.ts)
    - **[MODIFY]** [search.ts](file:///d:/Projects/chronicle-mcp/src/search.ts)
  - Remove `"js-tiktoken"` from `package.json` `dependencies` and run `pnpm install --lockfile-only` (or update lockfile cleanly via `pnpm remove js-tiktoken`) so zero BPE vocab tables exist in dependencies or bundles.
  - Create `src/adapters/utils.ts` exporting:
    ```ts
    export function estimateTokensFromText(text: string | null | undefined): number {
      if (!text) return 0;
      const raw = String(text);
      const withWellFormed = raw as string & { toWellFormed?: () => string };
      const safe = typeof withWellFormed.toWellFormed === "function" ? withWellFormed.toWellFormed() : raw;
      return Math.ceil(Buffer.byteLength(safe, "utf8") / 4);
    }

    export function stripAnsi(input: string): string; // backed by node:util stripVTControlCharacters
    export function cleanUserRequest(text: string): string; // O(n) single-pass tag stripper
    export function normalizePayload(val: unknown): string | undefined;
    export function normalizeFileUriOrPath(raw: string): string | null; // backed by url.fileURLToPath + UNC/malformed-% fallback
    export function inferProjectPath(normalized: string): string | null; // cross-platform Windows drive/UNC + POSIX /Users, /home, /workspace
    export function extractFilePathsFromCall(call: unknown): string[];
    export function extractDirectoryPathsFromCall(call: unknown): string[];
    export type ParserToolKind = "mcp" | "command" | "native" | "subagent";
    export function inferToolKind(toolName: string, serverName?: string): ParserToolKind;
    export function parseToolCallMeta(call: unknown): {
      toolName: string;
      serverName?: string;
      kind: ParserToolKind;
      filePath?: string;
      toolArgs?: string;
    };
    ```
  - Replace the quadratic regex passes in `cleanUserRequest` (`<ADDITIONAL_METADATA>`, `<SYSTEM_PROMPT>`, `<user_instructions>`, `<USER_REQUEST>`) with a linear $O(n)$ scanner that ignores or truncates safely on unclosed opening tags without regex backtracking.
  - Replace hand-rolled `file:///` prefix slicing in `SessionParser.ts` with `normalizeFileUriOrPath` using `node:url`'s `fileURLToPath` inside a guarded `try/catch` that safely handles UNC paths (`file://server/share/...`), malformed `%` escapes (never throwing `URIError`), Windows drive paths with spaces, and POSIX paths, normalizing separators to `/`.
  - Remove hardcoded personal `d:\Projects\` regexes (`d:\\Projects\\[a-z0-9_-]+`, `parts[1] === "projects"`) and normalize `inferProjectPath` across Windows drive roots (`C:/path/to/repo`), UNC shares (`//server/share/repo`), and POSIX roots (`/Users/<user>/<group>/<project>`, `/home/<user>/<group>/<project>`, `/workspace/<project>`).
  - Update `SessionParser.ts` to delegate `countTokens` (retained as thin alias for `estimateTokensFromText` until Ticket `02` splits `SessionParser.ts`), `cleanUserRequest`, `normalizePayload`, `extractFilePathsFromCall`, `extractDirectoryPathsFromCall`, and `parseProjectFromPath` to `./utils.js`.
  - Update `src/search.ts` to remove `import { getEncoding } from "js-tiktoken"` and module-level `encoder = getEncoding("cl100k_base")`, replacing `encoder.encode(...).length` in `analyzeSteps` and chunk fallback with `estimateTokensFromText(...)` and replacing the custom ANSI regex (`/\\x1b\\[[0-9;]*m/g` + `biome-ignore`) with `stripAnsi(data)` (`node:util` `stripVTControlCharacters`).

- [ ] 2. **Add unit tests for token estimation, linear ReDoS safety, ANSI stripping, and cross-platform URIs/paths**:
  - **Files:**
    - **[NEW]** [AdapterUtils.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/AdapterUtils.test.ts)
    - **[MODIFY]** [SessionParser.test.ts](file:///d:/Projects/chronicle-mcp/src/__tests__/SessionParser.test.ts)
  - Verify `js-tiktoken` is absent from `package.json`, `pnpm-lock.yaml`, and all `src/**/*.ts` imports.
  - Verify `estimateTokensFromText` handles empty/null/undefined (`0`), `<|endoftext|>`, multi-byte UTF-8 emojis/CJK, and lone UTF-16 surrogates deterministically without throwing.
  - Verify `cleanUserRequest` preserves `<USER_REQUEST>` extraction parity, strips `<ADDITIONAL_METADATA>`, `<SYSTEM_PROMPT>`, and `<user_instructions>`, and processes 10,000+ unclosed `<SYSTEM_PROMPT>` / `<ADDITIONAL_METADATA>` tags in `< 250 ms`.
  - Verify `normalizeFileUriOrPath` and `inferProjectPath` resolve Windows paths with spaces (`file:///C:/My%20Projects/chronicle-mcp/src/a.ts`), UNC paths (`file://fileserver/team/repo/file.ts`), POSIX `/Users/alice/Projects/app`, Linux `/home/bob/work/app`, and malformed `%E0%A4%A` sequences without throwing `URIError`.
  - Verify `inferToolKind` with `serverName` (e.g., `("query", "chronicle") -> "mcp"`) and `parseToolCallMeta` returning `filePath` and normalized `toolArgs` with full parity against `SessionParser.ts:211-301`.
  - Verify `pnpm run check` passes (`Benchmarking.test.ts` and `SessionParser.test.ts` green without `js-tiktoken`).

## Acceptance Criteria
- [ ] `js-tiktoken` is removed from `package.json`, `pnpm-lock.yaml`, `src/search.ts`, and `src/adapters/SessionParser.ts`, with zero BPE vocab tables loaded at boot or parse time.
- [ ] `estimateTokensFromText` computes `Math.ceil(utf8Bytes / 4)` and never throws on `<|endoftext|>`, special tokens, nullish values, or lone UTF-16 surrogates.
- [ ] `cleanUserRequest` completes in linear time (`< 250 ms` on 10,000+ unclosed tags) and preserves `<USER_REQUEST>` extraction parity.
- [ ] `normalizeFileUriOrPath` and `inferProjectPath` work consistently across Windows drive paths (with spaces), UNC shares, macOS `/Users/...`, and Linux `/home/...` without hardcoded `d:\Projects\` patterns or `URIError` crashes.
- [ ] `stripAnsi` uses `node:util` `stripVTControlCharacters` with no custom ANSI escape regex.
- [ ] `inferToolKind(toolName, serverName?)` and `parseToolCallMeta(call)` in `src/adapters/utils.ts` preserve full `serverName`, `kind`, `filePath`, and `toolArgs` parity with `SessionParser.ts:211-301`.
- [ ] Execute automated verification command: `pnpm run check && pnpm install --frozen-lockfile`.

## Verification Command
```bash
pnpm run check && pnpm install --frozen-lockfile
```
