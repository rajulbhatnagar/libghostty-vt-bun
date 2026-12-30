import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTag, NAMES, notPublic, recordTested, upload } from "../scripts/release.ts";
import { PLATFORMS } from "../src/platform.ts";

// Everything here runs against a made-up registry and a made-up npm on this machine. Nothing can reach the real ones.
const work = mkdtempSync(join(tmpdir(), "libghostty-vt-bun-"));
const published = new Map<string, Record<string, { dist: { integrity: string } }>>();
let broken = false;
const registry = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const versions = published.get(new URL(request.url).pathname.slice(1));
    if (broken) return new Response("busy", { status: 503 });
    return versions ? Response.json({ versions }) : new Response("{}", { status: 404 });
  },
});
const log = spyOn(console, "log").mockImplementation(() => {}); // It names each package.
afterAll(async () => {
  log.mockRestore();
  await registry.stop(true);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const MAIN = NAMES.at(-1)!, platforms = Object.keys(PLATFORMS);
const sha512 = (content: Uint8Array): string => `sha512-${createHash("sha512").update(content).digest("base64")}`;
let count = 0;
const newFolder = (): string => {
  const folder = join(work, String(count++));
  mkdirSync(folder);
  return folder;
};

/** Takes what npm would, keeps the file as staged, and does not take a version twice. Fails for the package in `fail`. */
const NPM = join(work, "npm.ts");
writeFileSync(NPM, `
import { appendFileSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const [staged, stage, publish, file, ...flags] = process.argv.slice(2);
if (stage !== "stage" || publish !== "publish" || flags.join(" ") !== "--json --ignore-scripts --registry=${registry.url.href}") throw new Error("called with " + process.argv.slice(2));
const fail = join(staged, "fail");
if (existsSync(fail) && file === "./" + (await Bun.file(fail).text())) { console.error("npm error code E503"); process.exit(1); }
if (existsSync(join(staged, file))) { console.error("npm error This version exists"); process.exit(1); }
copyFileSync(file, join(staged, file));
appendFileSync(join(staged, "order"), file.slice(2) + "\\n");
console.log(JSON.stringify({ id: file, stageId: "stage-of-" + file.slice(2, -4) }));
`);

interface Release {
  packages: string;
  tested: string;
  uploaded: string;
  staged: string;
  reports: string[];
}
const fileOf = (name: string, version = "1.2.3"): string => `${name}-${version}.tgz`;

function writePackage(folder: string, name: string, changes: object = {}, content = ""): void {
  const version = "1.2.3", source = newFolder();
  mkdirSync(join(source, "package"));
  const optionalDependencies = name === MAIN ? Object.fromEntries(NAMES.slice(0, -1).map((each) => [each, version])) : undefined;
  writeFileSync(join(source, "package", "package.json"), JSON.stringify({ name, version, optionalDependencies, ...changes }));
  writeFileSync(join(source, "package", "content"), content);
  const { success, stderr } = Bun.spawnSync(["tar", "-czf", "made.tgz", "package"], { cwd: source });
  if (!success) throw new Error(stderr.toString());
  writeFileSync(join(folder, fileOf(name)), readFileSync(join(source, "made.tgz")));
}

const nine = newFolder();
for (const name of NAMES) writePackage(nine, name);

/** Nine packages that every platform was tested with. `change` comes before the tests. */
function newRelease(change?: (packages: string) => void): Release {
  const release: Release = { packages: newFolder(), tested: newFolder(), uploaded: newFolder(), staged: newFolder(), reports: [] };
  cpSync(nine, release.packages, { recursive: true });
  change?.(release.packages);
  for (const platform of platforms) recordTested(release.packages, release.tested, platform);
  published.clear();
  return release;
}
const start = ({ packages, tested, uploaded, staged, reports }: Release, attempt = "1", tag = "v1.2.3"): Promise<void> =>
  upload({ packages, tested, uploaded, attempt, tag, registry: registry.url.href, npm: [process.execPath, NPM, staged], report: (text) => reports.push(text) });
const order = ({ staged }: Release): string[] => (readdirSync(staged).includes("order") ? readFileSync(join(staged, "order"), "utf8").trim().split("\n") : []);
const failAt = ({ staged }: Release, name: string): void => writeFileSync(join(staged, "fail"), fileOf(name));
const publish = (name: string, integrity: string): unknown => published.set(name, { "1.2.3": { dist: { integrity } } });

async function expectNothingUploaded(release: Release, reason: string | RegExp, tag?: string): Promise<void> {
  const before = order(release);
  await expect(start(release, "2", tag)).rejects.toThrow(reason);
  expect(order(release)).toEqual(before);
}

describe("the tag", () => {
  const withManifest = (manifest: object): string => {
    const folder = newFolder();
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: MAIN, ...manifest }));
    return folder;
  };

  test("has to be the version, and the package not private", () => {
    expect(() => checkTag(withManifest({ version: "1.2.3" }), "v1.2.4", "HEAD")).toThrow("the tag is v1.2.4, and the version of libghostty-vt-bun is 1.2.3");
    expect(() => checkTag(withManifest({ version: "1.2.3" }), "1.2.3", "HEAD")).toThrow("has to be v1.2.3");
    expect(() => checkTag(withManifest({ version: "1.2.3-beta.1" }), "v1.2.3-beta.1", "HEAD")).toThrow("Only versions like 1.2.3");
    expect(() => checkTag(withManifest({ version: "1.2.3", private: true }), "v1.2.3", "HEAD")).toThrow('still has "private": true, so nothing is released yet');
  });

  // Bun's Alpine image has no git. The workflow does this on Ubuntu.
  test.skipIf(Bun.which("git") === null)("has to be on a commit of main", () => {
    const folder = withManifest({ version: "1.2.3" });
    const git = (...command: string[]): string => {
      const { success, stdout, stderr } = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...command], { cwd: folder });
      if (!success) throw new Error(stderr.toString());
      return stdout.toString().trim();
    };
    const commit = (): string => {
      git("commit", "--quiet", "--allow-empty", "--message", "test");
      return git("rev-parse", "HEAD");
    };
    git("init", "--quiet");
    const first = commit(), second = commit();
    git("update-ref", "refs/remotes/origin/main", second);
    const other = commit();
    checkTag(folder, "v1.2.3", first);
    checkTag(folder, "v1.2.3", second);
    expect(() => checkTag(folder, "v1.2.3", other)).toThrow("is not on main");
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect(() => checkTag(folder, "v1.2.3", first)).toThrow("git cannot tell");
  });
});

