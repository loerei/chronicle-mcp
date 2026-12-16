import fs from "node:fs";
import path from "node:path";

const targets = ["dist", "coverage", "tsconfig.tsbuildinfo"];

for (const target of targets) {
  const fullPath = path.resolve(process.cwd(), target);
  fs.rmSync(fullPath, { recursive: true, force: true });
}
