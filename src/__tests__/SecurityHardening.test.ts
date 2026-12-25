import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getArtifactDirs, type HistoryAdapter } from "../adapters/index.js";
import { readSessionArtifacts } from "../artifacts.js";
import type { AppConfig } from "../config.js";
import { closeStore, SqliteHistoryStore, setStore } from "../db.js";
import { handleChronicleGuide } from "../guide.js";
import { handleOutputWrite } from "../index.js";
import { getAuthorizedExportRoots, preflightOutputTarget, writeConfinedOutput } from "../output.js";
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
      expect(direct.errorCode).toBe("PATH_BLOCKED");
      expect(direct.text).toMatch(/Access denied/i);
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
      const first = res.content[0] as { type: "text"; text: string };
      expect(first.text).toMatch(/protected database directory/i);
      expect(fs.existsSync(targetInDbDir)).toBe(false);
    });

    it("isolates getAuthorizedExportRoots with custom adapters and fails closed on empty array", () => {
      const customBase = path.join(tempDir, "custom-adapter-brain");
      fs.mkdirSync(customBase, { recursive: true });
      const customAdapters: HistoryAdapter[] = [
        {
          name: "custom-test",
          async discoverSessions() {
            return [];
          },
          getArtifactBaseDir() {
            return customBase;
          },
        },
      ];
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const globalDirs = getArtifactDirs();
      const expectedCustomReal = fs.realpathSync(customBase);

      const withCustom = getAuthorizedExportRoots(cfg, [], customAdapters);
      expect(withCustom.some((r) => r.toLowerCase() === expectedCustomReal.toLowerCase())).toBe(true);
      for (const gd of globalDirs) {
        if (gd.toLowerCase() !== expectedCustomReal.toLowerCase()) {
          expect(withCustom.some((r) => r.toLowerCase() === path.resolve(gd).toLowerCase())).toBe(false);
        }
      }

      const withEmpty = getAuthorizedExportRoots(cfg, [], []);
      expect(withEmpty.some((r) => r.toLowerCase() === expectedCustomReal.toLowerCase())).toBe(false);
      for (const gd of globalDirs) {
        expect(withEmpty.some((r) => r.toLowerCase() === path.resolve(gd).toLowerCase())).toBe(false);
      }
    });

    it("creates non-existent directory targets with explicit intent and rejects ambiguous extensionless paths", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });

      const ambiguousPath = path.join(tempDir, "ambiguous-no-ext");
      const ambiguousRes = writeConfinedOutput("hello", ambiguousPath, "report.md", { config: cfg });
      expect(ambiguousRes.ok).toBe(false);
      if (!ambiguousRes.ok) {
        expect(ambiguousRes.code).toBe("INVALID_OUTPUT_PATH");
      }
      expect(fs.existsSync(ambiguousPath)).toBe(false);

      const newDirNoSlash = path.join(tempDir, "new-dir-no-slash");
      const res = writeConfinedOutput("dir-payload", newDirNoSlash, "report.md", {
        config: cfg,
        expectDirectory: true,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const expectedPath = path.join(newDirNoSlash, "report.md");
        expect(fs.statSync(newDirNoSlash).isDirectory()).toBe(true);
        expect(fs.existsSync(expectedPath)).toBe(true);
        expect(fs.readFileSync(expectedPath, "utf-8")).toBe("dir-payload");
      }

      const newDirTrailingSlash = `${path.join(tempDir, "nested", "with-slash")}${path.sep}`;
      const res2 = writeConfinedOutput("second", newDirTrailingSlash, "out.json", { config: cfg, format: "json" });
      expect(res2.ok).toBe(true);
      if (res2.ok) {
        expect(fs.existsSync(path.join(tempDir, "nested", "with-slash", "out.json"))).toBe(true);
      }
    });

    it("supports .htm chart output and derives omitted directory defaultFilename extension from format", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });

      const htmPath = path.join(tempDir, "chart.htm");
      const htmRes = writeConfinedOutput("<h1>Chart</h1>", htmPath, undefined, { config: cfg, format: "html" });
      expect(htmRes.ok).toBe(true);
      expect(fs.readFileSync(htmPath, "utf-8")).toBe("<h1>Chart</h1>");

      const jsonDir = `${path.join(tempDir, "json-auto-ext")}${path.sep}`;
      const jsonDirRes = writeConfinedOutput({ ok: true }, jsonDir, undefined, { config: cfg, format: "json" });
      expect(jsonDirRes.ok).toBe(true);
      if (jsonDirRes.ok) {
        expect(path.extname(jsonDirRes.targetPath)).toBe(".json");
        expect(JSON.parse(fs.readFileSync(jsonDirRes.targetPath, "utf-8"))).toEqual({ ok: true });
      }
    });

    it("reports root categories on PATH_BLOCKED without leaking blocked DB paths or homedir", () => {
      const stderrLines: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrLines.push(String(chunk));
        return true;
      });

      const dbDir = path.join(tempDir, "db");
      const secretMarker = "db-secret-marker-dir";
      const nestedDbTarget = path.join(dbDir, secretMarker, "evil.sh");
      const cfg = makeConfig({ dbPath: path.join(dbDir, "history.db") });

      const dbBlocked = writeConfinedOutput("bad", nestedDbTarget, undefined, { config: cfg });
      expect(dbBlocked.ok).toBe(false);
      if (!dbBlocked.ok) {
        expect(dbBlocked.code).toBe("PATH_BLOCKED");
        expect(dbBlocked.error).toContain("workspace cwd");
        expect(dbBlocked.error).toContain("OS temp dir");
        expect(dbBlocked.error).toContain("configured exportDir");
        expect(dbBlocked.error).toContain("adapter brain dirs");
      }

      const homeTarget = path.join(os.homedir(), ".chronicle-redaction-check", "out.sh");
      const homeBlocked = writeConfinedOutput("bad", homeTarget, undefined, { config: cfg });
      expect(homeBlocked.ok).toBe(false);
      if (!homeBlocked.ok) {
        expect(homeBlocked.code).toBe("PATH_BLOCKED");
        expect(homeBlocked.error).not.toContain(os.homedir());
      }

      const homePreflight = preflightOutputTarget(homeTarget, { config: cfg });
      expect(homePreflight.ok).toBe(false);
      if (!homePreflight.ok) {
        expect(homePreflight.code).toBe("PATH_BLOCKED");
        expect(homePreflight.error).not.toContain(os.homedir());
      }

      const lastLog = JSON.parse(stderrLines[stderrLines.length - 1]) as Record<string, unknown>;
      expect(lastLog.code).toBe("PATH_BLOCKED");
    });

    it("rejects extension/format mismatches and disallowed extensions before mkdirSync or writeFileSync", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const mkdirSpy = vi.spyOn(fs, "mkdirSync");
      const writeSpy = vi.spyOn(fs, "writeFileSync");

      // Branch 1: directory-intent target with mismatched defaultFilename
      const badDir = path.join(tempDir, "new-dir-bad-ext");
      const badDirRes = writeConfinedOutput({ a: 1 }, `${badDir}${path.sep}`, "report.md", {
        config: cfg,
        format: "json",
      });
      expect(badDirRes.ok).toBe(false);
      if (!badDirRes.ok) {
        expect(badDirRes.code).toBe("INVALID_OUTPUT_PATH");
      }
      expect(fs.existsSync(badDir)).toBe(false);
      expect(mkdirSpy.mock.calls.filter(([p]) => String(p).startsWith(badDir))).toHaveLength(0);
      expect(writeSpy.mock.calls.filter(([p]) => String(p).startsWith(badDir))).toHaveLength(0);

      // Branch 2: file target under nonexistent parent dir with mismatched format
      const badParent = path.join(tempDir, "new-parent");
      const badFile = path.join(badParent, "report.md");
      const badFileRes = writeConfinedOutput({ a: 1 }, badFile, undefined, { config: cfg, format: "json" });
      expect(badFileRes.ok).toBe(false);
      if (!badFileRes.ok) {
        expect(badFileRes.code).toBe("INVALID_OUTPUT_PATH");
      }
      expect(fs.existsSync(badParent)).toBe(false);
      expect(mkdirSpy.mock.calls.filter(([p]) => String(p).startsWith(badParent))).toHaveLength(0);
      expect(writeSpy.mock.calls.filter(([p]) => String(p) === badFile)).toHaveLength(0);

      // Unconditional ALLOWED_EXPORT_EXTENSIONS check when format is omitted
      const badExtTarget = path.join(tempDir, "script-parent", "script.sh");
      const badExtRes = writeConfinedOutput("data", badExtTarget, undefined, { config: cfg });
      expect(badExtRes.ok).toBe(false);
      if (!badExtRes.ok) {
        expect(badExtRes.code).toBe("INVALID_OUTPUT_PATH");
      }
      expect(fs.existsSync(badExtTarget)).toBe(false);
      expect(mkdirSpy.mock.calls.filter(([p]) => String(p).includes("script-parent"))).toHaveLength(0);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it("sets isError: true and logs structured io.write_error when queryTranscript write fails", async () => {
      const stderrLines: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrLines.push(String(chunk));
        return true;
      });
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
      expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0);

      const errLog = stderrLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.event === "io.write_error");
      expect(errLog).toBeDefined();
      expect(errLog?.tool).toBe("query_transcript");
      expect(errLog?.code).toBe("IO_ERROR");
      expect(typeof errLog?.stack).toBe("string");
    });

    it("closes fd before unlinking .tmp and defaults tool to 'unknown' on direct write failure", () => {
      const stderrLines: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrLines.push(String(chunk));
        return true;
      });
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const badTarget = path.join(tempDir, "direct-fail.md");

      const events: string[] = [];
      let openedFd: number | undefined;
      let createdTmpPath = "";
      const realOpen = fs.openSync.bind(fs);
      const realClose = fs.closeSync.bind(fs);
      const realUnlink = fs.unlinkSync.bind(fs);

      vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
        const fd = realOpen(p, flags, mode);
        if (String(p).endsWith(".tmp")) {
          openedFd = fd;
          createdTmpPath = String(p);
        }
        return fd;
      }) as typeof fs.openSync);
      vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
        throw new Error("boom write");
      });
      vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
        if (fd === openedFd) {
          events.push("close");
        }
        realClose(fd);
      });
      const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
        if (String(p) === createdTmpPath) {
          events.push("unlink");
        }
        realUnlink(p);
      });

      const res = writeConfinedOutput("payload", badTarget, undefined, { config: cfg });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("IO_ERROR");
      }
      expect(openedFd).toBeDefined();
      expect(events).toEqual(["close", "unlink"]);
      expect(unlinkSpy.mock.calls.filter(([p]) => String(p) === createdTmpPath)).toHaveLength(1);
      expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0);

      const errLog = stderrLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.event === "io.write_error");
      expect(errLog?.tool).toBe("unknown");
      expect(errLog?.code).toBe("IO_ERROR");
      expect(typeof errLog?.stack).toBe("string");
    });

    it("handles renameSync ENOENT without retry, EBUSY transient retry, and persistent EPERM exhaustion", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const realRename = fs.renameSync.bind(fs);

      // (a) ENOENT -> 1 attempt
      const stderrLines: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrLines.push(String(chunk));
        return true;
      });
      const enoentTarget = path.join(tempDir, "rename-enoent.md");
      const enoentSpy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      });
      const enoentRes = writeConfinedOutput("enoent-body", enoentTarget, undefined, { config: cfg });
      expect(enoentRes.ok).toBe(false);
      if (!enoentRes.ok) {
        expect(enoentRes.code).toBe("IO_ERROR");
      }
      expect(enoentSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(enoentTarget)).toBe(false);
      expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0);
      const enoentLog = stderrLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.event === "io.write_error");
      expect(enoentLog?.code).toBe("IO_ERROR");
      enoentSpy.mockRestore();

      // (b) transient EBUSY -> succeeds on attempt 2
      const ebusyTarget = path.join(tempDir, "rename-ebusy.md");
      let ebusyCalls = 0;
      const ebusySpy = vi.spyOn(fs, "renameSync").mockImplementation((src, dest) => {
        ebusyCalls++;
        if (ebusyCalls === 1) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        realRename(src, dest);
      });
      const ebusyRes = writeConfinedOutput("ebusy-body", ebusyTarget, undefined, { config: cfg });
      expect(ebusyRes.ok).toBe(true);
      expect(ebusySpy).toHaveBeenCalledTimes(2);
      expect(fs.readFileSync(ebusyTarget, "utf-8")).toBe("ebusy-body");
      expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0);
      ebusySpy.mockRestore();

      // (c) persistent EPERM -> fails after 3 attempts
      const epermTarget = path.join(tempDir, "rename-eperm.md");
      const epermSpy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
        throw Object.assign(new Error("perm denied"), { code: "EPERM" });
      });
      const epermRes = writeConfinedOutput("eperm-body", epermTarget, undefined, { config: cfg });
      expect(epermRes.ok).toBe(false);
      if (!epermRes.ok) {
        expect(epermRes.code).toBe("IO_ERROR");
      }
      expect(epermSpy).toHaveBeenCalledTimes(3);
      expect(fs.existsSync(epermTarget)).toBe(false);
      expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0);
    });

    it("fails with IO_ERROR before mkdirSync/openSync on circular object serialization", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const newParentDir = path.join(tempDir, "circular-parent");
      const target = path.join(newParentDir, "data.json");
      const openSpy = vi.spyOn(fs, "openSync");
      const circular: Record<string, unknown> = {};
      circular.self = circular;

      const res = writeConfinedOutput(circular, target, undefined, { config: cfg, format: "json" });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("IO_ERROR");
      }
      expect(fs.existsSync(newParentDir)).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
    });

    it("blocks ADS colons, reserved device names, control chars, trailing dots/spaces, and backslash filenames before realpathSync", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });
      const realpathSpy = vi.spyOn(fs, "realpathSync");
      const mkdirSpy = vi.spyOn(fs, "mkdirSync");
      const openSpy = vi.spyOn(fs, "openSync");
      const writeSpy = vi.spyOn(fs, "writeFileSync");

      const invalidPaths = [
        "report.txt:stream.md",
        path.join(tempDir, "sub:stream", "report.md"),
        path.join(tempDir, "CON.md"),
        path.join(tempDir, "CON .md"),
        path.join(tempDir, "sub", "NUL .json"),
        path.join(tempDir, "COM0.txt"),
        path.join(tempDir, "report\0.md"),
        path.join(tempDir, "report\n.md"),
        path.join(tempDir, "report\x1b[31m.md"),
        "./report.md.",
        "./CON .md",
        "./sub /out.md",
      ];

      for (const badPath of invalidPaths) {
        realpathSpy.mockClear();
        const res = writeConfinedOutput("data", badPath, undefined, { config: cfg });
        expect(res.ok, `Expected rejection for ${JSON.stringify(badPath)}`).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("INVALID_OUTPUT_PATH");
        }
        expect(realpathSpy).not.toHaveBeenCalled();
      }
      expect(fs.existsSync(path.join(tempDir, "sub:stream"))).toBe(false);

      const dirWithTrailingSep = `${path.join(tempDir, "dir-bad-name")}${path.sep}`;
      const invalidFilenames = ["CON.md", "AUX .md", "NUL.json", "sub\\evil.md", "bad\0name.md", "bad\nname.md"];
      for (const badFilename of invalidFilenames) {
        const res = writeConfinedOutput("data", dirWithTrailingSep, badFilename, { config: cfg });
        expect(res.ok, `Expected filename rejection for ${JSON.stringify(badFilename)}`).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("INVALID_OUTPUT_PATH");
        }
      }

      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it("allows valid relative navigation segments in preflightOutputTarget and maps ELOOP/EACCES to IO_ERROR", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });

      const relCwd = preflightOutputTarget("./report.md", { config: cfg });
      expect(relCwd.ok).toBe(true);

      const relParent = preflightOutputTarget(path.join(tempDir, "sub", "..", "report.md"), { config: cfg });
      expect(relParent.ok).toBe(true);

      vi.spyOn(fs, "realpathSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("too many symbolic links"), { code: "ELOOP" });
      });
      const eloopRes = preflightOutputTarget(path.join(tempDir, "loop.md"), { config: cfg });
      expect(eloopRes.ok).toBe(false);
      if (!eloopRes.ok) {
        expect(eloopRes.code).toBe("IO_ERROR");
      }

      vi.spyOn(fs, "realpathSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      });
      const eaccesRes = preflightOutputTarget(path.join(tempDir, "denied.md"), { config: cfg });
      expect(eaccesRes.ok).toBe(false);
      if (!eaccesRes.ok) {
        expect(eaccesRes.code).toBe("IO_ERROR");
      }
    });

    it("handles 240-char filenames atomically, maps openSync ENAMETOOLONG to INVALID_OUTPUT_PATH, and percent-encodes file URLs", () => {
      const cfg = makeConfig({ dbPath: path.join(tempDir, "db", "history.db") });

      const longTarget = path.join(tempDir, `${"a".repeat(237)}.md`);
      const longRes = writeConfinedOutput("long-payload", longTarget, undefined, { config: cfg });
      expect(longRes.ok).toBe(true);
      expect(fs.readFileSync(longTarget, "utf-8")).toBe("long-payload");
      expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0);

      const tooLongTarget = path.join(tempDir, "too-long.md");
      vi.spyOn(fs, "openSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("name too long"), { code: "ENAMETOOLONG" });
      });
      const tooLongRes = writeConfinedOutput("x", tooLongTarget, undefined, { config: cfg });
      expect(tooLongRes.ok).toBe(false);
      if (!tooLongRes.ok) {
        expect(tooLongRes.code).toBe("INVALID_OUTPUT_PATH");
      }
      expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0);

      const encodedTarget = path.join(tempDir, "report #1.md");
      const encodedRes = writeConfinedOutput("encoded", encodedTarget, undefined, { config: cfg });
      expect(encodedRes.ok).toBe(true);
      if (encodedRes.ok) {
        const expectedUrl = pathToFileURL(encodedTarget).href;
        expect(expectedUrl).not.toMatch(/^file:\/\/\/\//);
        expect(expectedUrl).toContain("%20");
        expect(expectedUrl).toContain("%23");
        expect(encodedRes.message).toBe(`Exported to [report #1.md](${expectedUrl}) (7 bytes).`);
      }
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

      const res = await readSessionArtifacts({ sessionId: "../outside", brainBaseDir: brainDir }, { store });
      expect(res.isError).toBe(true);
      expect(res.errorCode).toBe("INVALID_ARGUMENT");
      expect(res.text).toMatch(/Invalid sessionId/i);
      expect(res.text).not.toContain("TOP SECRET");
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

      const res = await readSessionArtifacts({ sessionId: "sec-session-1", brainBaseDir: brainDir }, { store });
      expect(res.text).toMatch(/Symlink blocked/i);
      expect(res.text).not.toContain("API_KEY=supersecret");
    });

    it("refuses unbounded (>512 KB) artifacts without calling fs.readFileSync", async () => {
      const brainDir = path.join(tempDir, "brain");
      const sessionDir = path.join(brainDir, "sec-session-1");
      fs.mkdirSync(sessionDir, { recursive: true });
      const hugePath = path.join(sessionDir, "huge.md");
      fs.writeFileSync(hugePath, "A".repeat(512 * 1024 + 1024), "utf-8");

      const readSpy = vi.spyOn(fs, "readFileSync");
      const res = await readSessionArtifacts({ sessionId: "sec-session-1", brainBaseDir: brainDir }, { store });

      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/exceeds .* inline limit/i);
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

      const res = await readSessionArtifacts({ sessionId: "sec-session-1", brainBaseDir: brainDir }, { store });
      // 4 backticks appear inside body, so outer fence must be 5 backticks
      expect(res.text).toContain("`````markdown\n" + body + "\n`````");
    });

    it("rejects missing sessionId and symlinked session directories in readSessionArtifacts", async () => {
      const brainDir = path.join(tempDir, "brain-symdir");
      const outsideDir = path.join(tempDir, "outside-symdir");
      fs.mkdirSync(brainDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "secret.md"), "# Secret", "utf-8");

      const emptyRes = await readSessionArtifacts({ sessionId: "   ", brainBaseDir: brainDir }, { store });
      expect(emptyRes.isError).toBe(true);
      expect(emptyRes.text).toContain("Missing required parameter 'sessionId'");

      const sessionLink = path.join(brainDir, "sec-session-1");
      try {
        fs.symlinkSync(outsideDir, sessionLink, process.platform === "win32" ? "junction" : "dir");
      } catch {
        return;
      }

      const res = await readSessionArtifacts({ sessionId: "sec-session-1", brainBaseDir: brainDir }, { store });
      expect(res.text).not.toContain("# Secret");
      expect(res.text).toContain("No markdown artifacts found");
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

      const res = await readSessionArtifacts({ sessionId: "sec-desc-1", brainBaseDir: brainDir }, { store });
      expect(res.text).toContain("Artifact file not found on disk");
      expect(res.text).toContain("only .md files are allowed");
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
