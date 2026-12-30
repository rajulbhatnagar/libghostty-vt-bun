// Makes the package files in build/, and publishes nothing. libghostty-vt-bun-<version>.tgz has JavaScript with type
// declarations made from src/. Next to it is one package for each platform with its native files, and an installer takes
// only the one that fits. All of prebuilds/ must be there, as recorded in native/checksums.txt. The same files give the
// same packages, byte for byte.
// Usage: bun scripts/build-package.ts
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageOf, PLATFORMS } from "../src/platform.ts";
import { filesOf, isPlatform, matchesRecord } from "./checksums.ts";
import { fail, root, run, withFolder } from "./source.ts";

const read = (file: string): Buffer => readFileSync(join(root, file));
const listed = (folder: string): string[] =>
  readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll("\\", "/"));

const platforms = Object.keys(PLATFORMS).filter(isPlatform);
const bad = platforms.flatMap(filesOf).filter((file) => !existsSync(join(root, file)) || !matchesRecord(file));
if (bad.length > 0) fail(`missing, or not as recorded in native/checksums.txt: ${bad.join(", ")}. Run: bun run build:library all`);

// One JavaScript file for each source file, not one bundle: a bundle would look for every platform's package at once.
// Made for "node" only in name: for "bun", `require` becomes a variable, and then a bundler does not see the native files.
const sources = listed("src").filter((file) => file.endsWith(".ts"));
rmSync(join(root, "dist"), { recursive: true, force: true });
run([process.execPath, "build", "--no-bundle", "--dts", "--target=node", "--root=src", "--outdir=dist", ...sources], root);

/** What was made of a source file. Bun keeps the names of the source files in imports. In the package they end in .js. */
const made = (name: string): string =>
  read(`dist/${name}.js`).toString().replace(/((?:from |import |require\()"\.{1,2}\/[^"]+)\.ts"/g, '$1.js"');

const main = JSON.parse(read("package.json").toString());
const notices = { LICENSE: read("LICENSE"), "THIRD-PARTY-NOTICES.txt": read("THIRD-PARTY-NOTICES.txt") };
type Files = Record<string, string | Uint8Array>;

function platformPackage(platform: keyof typeof PLATFORMS): Files {
  const [os, cpu, libc = "glibc"] = platform.split("-");
  const { version, private: hidden, license, type, repository, engines } = main;
  const manifest = {
    name: packageOf(platform), version, private: hidden, description: `The native files of ${main.name} for ${platform}`,
    license, type, repository, exports: { ".": "./index.js", "./package.json": "./package.json" }, engines,
    os: [os], cpu: [cpu], ...(os === "linux" ? { libc: [libc] } : {}),
  };
  // For "node" Bun drops `with { type: "file" }`, without which a loader that a user's project sets for .so, .dll, or .dylib
  // would take the native files.
  let count = 0;
  const code = made(`platforms/${platform}`).replace(/from "\.\.\/\.\.\/prebuilds\/([^"/]+)\/([^"]+)"(?: with \{ type: "file" \})?;/g, (_, from, file) => {
    if (from === platform && Object.values(PLATFORMS[platform]).includes(file)) count++;
    return `from "./${file}" with { type: "file" };`;
  });
  if (count !== 2) fail(`src/platforms/${platform}.ts does not import its two native files`);
  const native = filesOf(platform).map((file) => [file.split("/").at(-1)!, read(file)] as const);
  return {
    "package.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "README.md": `# ${manifest.name}\n\nThe native files of [${main.name}](${repository.url.replace(/^git\+|\.git$/g, "")}) for ${platform}. They are installed with it, so there is no need to add this package yourself.\n`,
    "index.js": code,
    "checksums.txt": native.map(([name, content]) => `${createHash("sha256").update(content).digest("hex")}  ${name}\n`).join(""),
    ...Object.fromEntries(native),
    ...notices,
  };
}

function mainPackage(): Files {
  const files: Files = {
    // Only in the package: in the repository, an install would look for packages of a version that is not published yet.
    "package.json": `${JSON.stringify({ ...main, optionalDependencies: Object.fromEntries(platforms.map((platform) => [packageOf(platform), main.version])) }, null, 2)}\n`,
    "README.md": read("README.md"),
    ...notices,
  };
  const used = new Set<string>();
  for (const source of sources) {
    const name = source.slice("src/".length, -".ts".length);
    if (name.startsWith("platforms/")) continue;
    files[`dist/${name}.js`] = made(name).replace(/require\("\.\/platforms\/([^"]+)\.js"\)/g, (_, platform) => {
      used.add(platform);
      return `require("${packageOf(platform)}")`;
    });
    files[`dist/${name}.d.ts`] = read(`dist/${name}.d.ts`);
  }
  if ([...used].sort().join() !== [...platforms].sort().join()) fail(`dist/platform.js loads ${[...used].join(", ")}, and not every platform`);
  for (const [name, code] of Object.entries(files)) {
    if (!name.endsWith(".js")) continue;
    for (const [, path] of String(code).matchAll(/(?:from |import |require\()"(\.[^"]+)"/g)) {
      if (!(join(name, "..", path!).replaceAll("\\", "/") in files)) fail(`${name} imports ${path}, which is not in the package`);
    }
  }
  return files;
}

/** Packs exactly these files. All get the same rights: the package keeps them, and they differ between machines. */
async function pack(expected: Files): Promise<void> {
  const file = await withFolder("package", (work) => {
    for (const [name, content] of Object.entries(expected)) {
      mkdirSync(join(work, name, ".."), { recursive: true });
      writeFileSync(join(work, name), content);
      chmodSync(join(work, name), 0o644);
    }
    return join("build", run([process.execPath, "pm", "pack", "--destination", "..", "--ignore-scripts", "--quiet"], work).split(/[\\/]/).at(-1)!);
  });
  const content = read(file);
  const files = new Map([...(await new Bun.Archive(content).files())].map(([name, { size }]) => [name.replace(/^package\//, ""), size]));
  const wrong = [
    ...Object.keys(expected).filter((name) => !files.has(name)).map((name) => `${name} is missing`),
    ...[...files.keys()].filter((name) => !(name in expected)).map((name) => `${name} does not belong`),
  ];
  if (wrong.length > 0) fail(`${file}: ${wrong.join(", ")}`);
  console.log(`${file.replaceAll("\\", "/")}: ${files.size} files, ${content.length} bytes, sha256 ${createHash("sha256").update(content).digest("hex")}`);
  for (const [name, size] of [...files].sort()) console.log(`${String(size).padStart(11)} ${name}`);
}

if (existsSync(join(root, "build"))) for (const file of readdirSync(join(root, "build"))) if (file.startsWith(main.name) && file.endsWith(".tgz")) rmSync(join(root, "build", file));
await pack(mainPackage());
for (const platform of platforms) await pack(platformPackage(platform));
