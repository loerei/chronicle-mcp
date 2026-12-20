import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import {
  cleanUserRequest,
  estimateTokensFromText,
  extractDirectoryPathsFromCall,
  extractFilePathsFromCall,
  inferProjectPath,
  inferToolKind,
  normalizeFileUriOrPath,
  normalizePayload,
  parseToolCallMeta,
  stripAnsi,
} from "../adapters/utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("AdapterUtils", () => {
  describe("js-tiktoken removal", () => {
    it("is absent from package.json, pnpm-lock.yaml, and all src/**/*.ts imports", () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
      assert.strictEqual(pkg.dependencies?.["js-tiktoken"], undefined);
      assert.strictEqual(pkg.devDependencies?.["js-tiktoken"], undefined);

      const lockfile = fs.readFileSync(path.join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
      assert.strictEqual(lockfile.includes("js-tiktoken"), false);

      const srcFiles = collectTsFiles(path.join(REPO_ROOT, "src"));
      for (const file of srcFiles) {
        if (file.endsWith("AdapterUtils.test.ts")) continue;
        const content = fs.readFileSync(file, "utf8");
        assert.strictEqual(content.includes('from "js-tiktoken"'), false, `Unexpected js-tiktoken import in ${file}`);
        assert.strictEqual(content.includes("from 'js-tiktoken'"), false, `Unexpected js-tiktoken import in ${file}`);
      }
    });
  });

  describe("estimateTokensFromText", () => {
    it("returns 0 for empty, null, and undefined inputs", () => {
      assert.strictEqual(estimateTokensFromText(""), 0);
      assert.strictEqual(estimateTokensFromText(null), 0);
      assert.strictEqual(estimateTokensFromText(undefined), 0);
    });

    it("computes Math.ceil(utf8Bytes / 4) for ASCII, special tokens, CJK, and emojis", () => {
      assert.strictEqual(estimateTokensFromText("abcd"), 1);
      assert.strictEqual(estimateTokensFromText("abcde"), 2);
      assert.strictEqual(
        estimateTokensFromText("<|endoftext|>"),
        Math.ceil(Buffer.byteLength("<|endoftext|>", "utf8") / 4),
      );

      const multibyte = "你好世界 🚀🔥";
      assert.strictEqual(estimateTokensFromText(multibyte), Math.ceil(Buffer.byteLength(multibyte, "utf8") / 4));
    });

    it("handles lone UTF-16 surrogates deterministically without throwing", () => {
      const lone = "Hello \uD800 World \uDC00!";
      const first = estimateTokensFromText(lone);
      const second = estimateTokensFromText(lone);
      assert.strictEqual(first, second);
      assert.ok(first > 0);
    });
  });

  describe("stripAnsi", () => {
    it("strips VT/ANSI color and control sequences using node:util", () => {
      assert.strictEqual(stripAnsi(""), "");
      assert.strictEqual(stripAnsi("\x1b[31mError:\x1b[0m \x1b[1;32mOK\x1b[0m"), "Error: OK");
      assert.strictEqual(stripAnsi("plain text"), "plain text");
    });
  });

  describe("cleanUserRequest", () => {
    it("strips wrapper tags and metadata blocks while preserving inner generics and HTML", () => {
      const input = `<USER_REQUEST session_id="s1">
Fix parse<T>(a: List<T>) { return <div />; }
</USER_REQUEST>
<ADDITIONAL_METADATA>
Workspace mapping: /home/bob/work/app
</ADDITIONAL_METADATA>
<SYSTEM_PROMPT>
System instructions here
</SYSTEM_PROMPT>
<user_instructions>
Follow conventions
</user_instructions>`;

      const cleaned = cleanUserRequest(input);
      assert.strictEqual(cleaned, "Fix parse<T>(a: List<T>) { return <div />; }");
    });

    it("handles 10,000+ unclosed tags in linear time (< 250 ms)", () => {
      const payload = `${"<SYSTEM_PROMPT>".repeat(6000)}${"<ADDITIONAL_METADATA>".repeat(6000)}actual prompt`;
      const start = performance.now();
      const result = cleanUserRequest(payload);
      const elapsedMs = performance.now() - start;

      assert.ok(elapsedMs < 250, `Expected linear runtime < 250 ms, got ${elapsedMs.toFixed(2)} ms`);
      assert.ok(result.includes("actual prompt"));
    });

    it("handles 10,000+ unclosed tag headers without closing > in linear time", () => {
      const payload = "<SYSTEM_PROMPT".repeat(10000);
      const start = performance.now();
      const result = cleanUserRequest(payload);
      const elapsedMs = performance.now() - start;

      assert.ok(elapsedMs < 250, `Expected linear runtime < 250 ms, got ${elapsedMs.toFixed(2)} ms`);
      assert.strictEqual(result.length, payload.length);
    });
  });

  describe("normalizeFileUriOrPath and inferProjectPath", () => {
    it("normalizes Windows file URIs with spaces, UNC paths, and POSIX paths", () => {
      assert.strictEqual(
        normalizeFileUriOrPath("file:///C:/My%20Projects/chronicle-mcp/src/a.ts"),
        "C:/My Projects/chronicle-mcp/src/a.ts",
      );
      assert.strictEqual(
        normalizeFileUriOrPath("file://fileserver/team/repo/file.ts"),
        "//fileserver/team/repo/file.ts",
      );
      assert.strictEqual(normalizeFileUriOrPath("C:\\My Projects\\repo\\index.ts"), "C:/My Projects/repo/index.ts");
      assert.strictEqual(
        normalizeFileUriOrPath("/Users/alice/Projects/app/src/a.ts"),
        "/Users/alice/Projects/app/src/a.ts",
      );
      assert.strictEqual(normalizeFileUriOrPath("   "), null);
    });

    it("never throws URIError on malformed percent-encoding", () => {
      const malformed = "file:///C:/My%20Projects/%E0%A4%A/file.ts";
      const normalized = normalizeFileUriOrPath(malformed);
      assert.ok(normalized);
      assert.ok(normalized.includes("My Projects"));
      assert.ok(normalized.includes("%E0%A4%A"));
    });

    it("infers project paths cross-platform without hardcoded d:\\Projects\\", () => {
      assert.strictEqual(
        inferProjectPath("file:///C:/My%20Projects/chronicle-mcp/src/a.ts"),
        "C:/My Projects/chronicle-mcp",
      );
      assert.strictEqual(inferProjectPath("file://fileserver/team/repo/file.ts"), "//fileserver/team/repo");
      assert.strictEqual(inferProjectPath("/Users/alice/Projects/app/src/index.ts"), "/Users/alice/Projects/app");
      assert.strictEqual(inferProjectPath("/home/bob/work/app/src/main.ts"), "/home/bob/work/app");
      assert.strictEqual(inferProjectPath("/workspace/demo/src/index.ts"), "/workspace/demo");
      assert.strictEqual(
        inferProjectPath("C:/Users/alice/.gemini/antigravity/brain/123"),
        "C:/Users/alice/.gemini/antigravity",
      );
      assert.strictEqual(inferProjectPath("relative/path.ts"), null);
    });
  });

  describe("extractFilePathsFromCall, extractDirectoryPathsFromCall, and normalizePayload", () => {
    it("extracts and normalizes file and directory paths from flat and nested Arguments", () => {
      const call = {
        args: {
          TargetFile: "file:///C:/My%20Projects/app/src/a.ts",
          ImagePaths: ["file:///home/bob/work/app/img.png"],
          Cwd: "file://fileserver/team/repo",
          Arguments: {
            file_path: "D:\\work\\repo\\b.ts",
            DirectoryPath: "/Users/alice/Projects/app",
          },
        },
      };

      assert.deepStrictEqual(extractFilePathsFromCall(call), [
        "C:/My Projects/app/src/a.ts",
        "/home/bob/work/app/img.png",
        "D:/work/repo/b.ts",
      ]);
      assert.deepStrictEqual(extractDirectoryPathsFromCall(call), [
        "//fileserver/team/repo",
        "/Users/alice/Projects/app",
      ]);
      assert.strictEqual(normalizePayload(undefined), undefined);
      assert.strictEqual(normalizePayload(null), undefined);
      assert.strictEqual(normalizePayload("ok"), "ok");
      assert.strictEqual(normalizePayload({ a: 1 }), '{"a":1}');
    });
  });

  describe("inferToolKind and parseToolCallMeta", () => {
    it("classifies tool kinds with and without serverName", () => {
      assert.strictEqual(inferToolKind("query", "chronicle"), "mcp");
      assert.strictEqual(inferToolKind("custom_tool", "my-server"), "mcp");
      assert.strictEqual(inferToolKind("mcp_custom_action"), "mcp");
      assert.strictEqual(inferToolKind("run_command"), "command");
      assert.strictEqual(inferToolKind("bash"), "command");
      assert.strictEqual(inferToolKind("invoke_subagent"), "subagent");
      assert.strictEqual(inferToolKind("send_message"), "subagent");
      assert.strictEqual(inferToolKind("read_file"), "native");
    });

    it("parses call_mcp_tool wrappers, mcp_ prefixes, and known server prefixes", () => {
      const wrapped = parseToolCallMeta({
        name: "call_mcp_tool",
        args: {
          ServerName: "chronicle",
          ToolName: "query_transcript",
          Arguments: { sessionId: "abc", TargetFile: "file:///home/bob/work/app/a.ts" },
        },
      });
      assert.deepStrictEqual(wrapped, {
        toolName: "query_transcript",
        serverName: "chronicle",
        kind: "mcp",
        filePath: "/home/bob/work/app/a.ts",
        toolArgs: JSON.stringify({
          ServerName: "chronicle",
          ToolName: "query_transcript",
          Arguments: { sessionId: "abc", TargetFile: "file:///home/bob/work/app/a.ts" },
        }),
      });

      const prefixed = parseToolCallMeta({
        name: "patchitright_write_file",
        arguments: { target_file: "C:\\My Projects\\repo\\x.ts" },
      });
      assert.strictEqual(prefixed.toolName, "write_file");
      assert.strictEqual(prefixed.serverName, "patchitright");
      assert.strictEqual(prefixed.kind, "mcp");
      assert.strictEqual(prefixed.filePath, "C:/My Projects/repo/x.ts");

      const mcpPrefixed = parseToolCallMeta({
        name: "mcp_custom_do_work",
        arguments: { foo: "bar" },
      });
      assert.strictEqual(mcpPrefixed.toolName, "do_work");
      assert.strictEqual(mcpPrefixed.serverName, "custom");
      assert.strictEqual(mcpPrefixed.kind, "mcp");
      assert.strictEqual(mcpPrefixed.toolArgs, '{"foo":"bar"}');
    });
  });
});