describe("the upload", () => {
  test("takes the tested files, the platform packages first and the main one last", async () => {
    const release = newRelease();
    await start(release);
    expect(order(release)).toEqual(NAMES.map((name) => fileOf(name)));
    expect(order(release)).toHaveLength(9);
    expect(order(release).at(-1)).toBe("libghostty-vt-bun-1.2.3.tgz");
    for (const name of NAMES) expect(readFileSync(join(release.staged, fileOf(name)))).toEqual(readFileSync(join(release.packages, fileOf(name))));
    expect(release.reports).toHaveLength(1);
    expect(release.reports[0]).toContain("1.2.3 is uploaded. Nobody can install it before it is approved");
    expect(release.reports[0]).toContain("`stage-of-libghostty-vt-bun-1.2.3`");
  });

  test("stops when the packages do not belong together or to the tag", async () => {
    const other = NAMES[3]!;
    await expectNothingUploaded(newRelease(), "The tag has to be v1.2.3", "v1.2.4");
    await expectNothingUploaded(newRelease((packages) => writePackage(packages, other, { version: "1.2.2" })), `the version of ${other} is 1.2.2`);
    await expectNothingUploaded(newRelease((packages) => writePackage(packages, other, { private: true })), `${other} still has "private": true`);
    await expectNothingUploaded(newRelease((packages) => rmSync(join(packages, fileOf(other)))), `missing packages: ${other}`);
    await expectNothingUploaded(newRelease((packages) => writePackage(packages, "another")), "do not belong");
    await expectNothingUploaded(newRelease((packages) => writePackage(packages, MAIN, { optionalDependencies: { [other]: "1.2.3" } })), "does not list the eight");
    await expectNothingUploaded(newRelease((packages) => writePackage(packages, MAIN, { optionalDependencies: Object.fromEntries(NAMES.slice(0, -1).map((name) => [name, "1.2.2"])) })), "does not list the eight");
  });

  test("stops when a platform has not passed, or was tested with other files", async () => {
    const release = newRelease();
    rmSync(join(release.tested, "darwin-arm64.txt"));
    await expectNothingUploaded(release, "the tests have not passed on darwin-arm64");
    // That platform's tests run again and pass. Then the same release goes on.
    recordTested(release.packages, release.tested, "darwin-arm64");
    await start(release);
    expect(order(release)).toHaveLength(9);

    const changed = newRelease();
    writePackage(changed.packages, NAMES[2]!, {}, "built again");
    await expectNothingUploaded(changed, "ran with other files than these");
  });

  test("goes on after it stopped halfway, and takes nothing twice", async () => {
    const release = newRelease();
    failAt(release, NAMES[4]!);
    await expect(start(release)).rejects.toThrow(`npm did not take ${NAMES[4]} 1.2.3:\nnpm error code E503`);
    expect(order(release)).toHaveLength(4);
    expect(release.reports[0]).toContain("1.2.3 is NOT complete. Approve nothing yet");
    expect(release.reports[0]!.match(/not yet/g)).toHaveLength(4);
    rmSync(join(release.staged, "fail"));
    await start(release, "2");
    expect(order(release)).toEqual(NAMES.map((name) => fileOf(name)));
    expect(release.reports[1]).toContain("is uploaded. Nobody can install");
    await start(release, "3");
    expect(order(release)).toHaveLength(9);
  });

  test("stops when what it uploaded before had different content", async () => {
    const release = newRelease();
    failAt(release, NAMES[4]!);
    await expect(start(release)).rejects.toThrow();
    writePackage(release.packages, NAMES[0]!, {}, "changed");
    for (const platform of platforms) recordTested(release.packages, release.tested, platform);
    rmSync(join(release.staged, "fail"));
    await expectNothingUploaded(release, `${NAMES[0]} 1.2.3 was already uploaded by this run, with different content`);
  });

  test("skips what is public with the same content, and stops when it is different", async () => {
    const release = newRelease(), [first, second] = NAMES as [string, string];
    publish(first, sha512(readFileSync(join(release.packages, fileOf(first)))));
    await start(release);
    expect(order(release)).toEqual(NAMES.slice(1).map((name) => fileOf(name)));

    const changed = newRelease();
    publish(second, sha512(Buffer.from("something else")));
    await expectNothingUploaded(changed, `${second} 1.2.3 is already public on npm, with different content`);
  });

  test("stops when npm cannot say what is public, or has a version that this run did not note", async () => {
    const release = newRelease();
    broken = true;
    await expectNothingUploaded(release, "npm answers 503").finally(() => (broken = false));
    writeFileSync(join(release.staged, fileOf(NAMES[0]!)), "from somewhere else");
    await expectNothingUploaded(release, /This version exists[^]*Reject it on npm/);
  });
});

