// Builds libghostty-vt for Linux x64 from its signed release source, into prebuilds/linux-x64/.
// Usage: bun scripts/build-library.ts [path to zig 0.17]     (default: zig on PATH)
import { createHash, createPublicKey, verify } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const VERSION = "1.1.0";
const SITE = `https://release.files.ghostty.org/libghostty-vt/${VERSION}/`;
// The minisign key from the library's install guide, "Release Files".
const PUBLIC_KEY = Buffer.from("RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV", "base64");
const SOURCE = `libghostty-vt-${VERSION}`;

function fail(message: string): never {
  throw new Error(message);
}

async function download(name: string): Promise<Buffer> {
  console.log(`download ${name}`);
  const response = await fetch(SITE + name);
  if (!response.ok) fail(`${SITE}${name}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Checks a minisign signature made with the "ED" (BLAKE2b, then Ed25519) algorithm. */
function checkSignature(content: Buffer, minisig: string): void {
  const lines = minisig.split("\n");
  const signature = Buffer.from(lines[1] ?? "", "base64");
  const comment = (lines[2] ?? "").replace(/^trusted comment: /, "");
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), PUBLIC_KEY.subarray(10)]);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  const digest = createHash("blake2b512").update(content).digest();
  const good =
    signature.length === 74 &&
    signature.toString("latin1", 0, 2) === "ED" &&
    signature.subarray(2, 10).equals(PUBLIC_KEY.subarray(2, 10)) &&
    verify(null, digest, key, signature.subarray(10)) &&
    verify(null, Buffer.concat([signature.subarray(10), Buffer.from(comment)]), key, Buffer.from(lines[3] ?? "", "base64"));
  if (!good) fail("SHA256SUMS does not carry a valid signature. Nothing was built.");
}

function run(command: string[], cwd: string, env: Record<string, string> = {}): string {
  const result = Bun.spawnSync(command, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit" });
  if (!result.success) fail(`${command[0]} failed with code ${result.exitCode}`);
  return result.stdout.toString().trim();
}

if (process.platform !== "linux" || process.arch !== "x64") fail("only Linux x64 is supported so far");
const given = process.argv[2];
const zig = given === undefined ? Bun.which("zig") : resolve(given);
if (zig === null) fail("Zig 0.17 is needed. Put zig on PATH, or give its path. https://ziglang.org/download/");
const root = resolve(import.meta.dir, "..");
const zigVersion = run([zig, "version"], root);
if (!zigVersion.startsWith("0.17.")) fail(`Zig 0.17 is needed, and ${zig} is ${zigVersion}`);

const sums = await download("SHA256SUMS");
checkSignature(sums, (await download("SHA256SUMS.minisig")).toString());
console.log("signature good");

mkdirSync(join(root, "build"), { recursive: true });
const work = mkdtempSync(join(root, "build", "library-"));
try {
  for (const name of [SOURCE, `${SOURCE}-deps`]) {
    const file = `${name}.tar.gz`;
    const content = await download(file);
    const expected = sums.toString().split("\n").find((line) => line.endsWith(`  ${file}`))?.slice(0, 64);
    if (createHash("sha256").update(content).digest("hex") !== expected) fail(`${file} does not match its checksum`);
    writeFileSync(join(work, file), content);
    run(["tar", "xzmf", file, "--no-same-owner"], work);
  }
  console.log("checksums good, building (about 3 minutes)");
  const out = join(work, "out");
  run(
    [zig, "build", "-Doptimize=ReleaseFast", "-Dtarget=x86_64-linux-gnu.2.17", "-Dcpu=baseline", "-Dstrip=true",
      "-j16", "--system", join(work, `${SOURCE}-deps`), "--cache-dir", join(work, "cache"), "-p", out],
    join(work, SOURCE),
    { ZIG_GLOBAL_CACHE_DIR: join(work, "global-cache") },
  );
  const target = join(root, "prebuilds", "linux-x64");
  mkdirSync(target, { recursive: true });
  // Renamed into place, so a program that has the old file loaded keeps it intact.
  copyFileSync(join(out, "lib", `libghostty-vt.so.${VERSION}`), join(target, "new.so"));
  renameSync(join(target, "new.so"), join(target, "libghostty-vt.so"));
  const built = readFileSync(join(target, "libghostty-vt.so"));
  console.log(`built ${join(target, "libghostty-vt.so")} (${built.length} bytes)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
