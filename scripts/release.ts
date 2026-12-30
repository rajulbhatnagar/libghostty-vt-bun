// The release workflow's own steps. It uploads the nine packages to npm as staged releases, which nobody can install until
// the owner approves them there. It never approves one and never publishes. See docs/RELEASING.md.
// Uses nothing but Node, so that the job with the right to upload needs no other program and installs nothing.
// Usage: node scripts/release.ts check                                  the pushed tag and its commit may be released
//        bun scripts/release.ts tested <packages> <folder> <platform>   records which files the tests ran with
//        node scripts/release.ts upload <packages> <tested> <uploaded>  uploads exactly those files
//        bun scripts/release.ts public <version>                        which of the nine can be installed from npm
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { packageOf, PLATFORMS } from "../src/platform.ts";

export const REGISTRY = "https://registry.npmjs.org/";
const MAIN = "libghostty-vt-bun";
const platforms = Object.keys(PLATFORMS);
/** In the order of upload and approval. The main package is last: before that, nobody can install it without the others. */
export const NAMES = [...platforms.map(packageOf), MAIN];

/** The reason why nothing is released, without a stack trace. */
export class Refusal extends Error {}
function refuse(reason: string): never {
  throw new Refusal(reason);
}

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  optionalDependencies?: Record<string, string>;
}

function checkManifest(tag: string, { name, version, private: hidden }: Manifest): void {
  if (hidden) refuse(`${name} still has "private": true, so nothing is released yet. The pull request that sets the version removes it.`);
  if (!/^\d+\.\d+\.\d+$/.test(version)) refuse(`${name} has the version ${version}. Only versions like 1.2.3 are released: npm would give any other to everybody as the latest.`);
  if (tag !== `v${version}`) refuse(`the tag is ${tag}, and the version of ${name} is ${version}. The tag has to be v${version}.`);
}

/** Before anything is built: whether the tag fits package.json, and its commit is on main. */
export function checkTag(folder: string, tag: string, commit: string): void {
  checkManifest(tag, JSON.parse(readFileSync(join(folder, "package.json"), "utf8")));
  const git = spawnSync("git", ["merge-base", "--is-ancestor", commit, "refs/remotes/origin/main"], { cwd: folder, encoding: "utf8" });
  if (git.status === 1) refuse(`the commit ${commit} is not on main. Merge it first, and tag the commit on main.`);
  if (git.status !== 0) refuse(`git cannot tell whether ${commit} is on main: ${(git.stderr || String(git.error)).trim()}`);
}

const hash = (content: Buffer, algorithm: string, encoding: "hex" | "base64"): string => createHash(algorithm).update(content).digest(encoding);
const packageFiles = (folder: string): string[] => (existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith(".tgz")).sort() : []);
const sums = (folder: string): string => packageFiles(folder).map((file) => `${hash(readFileSync(join(folder, file)), "sha256", "hex")}  ${file}\n`).join("");

