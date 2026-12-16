import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyChangeFragments } from "./verify-changelog-fragment.mjs";

const BUMP_RANK = {
  patch: 1,
  minor: 2,
  major: 3,
};

export function computeNextSemVer(currentVersion, bumps) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(currentVersion.trim());
  if (!match) {
    throw new Error(`Invalid package.json version "${currentVersion}": expected strict SemVer X.Y.Z.`);
  }
  if (!Array.isArray(bumps) || bumps.length === 0) {
    throw new Error("At least one bump level is required to compute the next SemVer version.");
  }

  let maxBump = "patch";
  for (const b of bumps) {
    if (!BUMP_RANK[b]) {
      throw new Error(`Unsupported bump level "${b}".`);
    }
    if (BUMP_RANK[b] > BUMP_RANK[maxBump]) {
      maxBump = b;
    }
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (maxBump === "major") {
    return { nextVersion: `${major + 1}.0.0`, bump: maxBump };
  }
  if (maxBump === "minor") {
    return { nextVersion: `${major}.${minor + 1}.0`, bump: maxBump };
  }
  return { nextVersion: `${major}.${minor}.${patch + 1}`, bump: maxBump };
}

function formatFragmentLines(body) {
  const lines = body
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return [];
  }

  const formatted = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*[-*]\s+/.test(line)) {
      formatted.push(line.replace(/^\s*\*\s+/, "- "));
    } else if (i === 0) {
      formatted.push(`- ${line}`);
    } else {
      formatted.push(`  ${line}`);
    }
  }
  return formatted;
}

export function buildReleaseSection(nextVersion, fragments, dateStr = new Date().toISOString().slice(0, 10)) {
  const entryLines = fragments.flatMap((frag) => formatFragmentLines(frag.body));
  return `## [${nextVersion}] - ${dateStr}\n\n${entryLines.join("\n")}\n`;
}

export function prependChangelogSection(existingChangelog, releaseSection) {
  const normalized = (existingChangelog || "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    return `# Changelog\n\nAll notable changes to this project will be documented in this file.\n\n${releaseSection}`;
  }

  const firstReleaseIdx = normalized.search(/^## \[/m);
  if (firstReleaseIdx !== -1) {
    const header = normalized.slice(0, firstReleaseIdx).trimEnd();
    const rest = normalized.slice(firstReleaseIdx).trimStart();
    return `${header}\n\n${releaseSection}\n${rest}`;
  }

  return `${normalized.trimEnd()}\n\n${releaseSection}`;
}

export function runReleaseBump({ repoRoot = process.cwd(), dryRun = false, dateStr } = {}) {
  const fragments = verifyChangeFragments(repoRoot);
  if (fragments.length === 0) {
    throw new Error("No changelog fragments found in .changes/. Add at least one .changes/<slug>.md file before bumping.");
  }

  const pkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`package.json not found at ${pkgPath}.`);
  }

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const currentVersion = pkg.version;
  const { nextVersion, bump } = computeNextSemVer(
    currentVersion,
    fragments.map((f) => f.bump)
  );

  const releaseSection = buildReleaseSection(nextVersion, fragments, dateStr);
  const changelogPath = path.join(repoRoot, "CHANGELOG.md");
  const existingChangelog = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, "utf8") : "";
  const updatedChangelog = prependChangelogSection(existingChangelog, releaseSection);

  if (!dryRun) {
    pkg.version = nextVersion;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    fs.writeFileSync(changelogPath, updatedChangelog, "utf8");

    const changesDir = path.join(repoRoot, ".changes");
    for (const frag of fragments) {
      fs.unlinkSync(path.join(changesDir, frag.filename));
    }
  }

  return {
    currentVersion,
    nextVersion,
    bump,
    consumedFiles: fragments.map((f) => f.filename),
    releaseSection,
    dryRun,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const dryRun = process.argv.includes("--dry-run");
    const dirArgIdx = process.argv.indexOf("--dir");
    const repoRoot =
      dirArgIdx !== -1 && process.argv[dirArgIdx + 1] ? path.resolve(process.argv[dirArgIdx + 1]) : process.cwd();
    const result = runReleaseBump({ repoRoot, dryRun });

    if (dryRun) {
      console.log(`[dry-run] Would bump ${result.currentVersion} -> ${result.nextVersion} (${result.bump})`);
      console.log(`[dry-run] Would consume ${result.consumedFiles.length} fragment(s): ${result.consumedFiles.join(", ")}`);
      console.log("\nPreview CHANGELOG section:\n");
      console.log(result.releaseSection.trimEnd());
    } else {
      console.log(`Bumped version ${result.currentVersion} -> ${result.nextVersion} (${result.bump})`);
      console.log(`Consumed ${result.consumedFiles.length} fragment(s): ${result.consumedFiles.join(", ")}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
