// Fetches a release of the library's source, and checks its signature before anything reads it.
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** The release these bindings are made from. */
export const VERSION = "1.1.0";
export const root = resolve(import.meta.dir, "..");
// The minisign key from the library's install guide, "Release Files".
const PUBLIC_KEY = Buffer.from("RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV", "base64");

export function fail(message: string): never {
  throw new Error(message);
}

export function run(command: string[], cwd: string, env: Record<string, string> = {}): string {
  const result = Bun.spawnSync(command, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit" });
  if (!result.success) fail(`${command[0]} failed with code ${result.exitCode}`);
  return result.stdout.toString().trim();
}

async function download(url: string): Promise<Buffer> {
  console.error(`download ${url}`);
  const response = await fetch(url);
  if (!response.ok) fail(`${url}: HTTP ${response.status}`);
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
  if (!good) fail("SHA256SUMS does not carry a valid signature. Nothing was unpacked.");
}

/** A new empty folder under build/, removed once `use` is done. */
export async function withFolder<T>(name: string, use: (folder: string) => T | Promise<T>): Promise<T> {
  mkdirSync(join(root, "build"), { recursive: true });
  const folder = mkdtempSync(join(root, "build", `${name}-`));
  try {
    return await use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Checks the signature on a release's checksums. Returns how to download one of its files, checked against them. */
export async function openRelease(version: string): Promise<(file: string) => Promise<Buffer>> {
  const site = `https://release.files.ghostty.org/libghostty-vt/${version}/`;
  const sums = await download(`${site}SHA256SUMS`);
  checkSignature(sums, (await download(`${site}SHA256SUMS.minisig`)).toString());
  return async (file) => {
    const content = await download(site + file);
    const expected = sums.toString().split("\n").find((line) => line.endsWith(`  ${file}`))?.slice(0, 64);
    if (createHash("sha256").update(content).digest("hex") !== expected) fail(`${file} does not match its checksum`);
    return content;
  };
}

/** Downloads, checks, and unpacks the source into `folder`, with its dependencies if wanted. Returns the source's own folder. */
export async function fetchSource(version: string, folder: string, withDependencies = false): Promise<string> {
  const source = `libghostty-vt-${version}`;
  const get = await openRelease(version);
  for (const name of withDependencies ? [source, `${source}-deps`] : [source]) {
    const file = `${name}.tar.gz`;
    writeFileSync(join(folder, file), await get(file));
    run(["tar", "xzmf", file, "--no-same-owner"], folder);
  }
  console.error("signature and checksums good");
  return join(folder, source);
}

/** Gives `use` the source of a release: a version to download, or a folder that already has it. */
export function withSource<T>(release: string, use: (folder: string) => T | Promise<T>): Promise<T> {
  if (!/^\d+\.\d+\.\d+$/.test(release)) return Promise.resolve(use(resolve(release)));
  return withFolder("source", async (folder) => use(await fetchSource(release, folder)));
}