/** After all tests of a platform have passed: which package files they ran with. A release needs this from every platform. */
export function recordTested(packages: string, folder: string, platform: string): void {
  if (!platforms.includes(platform)) refuse(`${platform} is not one of ${platforms.join(", ")}`);
  if (packageFiles(packages).length === 0) refuse(`${packages} has no packages`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${platform}.txt`), sums(packages));
}

interface Package {
  name: string;
  file: string;
  integrity: string;
  /** What npm's website shows as SHASUM. */
  shasum: string;
}

/** The nine packages, if they belong together and to the tag, and every platform was tested with exactly these files. */
function readPackages(folder: string, tested: string, tag: string): Package[] {
  const found = new Map(packageFiles(folder).map((file): [string, Package] => {
    const content = readFileSync(join(folder, file));
    const manifest: Manifest = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { cwd: folder, encoding: "utf8" }));
    checkManifest(tag, manifest);
    if (manifest.name === MAIN) {
      const wanted = Object.fromEntries(platforms.map((platform) => [packageOf(platform), manifest.version]));
      const listed = manifest.optionalDependencies ?? {};
      if (JSON.stringify(Object.entries(listed).sort()) !== JSON.stringify(Object.entries(wanted).sort())) refuse(`${MAIN} does not list the eight platform packages of its own version`);
    }
    return [manifest.name, { name: manifest.name, file, integrity: `sha512-${hash(content, "sha512", "base64")}`, shasum: hash(content, "sha1", "hex") }];
  }));
  const missing = NAMES.filter((name) => !found.has(name)), others = [...found.keys()].filter((name) => !NAMES.includes(name));
  if (missing.length > 0) refuse(`missing packages: ${missing.join(", ")}`);
  if (others.length > 0 || packageFiles(folder).length !== NAMES.length) refuse(`there are packages that do not belong: ${packageFiles(folder).join(", ")}`);

  const record = (platform: string): string => join(tested, `${platform}.txt`);
  const untested = platforms.filter((platform) => !existsSync(record(platform)));
  if (untested.length > 0) refuse(`the tests have not passed on ${untested.join(", ")}`);
  const different = platforms.filter((platform) => readFileSync(record(platform), "utf8") !== sums(folder));
  if (different.length > 0) refuse(`the tests on ${different.join(", ")} ran with other files than these`);
  return NAMES.map((name) => found.get(name)!);
}

/** The checksum of a version that is public on npm. Staged versions do not show here. */
async function publicIntegrity(registry: string, name: string, version: string): Promise<string | undefined> {
  const response = await fetch(new URL(name, registry), { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return undefined;
  if (!response.ok) refuse(`npm answers ${response.status} for ${name}. Run this job again later.`);
  const { versions = {} } = (await response.json()) as { versions?: Record<string, { dist: { integrity?: string } }> };
  return Object.hasOwn(versions, version) ? versions[version]!.dist.integrity ?? "unknown" : undefined;
}

/**
 * What earlier attempts of this run have uploaded. The workflow may upload but may not ask npm what is staged, so it keeps
 * a list. Each line has the package with its version, its checksum, and its number on npm.
 */
function readUploaded(folder: string): Map<string, { integrity: string; stage: string }> {
  const lines = existsSync(folder) ? readdirSync(folder).flatMap((file) => readFileSync(join(folder, file), "utf8").split("\n")) : [];
  return new Map(lines.filter(Boolean).map((line) => {
    const [id = "", integrity = "", stage = ""] = line.split(" ");
    return [id, { integrity, stage }];
  }));
}

export interface Upload {
  /** The folder with the nine package files. */
  packages: string;
  /** The folder with what `recordTested` wrote on each platform. */
  tested: string;
  /** The folder with the lists of what was uploaded, one for each attempt. */
  uploaded: string;
  attempt: string;
  tag: string;
  registry: string;
  /** The command that starts npm. */
  npm: string[];
  /** Gets a report in Markdown, also when it stops halfway. */
  report(text: string): void;
}

/** Uploads what is not on npm yet. Everything is checked before the first upload. */
export async function upload({ packages, tested, uploaded, attempt, tag, registry, npm, report }: Upload): Promise<void> {
  const all = readPackages(packages, tested, tag), version = tag.slice(1);
  const earlier = readUploaded(uploaded), states = new Map<string, string>();
  for (const { name, integrity } of all) {
    const live = await publicIntegrity(registry, name, version), staged = earlier.get(`${name}@${version}`);
    if ((live ?? integrity) !== integrity) refuse(`${name} ${version} is already public on npm, with different content. A version cannot be used twice: raise it.`);
    if ((staged?.integrity ?? integrity) !== integrity) refuse(`${name} ${version} was already uploaded by this run, with different content. Reject it on npm and raise the version.`);
    if (live) states.set(name, "public");
    else if (staged) states.set(name, `uploaded before, \`${staged.stage}\``);
  }

  mkdirSync(uploaded, { recursive: true });
  try {
    for (const { name, file, integrity, shasum } of all) {
      if (states.has(name)) {
        console.log(`skipped   ${name}: ${states.get(name)}`);
        continue;
      }
      const [command, ...first] = npm;
      const result = spawnSync(command!, [...first, "stage", "publish", `./${file}`, "--json", "--ignore-scripts", `--registry=${registry}`], { cwd: packages, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      if (result.status !== 0) {
        states.set(name, "**failed**");
        refuse(`npm did not take ${name} ${version}:\n${result.stderr || result.stdout || result.error}\nIf npm says that this version exists, an earlier upload arrived without being noted. Reject it on npm (its SHASUM should be ${shasum}). Then run this job again: what is uploaded is skipped.`);
      }
      const stage = /"stageId":\s*"([^"\s]+)"/.exec(result.stdout)?.[1] ?? "unknown";
      appendFileSync(join(uploaded, `attempt-${attempt}.txt`), `${name}@${version} ${integrity} ${stage}\n`); // At once: the next one may fail.
      states.set(name, `uploaded, \`${stage}\``);
      console.log(`uploaded  ${name}: ${stage}`);
    }
  } finally {
    const done = all.every(({ name }) => states.has(name) && states.get(name) !== "**failed**");
    const rows = all.map(({ name, shasum }, index) => `| ${index + 1} | ${name} | ${states.get(name) ?? "not yet"} | \`${shasum}\` |\n`);
    report(`## ${done ? `${version} is uploaded. Nobody can install it before it is approved on npm` : `${version} is NOT complete. Approve nothing yet`}\n\n` +
      `${done ? "Approve the eight platform packages first, and the main one only when all eight are public" : "Run the failed job again. What is uploaded is skipped"}: see docs/RELEASING.md.\n\n` +
      `| | Package | State, and its stage id | SHASUM |\n|---|---|---|---|\n${rows.join("")}`);
  }
}