test("the main package can be approved once the other eight are public", async () => {
  published.clear();
  for (const name of NAMES.slice(1)) publish(name, "any");
  expect(await notPublic(registry.url.href, "1.2.3")).toEqual([NAMES[0]!]);
  publish(NAMES[0]!, "any");
  published.delete(MAIN);
  expect(await notPublic(registry.url.href, "1.2.3")).toEqual([MAIN]);
  publish(MAIN, "any");
  expect(await notPublic(registry.url.href, "1.2.3")).toEqual([]);
  expect(await notPublic(registry.url.href, "1.2.4")).toEqual(NAMES);
});

describe("the workflows", () => {
  type Job = { needs?: string | string[]; if?: string; uses?: string; environment?: string; permissions?: Record<string, string>; steps?: { uses?: string; run?: string }[]; strategy?: { matrix: { include?: { platform: string }[] } } };
  type Workflow = { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job> };
  const read = (name: string): string => readFileSync(join(import.meta.dir, "..", ".github", "workflows", name), "utf8");
  const release = Bun.YAML.parse(read("release.yml")) as Workflow, tests = Bun.YAML.parse(read("test.yml")) as Workflow;
  const jobs = [release, tests].flatMap(({ jobs }) => Object.entries(jobs));

  test("only a version tag starts a release, and it waits for everything", () => {
    expect(release.on).toEqual({ push: { tags: ["v*"] } });
    expect(release.jobs.upload!.needs).toEqual(["check", "test"]);
    expect(release.jobs.upload!.if).toBeUndefined(); // So it is skipped unless both have passed.
    expect(release.jobs.test!.uses).toBe("./.github/workflows/test.yml");
    expect(tests.jobs.test!.strategy!.matrix.include!.map(({ platform }) => platform).sort()).toEqual([...platforms].sort());
  });

  test("only the upload may sign in to npm, and nothing can publish or approve", () => {
    for (const { permissions } of [release, tests]) expect(permissions).toEqual({ contents: "read" });
    for (const [name, { permissions = {} }] of jobs) expect(permissions).toEqual(name === "upload" ? { contents: "read", "id-token": "write" } : name === "test" && permissions.contents ? { contents: "read" } : {});
    expect(release.jobs.upload!.environment).toBe("npm");
    const all = [read("release.yml"), read("test.yml"), readFileSync(join(import.meta.dir, "..", "scripts", "release.ts"), "utf8")].join("\n");
    expect(all).not.toMatch(/secrets\.|_authToken|NODE_AUTH_TOKEN|npm publish|stage approve|"approve"/);
  });

  test("every action is pinned to a commit", () => {
    const actions = jobs.flatMap(([, { steps = [] }]) => steps.flatMap(({ uses }) => uses ?? []));
    expect(actions.length).toBeGreaterThan(10);
    for (const action of actions) expect(action).toMatch(/^(actions\/[a-z-]+|oven-sh\/setup-bun)@[0-9a-f]{40}$/);
  });
});
