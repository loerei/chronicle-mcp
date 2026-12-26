import assert from "node:assert";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_AUTO_SYNC_COOLDOWN_MS, loadConfig } from "../config.js";
import { createLogger, getErrorMessage, isEnoentError, normalizeError, redactPaths } from "../logger.js";

describe("Config validation (src/config.ts)", () => {
  it("applies defaults when argv and env are empty", () => {
    const config = loadConfig([], {});
    expect(config).toEqual({
      autoSync: false,
      autoSyncCooldownMs: DEFAULT_AUTO_SYNC_COOLDOWN_MS,
      dbPath: undefined,
      forceFullSync: false,
      disableStatCache: false,
      exportDir: undefined,
      enableGuideTool: false,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("parses valid environment variables into a frozen AppConfig", () => {
    const config = loadConfig([], {
      CHRONICLE_AUTO_SYNC: "true",
      CHRONICLE_AUTO_SYNC_COOLDOWN_MS: "2500",
      CHRONICLE_DB_PATH: "/tmp/chronicle.db",
      CHRONICLE_FORCE_FULL_SYNC: "1",
      CHRONICLE_DISABLE_STAT_CACHE: "yes",
      CHRONICLE_EXPORT_DIR: "/tmp/exports",
      CHRONICLE_ENABLE_GUIDE_TOOL: "true",
    });

    expect(config).toEqual({
      autoSync: true,
      autoSyncCooldownMs: 2500,
      dbPath: "/tmp/chronicle.db",
      forceFullSync: true,
      disableStatCache: true,
      exportDir: "/tmp/exports",
      enableGuideTool: true,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("gives CLI --auto-sync precedence over CHRONICLE_AUTO_SYNC", () => {
    const enabledViaCli = loadConfig(["--auto-sync"], { CHRONICLE_AUTO_SYNC: "false" });
    expect(enabledViaCli.autoSync).toBe(true);

    const enabledViaEnv = loadConfig([], { CHRONICLE_AUTO_SYNC: "true" });
    expect(enabledViaEnv.autoSync).toBe(true);
  });

  it("parses enableGuideTool from --guide-tool and CHRONICLE_ENABLE_GUIDE_TOOL with CLI precedence", () => {
    expect(loadConfig([], {}).enableGuideTool).toBe(false);
    expect(loadConfig([], { CHRONICLE_ENABLE_GUIDE_TOOL: "true" }).enableGuideTool).toBe(true);
    expect(loadConfig(["--guide-tool"], { CHRONICLE_ENABLE_GUIDE_TOOL: "false" }).enableGuideTool).toBe(true);
    expect(loadConfig(["--guide-tool"], {}).enableGuideTool).toBe(true);
    expect(() => loadConfig([], { CHRONICLE_ENABLE_GUIDE_TOOL: "maybe" })).toThrow(
      /Invalid Chronicle MCP configuration/,
    );
  });

  it("ignores unknown CLI flags without throwing (strict: false)", () => {
    const config = loadConfig(["--some-future-flag", "--auto-sync"], {});
    expect(config.autoSync).toBe(true);
  });

  it("fails fast on invalid boolean, cooldown, or null-byte path env values", () => {
    expect(() => loadConfig([], { CHRONICLE_AUTO_SYNC: "maybe" })).toThrow(/Invalid Chronicle MCP configuration/);
    expect(() => loadConfig([], { CHRONICLE_FORCE_FULL_SYNC: "2" })).toThrow(/Invalid Chronicle MCP configuration/);
    expect(() => loadConfig([], { CHRONICLE_AUTO_SYNC_COOLDOWN_MS: "-10" })).toThrow(
      /Invalid Chronicle MCP configuration/,
    );
    expect(() => loadConfig([], { CHRONICLE_AUTO_SYNC_COOLDOWN_MS: "abc" })).toThrow(
      /Invalid Chronicle MCP configuration/,
    );
    expect(() => loadConfig([], { CHRONICLE_DB_PATH: "bad\0path" })).toThrow(/Invalid Chronicle MCP configuration/);
    expect(() => loadConfig([], { CHRONICLE_EXPORT_DIR: "bad\0dir" })).toThrow(/Invalid Chronicle MCP configuration/);
  });
});

describe("Structured stderr logger (src/logger.ts)", () => {
  it("writes single-line JSON exclusively to stderr and never stdout", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const log = createLogger();
      log.info("sync.start", "Starting sync", { entityId: "sess-123" });

      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(stderrSpy).toHaveBeenCalledTimes(1);
      const rawLine = String(stderrSpy.mock.calls[0]?.[0] ?? "");
      expect(rawLine.endsWith("\n")).toBe(true);
      expect(rawLine.trim().includes("\n")).toBe(false);

      const parsed = JSON.parse(rawLine) as Record<string, unknown>;
      expect(parsed.level).toBe("info");
      expect(parsed.event).toBe("sync.start");
      expect(parsed.entityId).toBe("sess-123");
      expect(parsed.message).toBe("Starting sync");
      expect(typeof parsed.timestamp).toBe("string");
    } finally {
      stderrSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });

  it("serializes nested Error.cause chains and error codes with cycle protection", () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line));

    const root = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const outer = new Error("failed to read artifact", { cause: root });

    log.error("io.read_error", "Artifact read failed", {
      tool: "get_session_artifacts",
      entityId: "abc123",
      error: outer,
      includeStack: true,
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as {
      level: string;
      tool: string;
      entityId: string;
      code?: string;
      cause?: { message: string; code?: string; cause?: { message: string; code?: string } };
      stack?: string;
    };
    expect(parsed.level).toBe("error");
    expect(parsed.tool).toBe("get_session_artifacts");
    expect(parsed.entityId).toBe("abc123");
    expect(parsed.cause?.message).toBe("failed to read artifact");
    expect(parsed.cause?.cause?.message).toBe("permission denied");
    expect(parsed.cause?.cause?.code).toBe("EACCES");
    expect(typeof parsed.stack).toBe("string");

    // Circular cause safety
    const cyclicA: Error & { cause?: unknown } = new Error("cyclic A");
    const cyclicB: Error & { cause?: unknown } = new Error("cyclic B", { cause: cyclicA });
    cyclicA.cause = cyclicB;
    const normalized = normalizeError(cyclicA);
    expect(normalized.cause?.cause?.message).toBe("[Circular error reference]");
  });

  it("safely normalizes non-Error thrown values (string, null, undefined, number, object)", () => {
    expect(getErrorMessage("boom")).toBe("boom");
    expect(getErrorMessage(null)).toBe("null");
    expect(getErrorMessage(undefined)).toBe("undefined");
    expect(getErrorMessage(42)).toBe("42");
    expect(getErrorMessage({ code: "ERR_CUSTOM", message: "bad input" })).toBe("bad input");
    expect(isEnoentError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(true);
    expect(isEnoentError("ENOENT")).toBe(false);
    expect(isEnoentError(null)).toBe(false);

    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line));
    log.error("tool.error", `Tool failed: ${getErrorMessage("boom")}`, { tool: "test", error: "boom" });
    log.error("tool.error", `Tool failed: ${getErrorMessage(null)}`, { tool: "test", error: null });
    assert.strictEqual(lines.length, 2);
    expect(JSON.parse(lines[0]).message).toBe("Tool failed: boom");
    expect(JSON.parse(lines[1]).message).toBe("Tool failed: null");
  });

  it("redacts user home directory paths down to basenames", () => {
    const homeFile = path.join(os.homedir(), "Documents", "secret", "notes.md");
    const redactedHome = redactPaths(`Failed to open ${homeFile}`);
    expect(redactedHome).toBe("Failed to open notes.md");

    expect(redactPaths("Error at C:\\Users\\alice\\project\\transcript.jsonl")).toBe("Error at transcript.jsonl");
    expect(redactPaths("Error at /Users/bob/.gemini/data.db")).toBe("Error at data.db");
    expect(redactPaths("Error at /home/carol/app/report.md")).toBe("Error at report.md");
  });
});