/** The packages whose version is not public on npm. */
export async function notPublic(registry: string, version: string): Promise<string[]> {
  const found = await Promise.all(NAMES.map((name) => publicIntegrity(registry, name, version)));
  return NAMES.filter((_, index) => found[index] === undefined);
}

async function main([command, ...given]: string[]): Promise<void> {
  const variable = (name: string): string => process.env[name] || refuse(`${name} is not set. This runs in the release workflow.`);
  const folder = (index: number): string => resolve(given[index] ?? refuse(`${command} needs more folders. See the top of scripts/release.ts.`));
  switch (command) {
    case "check": {
      checkTag(resolve(import.meta.dirname, ".."), variable("GITHUB_REF_NAME"), variable("GITHUB_SHA"));
      return console.log(`${variable("GITHUB_REF_NAME")} can be released once every test has passed.`);
    }
    case "tested": return recordTested(folder(0), folder(1), given[2] ?? "");
    case "upload": return upload({
      packages: folder(0), tested: folder(1), uploaded: folder(2), attempt: variable("GITHUB_RUN_ATTEMPT"), tag: variable("GITHUB_REF_NAME"),
      registry: REGISTRY, npm: ["npm"], report: (text) => appendFileSync(variable("GITHUB_STEP_SUMMARY"), text),
    });
    case "public": {
      const version = given[0] ?? refuse("which version?"), missing = await notPublic(REGISTRY, version);
      for (const name of NAMES) console.log(`${missing.includes(name) ? "NOT YET" : "public "}  ${name}@${version}`);
      if (missing.length === 0) return console.log("All nine are public.");
      if (missing.join() === MAIN) return console.log(`All eight platform packages are public. Now ${MAIN} can be approved.`);
      return refuse(`do not approve ${MAIN} yet`);
    }
    default: refuse("one of: check, tested, upload, public. See the top of scripts/release.ts.");
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    if (!(error instanceof Refusal)) throw error;
    // On GitHub, also at the top of the run's page.
    console.error(process.env.GITHUB_ACTIONS ? `::error title=Not released::${error.message.replaceAll("%", "%25").replaceAll("\n", "%0A")}` : `Stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
