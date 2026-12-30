// Checks every file in prebuilds/ against native/checksums.txt, where the files for all platforms are recorded.
// Usage: bun scripts/checksums.ts [platform...]     (default: all. A missing file fails)
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLATFORMS } from "../src/platform.ts";
import { fail, root } from "./source.ts";

const record = join(root, "native", "checksums.txt");

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(join(root, file))).digest("hex");
}

/** The recorded checksum of each file, in the format of `sha256sum`. */
function recorded(): Map<string, string> {
  const lines = existsSync(record) ? readFileSync(record, "utf8").trim().split("\n") : [];
  return new Map(lines.map((line) => [line.slice(66), line.slice(0, 64)]));
}

export function matchesRecord(file: string): boolean {
  return recorded().get(file) === sha256(file);
}

export function recordChecksums(files: string[]): void {
  const all = recorded();
  for (const file of files) all.set(file, sha256(file));
  writeFileSync(record, [...all].sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, sum]) => `${sum}  ${file}\n`).join(""));
}

/** The files of a platform, from the repository's folder, with `/` everywhere. */
export function filesOf(platform: keyof typeof PLATFORMS): string[] {
  return Object.values(PLATFORMS[platform]).map((name) => `prebuilds/${platform}/${name}`);
}

export function isPlatform(name: string): name is keyof typeof PLATFORMS {
  return Object.hasOwn(PLATFORMS, name);
}

if (import.meta.main) {
  const given = process.argv.slice(2);
  let wrong = 0;
  for (const platform of given.length > 0 ? given : Object.keys(PLATFORMS)) {
    if (!isPlatform(platform)) fail(`${platform} is not one of ${Object.keys(PLATFORMS).join(", ")}`);
    for (const file of filesOf(platform)) {
      const result = !existsSync(join(root, file)) ? "MISSING" : matchesRecord(file) ? "ok" : "DIFFERENT";
      if (result !== "ok") wrong++;
      console.log(`${result.padEnd(9)} ${file}`);
    }
  }
  if (wrong > 0) process.exitCode = 1;
}
