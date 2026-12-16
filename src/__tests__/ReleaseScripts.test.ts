import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";

const REPO_ROOT = process.cwd();
const RELEASE_BUMP_SCRIPT = path.resolve(REPO_ROOT, "scripts", "release-bump.mjs");
const VERIFY_SCRIPT = path.resolve(REPO_ROOT, "scripts", "verify-changelog-fragment.mjs");

function runNodeScript(scriptPath: string, args: string[], cwd: string) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
  });
}

describe("Release and Changelog Fragment Scripts", () => {
  let tempDir: string;
  let changesDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicle-release-scripts-test-"));
    changesDir = path.join(tempDir, ".changes");
    fs.mkdirSync(changesDir, { recursive: true });
    fs.writeFileSync(path.join(changesDir, ".gitkeep"), "", "utf8");
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      `${JSON.stringify({ name: "chronicle-mcp", version: "1.2.3" }, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempDir, "CHANGELOG.md"),
      "# Changelog\n\nAll notable changes.\n\n## [1.2.3] - 2026-01-01\n\n- Previous release.\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("verify-changelog-fragment.mjs succeeds with zero fragments and with valid fragments", () => {
    const emptyRes = runNodeScript(VERIFY_SCRIPT, [], tempDir);
    assert.strictEqual(emptyRes.status, 0, emptyRes.stderr);
    assert.ok(emptyRes.stdout.includes("Verified 0 changelog fragment(s)."));

    fs.writeFileSync(
      path.join(changesDir, "fix-bug.md"),
      "---\nbump: patch\n---\nFix path containment check on POSIX.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(changesDir, "add-harness.md"),
      "---\nbump: minor\n---\nAdd InMemoryTransport MCP protocol contract tests.\n",
      "utf8",
    );

    const validRes = runNodeScript(VERIFY_SCRIPT, [], tempDir);
    assert.strictEqual(validRes.status, 0, validRes.stderr);
    assert.ok(validRes.stdout.includes("Verified 2 changelog fragment(s)."));
  });

  it("verify-changelog-fragment.mjs exits 1 on missing frontmatter, invalid bump, or empty body", () => {
    fs.writeFileSync(path.join(changesDir, "no-fm.md"), "Just a body without frontmatter.\n", "utf8");
    const noFmRes = runNodeScript(VERIFY_SCRIPT, [], tempDir);
    assert.strictEqual(noFmRes.status, 1);
    assert.ok(noFmRes.stderr.includes("missing YAML frontmatter"));
    fs.unlinkSync(path.join(changesDir, "no-fm.md"));

    fs.writeFileSync(path.join(changesDir, "bad-bump.md"), "---\nbump: huge\n---\nSummary text.\n", "utf8");
    const badBumpRes = runNodeScript(VERIFY_SCRIPT, [], tempDir);
    assert.strictEqual(badBumpRes.status, 1);
    assert.ok(badBumpRes.stderr.includes('unsupported bump "huge"'));
    fs.unlinkSync(path.join(changesDir, "bad-bump.md"));

    fs.writeFileSync(path.join(changesDir, "empty-body.md"), "---\nbump: patch\n---\n   \n", "utf8");
    const emptyBodyRes = runNodeScript(VERIFY_SCRIPT, [], tempDir);
    assert.strictEqual(emptyBodyRes.status, 1);
    assert.ok(emptyBodyRes.stderr.includes("summary body must not be empty"));
  });

  it("release-bump.mjs exits 1 when zero fragments exist or frontmatter is invalid without mutating files", () => {
    const origPkg = fs.readFileSync(path.join(tempDir, "package.json"), "utf8");
    const origChangelog = fs.readFileSync(path.join(tempDir, "CHANGELOG.md"), "utf8");

    const zeroRes = runNodeScript(RELEASE_BUMP_SCRIPT, [], tempDir);
    assert.strictEqual(zeroRes.status, 1);
    assert.ok(zeroRes.stderr.includes("No changelog fragments found"));

    fs.writeFileSync(path.join(changesDir, "invalid.md"), "---\nbump: invalid\n---\nBroken entry.\n", "utf8");
    const invalidRes = runNodeScript(RELEASE_BUMP_SCRIPT, [], tempDir);
    assert.strictEqual(invalidRes.status, 1);

    assert.strictEqual(fs.readFileSync(path.join(tempDir, "package.json"), "utf8"), origPkg);
    assert.strictEqual(fs.readFileSync(path.join(tempDir, "CHANGELOG.md"), "utf8"), origChangelog);
  });

  it("release-bump.mjs computes patch bump, prepends CHANGELOG.md, updates package.json, and deletes consumed fragments", () => {
    fs.writeFileSync(
      path.join(changesDir, "fix-wal.md"),
      "---\nbump: patch\n---\nUse in-memory SQLite store for unit tests.\n",
      "utf8",
    );

    const res = runNodeScript(RELEASE_BUMP_SCRIPT, [], tempDir);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes("1.2.3 -> 1.2.4 (patch)"));

    const updatedPkg = JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")) as { version: string };
    assert.strictEqual(updatedPkg.version, "1.2.4");

    const updatedChangelog = fs.readFileSync(path.join(tempDir, "CHANGELOG.md"), "utf8");
    const idxNew = updatedChangelog.indexOf("## [1.2.4]");
    const idxOld = updatedChangelog.indexOf("## [1.2.3]");
    assert.ok(idxNew !== -1 && idxOld !== -1 && idxNew < idxOld, "New release section must precede previous release");
    assert.ok(updatedChangelog.includes("- Use in-memory SQLite store for unit tests."));

    assert.strictEqual(fs.existsSync(path.join(changesDir, "fix-wal.md")), false);
    assert.strictEqual(fs.existsSync(path.join(changesDir, ".gitkeep")), true);
  });

  it("release-bump.mjs enforces SemVer max precedence (major > minor > patch)", () => {
    // minor overrides patch: 1.2.3 -> 1.3.0
    fs.writeFileSync(path.join(changesDir, "a-patch.md"), "---\nbump: patch\n---\nPatch fix.\n", "utf8");
    fs.writeFileSync(path.join(changesDir, "b-minor.md"), "---\nbump: minor\n---\nMinor feature.\n", "utf8");

    const minorRes = runNodeScript(RELEASE_BUMP_SCRIPT, [], tempDir);
    assert.strictEqual(minorRes.status, 0, minorRes.stderr);
    assert.strictEqual(
      (JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")) as { version: string }).version,
      "1.3.0",
    );

    // major overrides minor and patch: 1.3.0 -> 2.0.0
    fs.writeFileSync(path.join(changesDir, "c-patch.md"), "---\nbump: patch\n---\nSmall tweak.\n", "utf8");
    fs.writeFileSync(path.join(changesDir, "d-minor.md"), "---\nbump: minor\n---\nNew API.\n", "utf8");
    fs.writeFileSync(path.join(changesDir, "e-major.md"), "---\nbump: major\n---\nBreaking protocol change.\n", "utf8");

    const majorRes = runNodeScript(RELEASE_BUMP_SCRIPT, [], tempDir);
    assert.strictEqual(majorRes.status, 0, majorRes.stderr);
    assert.strictEqual(
      (JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")) as { version: string }).version,
      "2.0.0",
    );
  });

  it("release-bump.mjs --dry-run previews next version without mutating package.json, CHANGELOG.md, or fragments", () => {
    const fragPath = path.join(changesDir, "preview-feature.md");
    fs.writeFileSync(fragPath, "---\nbump: minor\n---\nAdd Vitest V8 coverage reporting.\n", "utf8");

    const origPkg = fs.readFileSync(path.join(tempDir, "package.json"), "utf8");
    const origChangelog = fs.readFileSync(path.join(tempDir, "CHANGELOG.md"), "utf8");

    const dryRes = runNodeScript(RELEASE_BUMP_SCRIPT, ["--dry-run"], tempDir);
    assert.strictEqual(dryRes.status, 0, dryRes.stderr);
    assert.ok(dryRes.stdout.includes("[dry-run] Would bump 1.2.3 -> 1.3.0 (minor)"));
    assert.ok(dryRes.stdout.includes("- Add Vitest V8 coverage reporting."));

    assert.strictEqual(fs.readFileSync(path.join(tempDir, "package.json"), "utf8"), origPkg);
    assert.strictEqual(fs.readFileSync(path.join(tempDir, "CHANGELOG.md"), "utf8"), origChangelog);
    assert.strictEqual(fs.existsSync(fragPath), true);
  });
});
