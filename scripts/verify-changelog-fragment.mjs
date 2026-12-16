import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_BUMPS = new Set(["patch", "minor", "major"]);

export function listChangeFragments(changesDir) {
  if (!fs.existsSync(changesDir)) {
    return [];
  }
  return fs
    .readdirSync(changesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== ".gitkeep")
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export function parseChangeFragment(rawContent, filename) {
  const normalized = rawContent.replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!fmMatch) {
    throw new Error(`Invalid changelog fragment "${filename}": missing YAML frontmatter delimited by "---".`);
  }

  const frontmatter = fmMatch[1];
  const body = fmMatch[2].trim();

  const bumpMatches = [...frontmatter.matchAll(/^\s*bump\s*:\s*["']?([a-zA-Z0-9_-]+)["']?\s*$/gm)];
  if (bumpMatches.length !== 1) {
    throw new Error(
      `Invalid changelog fragment "${filename}": frontmatter must specify exactly one "bump: patch | minor | major" field.`
    );
  }

  const bump = bumpMatches[0][1].toLowerCase();
  if (!VALID_BUMPS.has(bump)) {
    throw new Error(
      `Invalid changelog fragment "${filename}": unsupported bump "${bump}" (expected "patch", "minor", or "major").`
    );
  }

  if (body.length === 0) {
    throw new Error(`Invalid changelog fragment "${filename}": summary body must not be empty.`);
  }

  return { filename, bump, body };
}

export function verifyChangeFragments(repoRoot = process.cwd()) {
  const changesDir = path.join(repoRoot, ".changes");
  const files = listChangeFragments(changesDir);
  const parsed = [];

  for (const filename of files) {
    const raw = fs.readFileSync(path.join(changesDir, filename), "utf8");
    parsed.push(parseChangeFragment(raw, filename));
  }

  return parsed;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const dirArgIdx = process.argv.indexOf("--dir");
    const repoRoot =
      dirArgIdx !== -1 && process.argv[dirArgIdx + 1] ? path.resolve(process.argv[dirArgIdx + 1]) : process.cwd();
    const fragments = verifyChangeFragments(repoRoot);
    console.log(`Verified ${fragments.length} changelog fragment(s).`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
