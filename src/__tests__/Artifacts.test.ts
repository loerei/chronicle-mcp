import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_ARTIFACT_LINE_BYTES,
  DEFAULT_MAX_INLINE_ARTIFACT_BYTES,
  readSessionArtifacts,
  validateArtifactFilename,
  validateArtifactRelativePath,
} from "../artifacts.js";
import type { AppConfig } from "../config.js";
import { SqliteHistoryStore } from "../db.js";

function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir" | "junction" = "file"): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

function makeConfig(exportDir: string, dbPath: string): AppConfig {
  return {
    autoSync: false,
    autoSyncCooldownMs: 60_000,
    dbPath,
    forceFullSync: false,
    disableStatCache: false,
    exportDir,
    enableGuideTool: false,
  };
}

describe("Artifacts Reader Tests", () => {
  let tmpDir: string;
  let brainDir: string;
  let sessionDir: string;
  let exportDir: string;
  let store: SqliteHistoryStore;
  const sessionId = "sess-art-1";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-artifacts-"));
    brainDir = path.join(tmpDir, "brain");
    sessionDir = path.join(brainDir, sessionId);
    exportDir = path.join(tmpDir, "exports");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(exportDir, { recursive: true });
    store = new SqliteHistoryStore(":memory:");
    store.saveSession(
      {
        id: sessionId,
        adapter: "antigravity",
        title: "Artifacts Test",
        firstPrompt: "hi",
        createdAt: 1000,
        lastActiveAt: 2000,
        artifacts: [],
      },
      [],
      [],
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      store.close();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates single-segment filenames and relative paths strictly", () => {
    expect(validateArtifactFilename("plan.md")).toEqual({ ok: true, filename: "plan.md" });
    for (const bad of [
      "",
      "plan\0.md",
      "plan\n.md",
      "sub/plan.md",
      "sub\\plan.md",
      "..",
      ".",
      "report.txt:stream.md",
      "CON.md",
      "CON .md",
      "NUL.md",
      "trailing.md.",
      "trailing.md ",
      "notes.txt",
    ]) {
      expect(validateArtifactFilename(bad).ok).toBe(false);
    }

    expect(validateArtifactRelativePath("sub/plan.md")).toEqual({ ok: true, filename: "sub/plan.md" });
    for (const bad of [
      "",
      "sub/report\0.md",
      "sub/report\n.md",
      "/abs/plan.md",
      "\\abs\\plan.md",
      "sub/../plan.md",
      "sub/report.txt:stream.md",
      "sub:stream/report.md",
      "CON.md",
      "CON .md",
      "sub/NUL.md",
      "sub/notes.txt",
    ]) {
      const res = validateArtifactRelativePath(bad);
      expect(res.ok).toBe(false);
    }
  });

  it("merges DB descriptors with live disk .md files and supports overview without reading file bodies", async () => {
    fs.writeFileSync(path.join(sessionDir, "db_and_disk.md"), "line1\nline2", "utf-8"); // no trailing newline
    fs.writeFileSync(path.join(sessionDir, "disk_only.md"), "# Title\nbody\n", "utf-8");
    store.saveSession(
      {
        id: sessionId,
        adapter: "antigravity",
        title: "Artifacts Test",
        firstPrompt: "hi",
        createdAt: 1000,
        lastActiveAt: 2000,
        artifacts: ["db_and_disk.md", "missing_db.md"],
      },
      [],
      [],
    );

    const res = await readSessionArtifacts({ sessionId, mode: "overview", brainBaseDir: brainDir }, { store });
    expect(res.isError).not.toBe(true);
    const byName = new Map(res.items.map((i) => [i.filename, i]));
    expect(byName.get("db_and_disk.md")?.source).toBe("db+disk");
    expect(byName.get("db_and_disk.md")?.lineCount).toBe(2); // no trailing newline counted accurately
    expect(byName.get("disk_only.md")?.source).toBe("disk");
    expect(byName.get("disk_only.md")?.lineCount).toBe(2);
    expect(byName.get("missing_db.md")?.status).toBe("missing");
    expect(res.text).not.toContain("line1");
    expect(res.text).not.toContain(os.homedir());
  });

  it("supports spaces/# pathToFileURL encoding and valid multi-segment DB descriptors while blocking malicious DB paths before lstat/open", async () => {
    const subDir = path.join(sessionDir, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "plan.md"), "# Nested Plan\n", "utf-8");
    fs.writeFileSync(path.join(sessionDir, "my #plan.md"), "# Special\n", "utf-8");

    const badNames = [
      "sub/report.txt:stream.md",
      "sub:stream/report.md",
      "sub/report\0.md",
      "sub/report\n.md",
      "CON.md",
      "CON .md",
      "sub/NUL.md",
    ];
    store.saveSession(
      {
        id: sessionId,
        adapter: "antigravity",
        title: "Artifacts Test",
        firstPrompt: "hi",
        createdAt: 1000,
        lastActiveAt: 2000,
        artifacts: ["sub/plan.md", ...badNames],
      },
      [],
      [],
    );

    const lstatSpy = vi.spyOn(fs, "lstatSync");
    const openSpy = vi.spyOn(fs, "openSync");
    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });

    const res = await readSessionArtifacts(
      { sessionId, mode: "read", brainBaseDir: brainDir },
      { store, tool: "inspect_session" },
    );
    expect(res.text).toContain("Nested Plan");
    expect(res.text).toContain("my%20%23plan.md");
    expect(res.text).not.toContain("file:////");

    for (const bad of badNames) {
      expect(lstatSpy.mock.calls.some(([p]) => String(p).includes(bad.split("\0")[0].split("\n")[0]))).toBe(false);
      expect(openSpy.mock.calls.some(([p]) => String(p).includes(bad.split("\0")[0].split("\n")[0]))).toBe(false);
    }

    expect(stderrLines.length).toBeGreaterThan(0);
    expect(stderrLines.every((l) => !l.includes("get_session_artifacts"))).toBe(true);
    expect(stderrLines.some((l) => l.includes('"tool":"inspect_session"'))).toBe(true);
  });

  it("enforces exact 512 KB vs 512 KB + 1 refusal boundary, whitespace matchText refusal, and streaming zero readFileSync", async () => {
    const exactFile = path.join(sessionDir, "exact.md");
    const overFile = path.join(sessionDir, "over.md");
    fs.writeFileSync(exactFile, "a".repeat(DEFAULT_MAX_INLINE_ARTIFACT_BYTES), "utf-8");
    const overLines = Array.from({ length: 6000 }, (_, i) => `Line ${i + 1}: ${"x".repeat(90)}`).join("\n");
    const overBuf = `${overLines}\nEND_SENTINEL_PAST_512KB`;
    expect(Buffer.byteLength(overBuf, "utf-8")).toBeGreaterThan(DEFAULT_MAX_INLINE_ARTIFACT_BYTES);
    fs.writeFileSync(overFile, overBuf, "utf-8");

    const readFileSpy = vi.spyOn(fs, "readFileSync");

    // Exact 512 KB accepted inline
    const exactRes = await readSessionArtifacts(
      { sessionId, artifactName: "exact.md", mode: "read", brainBaseDir: brainDir },
      { store },
    );
    expect(exactRes.isError).not.toBe(true);

    // 512 KB + 1 refused for unbounded modes (including maxTotalChars: 0|null, startLine-only, whitespace matchText)
    for (const opts of [{}, { maxTotalChars: 0 }, { maxTotalChars: null }, { startLine: 1 }, { matchText: "   " }]) {
      const refRes = await readSessionArtifacts(
        { sessionId, artifactName: "over.md", mode: "read", brainBaseDir: brainDir, ...opts },
        { store },
      );
      expect(refRes.isError).toBe(true);
      expect(refRes.text).toContain("startLine/endLine");
      expect(refRes.text).toContain("headingsOnly");
      expect(refRes.text).toContain("matchText");
      expect(refRes.text).toContain("maxTotalChars");
      expect(refRes.text).toContain("output");
    }

    // Streamed overview & startLine/endLine on >512 KB file never calls readFileSync on over.md
    const ovRes = await readSessionArtifacts(
      { sessionId, artifactName: "over.md", mode: "overview", brainBaseDir: brainDir },
      { store },
    );
    expect(ovRes.items[0].lineCount).toBe(6001);

    const sliceRes = await readSessionArtifacts(
      { sessionId, artifactName: "over.md", mode: "read", startLine: 10, endLine: 10, brainBaseDir: brainDir },
      { store },
    );
    expect(sliceRes.isError).not.toBe(true);
    expect(sliceRes.text).toContain("Line 10:");
    expect(sliceRes.text).not.toContain("Line 11:");

    // Output export exempts >512 KB artifact from maxInlineBytes and preserves trailing sentinel
    const outPath = path.join(exportDir, "full_over.md");
    const outRes = await readSessionArtifacts(
      {
        sessionId,
        artifactName: "over.md",
        mode: "read",
        output: outPath,
        brainBaseDir: brainDir,
        config: makeConfig(exportDir, path.join(tmpDir, "db", "history.db")),
      },
      { store },
    );
    expect(outRes.isError).not.toBe(true);
    expect(outRes.warnings.some((w) => w.code === "FIELD_TRUNCATED")).toBe(false);
    expect(readFileSpy.mock.calls.filter(([p]) => String(p) === overFile)).toHaveLength(0);
    const exported = fs.readFileSync(outPath, "utf-8");
    expect(exported).toContain("END_SENTINEL_PAST_512KB");
  });

  it("handles literal matchText (ReDoS-safe), headingsOnly, maxLineBytes UTF-8/CRLF boundaries, and single-line oversized truncation", async () => {
    const file = path.join(sessionDir, "scan.md");
    const content = [
      "# Main Heading",
      `${"a".repeat(30)}!`,
      "pattern (a+)+$ and [unclosed literal",
      "## Sub Heading",
      `${"z".repeat(DEFAULT_MAX_ARTIFACT_LINE_BYTES + 100)}`,
    ].join("\n");
    fs.writeFileSync(file, content, "utf-8");

    // ReDoS negative test
    const redosRes = await readSessionArtifacts(
      { sessionId, artifactName: "scan.md", mode: "read", matchText: "(a+)+$NO_MATCH", brainBaseDir: brainDir },
      { store },
    );
    expect(redosRes.text).toContain("No lines matching");

    // Literal positive tests (case-insensitive)
    const lit1 = await readSessionArtifacts(
      { sessionId, artifactName: "scan.md", mode: "read", matchText: "(A+)+$", brainBaseDir: brainDir },
      { store },
    );
    expect(lit1.text).toContain("L3: pattern (a+)+$");

    const lit2 = await readSessionArtifacts(
      { sessionId, artifactName: "scan.md", mode: "read", matchText: "[UNCLOSED", brainBaseDir: brainDir },
      { store },
    );
    expect(lit2.text).toContain("L3: pattern (a+)+$ and [unclosed literal");

    // headingsOnly
    const headRes = await readSessionArtifacts(
      { sessionId, artifactName: "scan.md", mode: "read", headingsOnly: true, brainBaseDir: brainDir },
      { store },
    );
    expect(headRes.text).toContain("L1: # Main Heading");
    expect(headRes.text).toContain("L4: ## Sub Heading");

    // Single-line oversized payload (>512 KB with zero newlines) is bounded by maxLineBytes and destroys stream
    const oneLineFile = path.join(sessionDir, "oneline.md");
    fs.writeFileSync(oneLineFile, "q".repeat(DEFAULT_MAX_INLINE_ARTIFACT_BYTES + 2048), "utf-8");
    const createdStreams: fs.ReadStream[] = [];
    const origCreateReadStream = fs.createReadStream.bind(fs);
    const createSpy = vi.spyOn(fs, "createReadStream").mockImplementation((...args) => {
      const s = origCreateReadStream(...args);
      createdStreams.push(s);
      return s;
    });
    const oneLineRes = await readSessionArtifacts(
      {
        sessionId,
        artifactName: "oneline.md",
        mode: "read",
        startLine: 1,
        endLine: 1,
        maxLineBytes: 128,
        brainBaseDir: brainDir,
      },
      { store },
    );
    expect(oneLineRes.warnings.some((w) => w.code === "FIELD_TRUNCATED")).toBe(true);
    expect(oneLineRes.text).toContain("q".repeat(128));
    expect(oneLineRes.text).not.toContain("q".repeat(129));
    expect(createdStreams.length).toBeGreaterThan(0);
    expect(createdStreams.every((s) => s.destroyed)).toBe(true);
    createSpy.mockRestore();

    // Cross-chunk CRLF, truncated line preserving trailing \r, and maxLineBytes: 2 on 4-byte emoji
    const utf8File = path.join(sessionDir, "utf8.md");
    fs.writeFileSync(utf8File, `${"x".repeat(64 * 1024 - 1)}\r\nabcd\rX\n😀tail\n`, "utf-8");
    const crlfRes = await readSessionArtifacts(
      { sessionId, artifactName: "utf8.md", mode: "read", startLine: 1, endLine: 1, brainBaseDir: brainDir },
      { store },
    );
    expect(crlfRes.text).not.toContain("\r");

    const truncCrRes = await readSessionArtifacts(
      {
        sessionId,
        artifactName: "utf8.md",
        mode: "read",
        startLine: 2,
        endLine: 2,
        maxLineBytes: 5,
        brainBaseDir: brainDir,
      },
      { store },
    );
    expect(truncCrRes.text).toContain("abcd\r");
    expect(truncCrRes.warnings.some((w) => w.code === "FIELD_TRUNCATED")).toBe(true);

    const emojiRes = await readSessionArtifacts(
      {
        sessionId,
        artifactName: "utf8.md",
        mode: "read",
        startLine: 3,
        endLine: 3,
        maxLineBytes: 2,
        brainBaseDir: brainDir,
      },
      { store },
    );
    expect(emojiRes.text).not.toContain("\uFFFD");
    expect(emojiRes.warnings.some((w) => w.code === "FIELD_TRUNCATED")).toBe(true);

    // Custom maxInlineBytes UTF-8 byte ceiling (4-byte emojis trigger byte cap before UTF-16 code unit cap)
    const emojiCapFile = path.join(sessionDir, "emojicap.md");
    const emojiLines = Array.from({ length: 100 }, () => "😀".repeat(10)).join("\n"); // 40 bytes/line vs 20 UTF-16 units/line
    fs.writeFileSync(emojiCapFile, emojiLines, "utf-8");
    const capRes = await readSessionArtifacts(
      {
        sessionId,
        artifactName: "emojicap.md",
        mode: "read",
        endLine: 100,
        maxInlineBytes: 1024,
        brainBaseDir: brainDir,
      },
      { store },
    );
    expect(capRes.nextLine).toBeDefined();
    expect(capRes.nextLine).toBeLessThan(30);
    expect(capRes.warnings.some((w) => w.code === "FIELD_TRUNCATED")).toBe(true);
  });

  it("validates numeric bounds up front with RangeError", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        readSessionArtifacts({ sessionId, maxLineBytes: bad, brainBaseDir: brainDir }, { store }),
      ).rejects.toThrow(/maxLineBytes/);
      await expect(
        readSessionArtifacts({ sessionId, maxInlineBytes: bad, brainBaseDir: brainDir }, { store }),
      ).rejects.toThrow(/maxInlineBytes/);
      await expect(
        readSessionArtifacts({ sessionId, startLine: bad, brainBaseDir: brainDir }, { store }),
      ).rejects.toThrow(/startLine/);
      await expect(
        readSessionArtifacts({ sessionId, endLine: bad, brainBaseDir: brainDir }, { store }),
      ).rejects.toThrow(/endLine/);
    }
    await expect(
      readSessionArtifacts({ sessionId, startLine: 20, endLine: 10, brainBaseDir: brainDir }, { store }),
    ).rejects.toThrow(RangeError);
  });

  it("blocks symlinks, non-regular files, ELOOP, and closes fd if createReadStream throws synchronously", async () => {
    const validFile = path.join(sessionDir, "valid.md");
    fs.writeFileSync(validFile, "# Ok\n", "utf-8");

    // Non-regular file rejection
    const realLstat = fs.lstatSync;
    const lstatSpy = vi.spyOn(fs, "lstatSync").mockImplementation((p, ...rest) => {
      if (String(p) === validFile) {
        return { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => false } as fs.Stats;
      }
      return realLstat(p, ...(rest as []));
    });
    const nonRegRes = await readSessionArtifacts(
      { sessionId, artifactName: "valid.md", brainBaseDir: brainDir },
      { store },
    );
    expect(nonRegRes.items[0].status).toBe("blocked");
    lstatSpy.mockRestore();

    // ELOOP mapped to security.symlink_blocked
    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });
    const eloopErr = Object.assign(new Error("ELOOP"), { code: "ELOOP" });
    vi.spyOn(fs, "openSync").mockImplementationOnce(() => {
      throw eloopErr;
    });
    const eloopRes = await readSessionArtifacts(
      { sessionId, artifactName: "valid.md", brainBaseDir: brainDir },
      { store },
    );
    expect(eloopRes.items[0].status).toBe("blocked");
    expect(stderrLines.some((l) => l.includes("security.symlink_blocked"))).toBe(true);

    // Synchronous createReadStream throw closes fd without leaking
    const closeSpy = vi.spyOn(fs, "closeSync");
    vi.spyOn(fs, "createReadStream").mockImplementationOnce(() => {
      throw new Error("boom in createReadStream");
    });
    const leakRes = await readSessionArtifacts(
      { sessionId, artifactName: "valid.md", brainBaseDir: brainDir },
      { store },
    );
    expect(leakRes.items[0].status).toBe("error");
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Intermediate directory symlink rejection (if OS permits creating symlinks)
    const outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.md"), "TOP_SECRET_BODY_PAYLOAD", "utf-8");
    const linkDir = path.join(sessionDir, "linked_sub");
    if (tryCreateSymlink(outsideDir, linkDir, "dir")) {
      store.saveSession(
        {
          id: sessionId,
          adapter: "antigravity",
          title: "Artifacts Test",
          firstPrompt: "hi",
          createdAt: 1000,
          lastActiveAt: 2000,
          artifacts: ["linked_sub/secret.md"],
        },
        [],
        [],
      );
      const symRes = await readSessionArtifacts(
        { sessionId, artifactName: "linked_sub/secret.md", brainBaseDir: brainDir },
        { store },
      );
      expect(symRes.items[0].status).toBe("blocked");
      expect(symRes.text).not.toContain("TOP_SECRET_BODY_PAYLOAD");
    }
  });
});
