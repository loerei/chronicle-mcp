import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.js";
import { closeStore, SqliteHistoryStore, setStore } from "../db.js";
import { handleChronicleGuide } from "../guide.js";
import { handleGetSessionArtifacts, handleOutputWrite, handleQueryTranscript } from "../index.js";
import { writeConfinedOutput } from "../output.js";
import { wrapMarkdownFence } from "../presentation.js";
import { queryTranscript } from "../search/transcript.js";

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return Object.freeze({
    autoSync: false,
    autoSyncCooldownMs: 5000,
    forceFullSync: false,
    disableStatCache: false,
    enableGuideTool: false,
    ...overrides,
  });
}

function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir" = "file"): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

describe("Security Hardening", () => {
  let tempDir: string;
  let store: SqliteHistoryStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-sec-test-"));
    const dbPath = path.join(tempDir, "db", "history.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    store = new SqliteHistoryStore(dbPath);
    setStore(store);

    store.saveSession(
      {
        id: "sec-session-1",
        adapter: "antigravity",
        title: "Security Test Session",
        projectPath: "/tmp/project",
        createdAt: 1000,
        lastActiveAt: 1001,
        firstPrompt: "test prompt",
      },
      [
        {
          turnIndex: 1,
          userPrompt: "Run diagnostic tool",
          assistantResponse: "Tool completed.",
          turnText: "Run diagnostic tool Tool completed.",
          isUndone: false,
          createdAt: 1000,
        },
      ],
      [
        {
          stepIndex: 0,
          turnIndex: 1,
          stepOrder: 1,
          category: "execution",
          kind: "mcp",
          type: "TOOL_CALL",
          status: "DONE",
          toolName: "run_test",
          serverName: "demo",
          toolArgs: '{"code":"````js\\nconsole.log(1)\\n````"}',
          toolResult: "before\n```\ninjected heading\n````\nafter",
          isUndone: false,
          createdAt: 1001,
        },
      ],
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeStore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("confined output writer & queryTranscript(output)", () => {
    it("rejects out-of-root output paths in queryTranscript and sets isError: true", async () => {
      const outsidePath =
        process.platform === "win32" ? "C:\\Windows\\Temp\\chronicle-evil.md" : "/etc/chronicle-evil.md";
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });

      const direct = await queryTranscript({
        sessionId: "sec-session-1",
        output: outsidePath,
        config: cfg,
      });
      expect(direct.isError).toBe(true);
      expect(direct.text).toMatch(/Access denied/i);

      const viaHandler = await handleQueryTranscript({ sessionId: "sec-session-1", output: outsidePath }, cfg);
      expect(viaHandler.isError).toBe(true);
      expect(viaHandler.content[0].text).toMatch(/Access denied/i);
    });

    it("rejects paths targeting unrestricted HOME outside cwd/tmp/exportDir/brain", () => {
      const fakeHomeFile = path.join(os.homedir(), ".chronicle-should-not-write-here.md");
      const cfg = makeConfig();
      const res = writeConfinedOutput("payload", fakeHomeFile, "default.md", { config: cfg });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("PATH_BLOCKED");
      }
      expect(fs.existsSync(fakeHomeFile)).toBe(false);
    });

    it("explicitly blocks writes inside Chronicle's configured DB directory", () => {
      const dbDir = path.join(tempDir, "db");
      const targetInDbDir = path.join(dbDir, "overwrite.md");
      const cfg = makeConfig({ dbPath: path.join(dbDir, "history.db") });

      const res = handleOutputWrite("bad", targetInDbDir, "overwrite.md", cfg);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/protected database directory/i);
      expect(fs.existsSync(targetInDbDir)).toBe(false);
    });

    it("creates non-existent directory targets and writes defaultFilename inside them", () => {
      const newDirNoSlash = path.join(tempDir, "new-export-dir");
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });

      const res = writeConfinedOutput("hello world", newDirNoSlash, "report.md", { config: cfg });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const expectedPath = path.join(newDirNoSlash, "report.md");
        expect(fs.statSync(newDirNoSlash).isDirectory()).toBe(true);
        expect(fs.existsSync(expectedPath)).toBe(true);
        expect(fs.readFileSync(expectedPath, "utf-8")).toBe("hello world");
      }

      const newDirTrailingSlash = `${path.join(tempDir, "nested", "with-slash")}${path.sep}`;
      const res2 = writeConfinedOutput("second", newDirTrailingSlash, "out.json", { config: cfg });
      expect(res2.ok).toBe(true);
      if (res2.ok) {
        expect(fs.existsSync(path.join(tempDir, "nested", "with-slash", "out.json"))).toBe(true);
      }
    });

    it("sets isError: true when queryTranscript encounters a write failure", async () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const badTarget = path.join(tempDir, "export-target.md");
      const spy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
        throw new Error("simulated disk full");
      });

      const res = await queryTranscript({
        sessionId: "sec-session-1",
        output: badTarget,
        config: cfg,
      });

      expect(spy).toHaveBeenCalled();
      expect(res.isError).toBe(true);
      expect(res.text).toContain("simulated disk full");
    });

    it("blocks symlink escapes pointing outside authorized roots", () => {
      const linkPath = path.join(tempDir, "escape.md");
      const outsideTarget = process.platform === "win32" ? "C:\\Windows\\System32\\drivers\\etc\\hosts" : "/etc/hosts";
      if (!tryCreateSymlink(outsideTarget, linkPath, "file")) {
        return;
      }

      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const res = writeConfinedOutput("escape", linkPath, "escape.md", { config: cfg });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("PATH_BLOCKED");
      }
    });
  });

  describe("get_session_artifacts hardening", () => {
    it("blocks sessionId traversal attempts like '../outside'", async () => {
      const brainDir = path.join(tempDir, "brain");
      fs.mkdirSync(brainDir, { recursive: true });
      const outsideDir = path.join(tempDir, "outside");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "secret.md"), "TOP SECRET", "utf-8");

      const res = await handleGetSessionArtifacts({ sessionId: "../outside" }, brainDir);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/Invalid sessionId/i);
      expect(res.content[0].text).not.toContain("TOP SECRET");
    });

    it("blocks .md -> secret.env symlinks", async () => {
      const brainDir = path.join(tempDir, "brain");
      const sessionDir = path.join(brainDir, "sec-session-1");
      fs.mkdirSync(sessionDir, { recursive: true });
      const secretEnv = path.join(tempDir, "secret.env");
      fs.writeFileSync(secretEnv, "API_KEY=supersecret", "utf-8");

      const symlinkPath = path.join(sessionDir, "notes.md");
      if (!tryCreateSymlink(secretEnv, symlinkPath, "file")) {
        return;
      }

      const res = await handleGetSessionArtifacts({ sessionId: "sec-session-1" }, brainDir);
      const text = res.content[0].text as string;
      expect(text).toMatch(/Symlink blocked/i);
      expect(text).not.toContain("API_KEY=supersecret");
    });

    it("rejects oversized (>512 KB) artifacts without reading their body", async () => {
      const brainDir = path.join(tempDir, "brain");
      const sessionDir = path.join(brainDir, "sec-session-1");
      fs.mkdirSync(sessionDir, { recursive: true });
      const hugePath = path.join(sessionDir, "huge.md");
      fs.writeFileSync(hugePath, "A".repeat(512 * 1024 + 1024), "utf-8");

      const readSpy = vi.spyOn(fs, "readFileSync");
      const res = await handleGetSessionArtifacts({ sessionId: "sec-session-1" }, brainDir);
      const text = res.content[0].text as string;

      expect(text).toMatch(/exceeds 512 KB limit/i);
      const hugeReads = readSpy.mock.calls.filter(([p]) => String(p).endsWith("huge.md"));
      expect(hugeReads).toHaveLength(0);
    });

    it("wraps artifact contents with breakout-safe fences", async () => {
      const brainDir = path.join(tempDir, "brain");
      const sessionDir = path.join(brainDir, "sec-session-1");
      fs.mkdirSync(sessionDir, { recursive: true });
      const artPath = path.join(sessionDir, "nested_fences.md");
      const body = "start\n```\nfake close\n````\nend";
      fs.writeFileSync(artPath, body, "utf-8");

      const res = await handleGetSessionArtifacts({ sessionId: "sec-session-1" }, brainDir);
      const text = res.content[0].text as string;
      // 4 backticks appear inside body, so outer fence must be 5 backticks
      expect(text).toContain("`````markdown\n" + body + "\n`````");
    });

    it("rejects missing sessionId and symlinked session directories in get_session_artifacts", async () => {
      const brainDir = path.join(tempDir, "brain-symdir");
      const outsideDir = path.join(tempDir, "outside-symdir");
      fs.mkdirSync(brainDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "secret.md"), "# Secret", "utf-8");

      const emptyRes = await handleGetSessionArtifacts({ sessionId: "   " }, brainDir);
      expect(emptyRes.isError).toBe(true);
      expect(emptyRes.content[0].text).toContain("Missing required parameter 'sessionId'");

      const sessionLink = path.join(brainDir, "sec-session-1");
      try {
        fs.symlinkSync(outsideDir, sessionLink, process.platform === "win32" ? "junction" : "dir");
      } catch {
        return;
      }

      const res = await handleGetSessionArtifacts({ sessionId: "sec-session-1" }, brainDir);
      const text = res.content[0].text as string;
      expect(text).not.toContain("# Secret");
      expect(text).toContain("No markdown artifacts found");
    });

    it("handles missing artifact files and non-markdown descriptors safely", async () => {
      const brainDir = path.join(tempDir, "brain-descriptors");
      const sessionDir = path.join(brainDir, "sec-desc-1");
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, "notes.txt"), "plain text", "utf-8");

      store.saveSession(
        {
          id: "sec-desc-1",
          adapter: "antigravity",
          title: "Descriptor Session",
          projectPath: "/tmp/project",
          createdAt: 1000,
          lastActiveAt: 2000,
          firstPrompt: "test prompt",
          artifacts: ["missing.md", "notes.txt"],
        },
        [
          {
            turnIndex: 1,
            userPrompt: "hi",
            assistantResponse: "hello",
            turnText: "hi hello",
            isUndone: false,
            createdAt: 1000,
          },
        ],
        [],
      );

      const res = await handleGetSessionArtifacts({ sessionId: "sec-desc-1" }, brainDir);
      const text = res.content[0].text as string;
      expect(text).toContain("Artifact file not found on disk");
      expect(text).toContain("only .md files are allowed");
    });

    it("writes output using defaultFilename when target path ends with a separator", () => {
      const exportDir = path.join(tempDir, "trailing-sep-dir");
      const res = writeConfinedOutput("hello", `${exportDir}${path.sep}`, "report.md", {
        config: makeConfig(),
        extraAuthorizedRoots: [tempDir],
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(path.basename(res.targetPath)).toBe("report.md");
        expect(fs.readFileSync(res.targetPath, "utf-8")).toBe("hello");
      }
    });
  });

  describe("markdown fencing & guide scrubbing", () => {
    it("computes dynamic fence length as max(3, maxRun + 1)", () => {
      expect(wrapMarkdownFence("plain text", "txt")).toBe("```txt\nplain text\n```");
      expect(wrapMarkdownFence("has ``` triple")).toBe("````\nhas ``` triple\n````");
      expect(wrapMarkdownFence("has ```` quad", "json")).toBe("`````json\nhas ```` quad\n`````");
    });

    it("prevents embedded backticks in tool args/results from breaking out of transcript fences", async () => {
      const res = await queryTranscript({
        sessionId: "sec-session-1",
        detailLevel: "full",
      });
      // toolArgs contains ```` -> fenced with 5 backticks
      expect(res.text).toContain("`````json\n");
      // toolResult contains ``` and ```` -> fenced with 5 backticks
      expect(res.text).toContain("`````\nbefore\n```\ninjected heading\n````\nafter\n`````");
    });

    it("contains zero hardcoded personal user paths in chronicle_guide", () => {
      const res = handleChronicleGuide({ topic: "all" });
      const text = res.content[0].text as string;
      expect(text).not.toMatch(/sayus/i);
      expect(text).toContain("<workspace>/.scratch/full_transcript.md");
    });
  });
});
