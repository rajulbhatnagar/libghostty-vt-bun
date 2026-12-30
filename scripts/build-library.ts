// Makes libghostty-vt and the helper of these bindings, in prebuilds/<platform>/. The helper is always built here, from
// native/helper.c. The library is built from its signed release source, except for Windows: that is the official file,
// from the same signed release. One machine can make them for every platform.
// Usage: bun scripts/build-library.ts [--helper] [--record] [--zig <path>] [platform... | all]     (default: this machine's platform)
//   --helper   only the helper, which takes a few seconds
//   --record   write the checksums to native/checksums.txt
//   --zig      Zig 0.17, if it is not on PATH
import { copyFileSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { currentPlatform, PLATFORMS } from "../src/platform.ts";
import { filesOf, isPlatform, matchesRecord, recordChecksums } from "./checksums.ts";
import { fail, fetchSource, openRelease, root, run, VERSION, withFolder } from "./source.ts";

/** What Zig calls each platform, with the oldest system it has to run on. */
const TARGETS: Record<keyof typeof PLATFORMS, string> = {
  "darwin-arm64": "aarch64-macos.11.0",
  "darwin-x64": "x86_64-macos.11.0",
  "linux-arm64": "aarch64-linux-gnu.2.17",
  "linux-x64": "x86_64-linux-gnu.2.17",
  "linux-arm64-musl": "aarch64-linux-musl",
  "linux-x64-musl": "x86_64-linux-musl",
  "win32-arm64": "aarch64-windows-gnu",
  "win32-x64": "x86_64-windows-gnu",
};

const { values: options, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: { helper: { type: "boolean", default: false }, record: { type: "boolean", default: false }, zig: { type: "string" } },
  allowPositionals: true,
});
const wanted = positionals.includes("all") ? Object.keys(PLATFORMS) : positionals.length > 0 ? positionals : [currentPlatform()];
const platforms = [...new Set(wanted)].map((name) => (isPlatform(name) ? name : fail(`${name} is not one of ${Object.keys(PLATFORMS).join(", ")}`)));
const zig = options.zig === undefined ? Bun.which("zig") : resolve(options.zig);
if (zig === null) fail("Zig 0.17 is needed. Put zig on PATH, or give its path with --zig. https://ziglang.org/download/");
const zigVersion = run([zig, "version"], root);
if (!zigVersion.startsWith("0.17.")) fail(`Zig 0.17 is needed, and ${zig} is ${zigVersion}`);

/** Renamed into place, so a program that has the old file loaded keeps it intact. */
function install(from: string, file: string): void {
  const target = join(root, file);
  mkdirSync(join(target, ".."), { recursive: true });
  copyFileSync(from, `${target}.new`);
  renameSync(`${target}.new`, target);
  if (options.record) recordChecksums([file]);
  console.log(`${file}, ${statSync(target).size} bytes, ${matchesRecord(file) ? "as" : "NOT as"} recorded in native/checksums.txt`);
}

/** The official DLL, out of its archive. */
async function windowsLibrary(target: string, work: string): Promise<string> {
  const name = `ghostty-vt-${VERSION}-${target}`;
  writeFileSync(join(work, `${name}.zip`), await (await openRelease(VERSION))(`${name}.zip`));
  const dll = `${name}/bin/ghostty-vt.dll`;
  // Windows has no unzip, but its own tar reads zip files. In Git Bash another tar, which does not, comes first on PATH.
  const windowsTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  run(process.platform === "win32" ? [windowsTar, "-xf", `${name}.zip`, dll] : ["unzip", "-q", `${name}.zip`, dll], work);
  return join(work, dll);
}

await withFolder("library", async (work) => {
  const fromSource = !options.helper && platforms.some((platform) => !platform.startsWith("win32"));
  const source = await fetchSource(VERSION, work, fromSource);
  for (const platform of platforms) {
    const target = TARGETS[platform], [libraryFile, helperFile] = filesOf(platform) as [string, string];
    const own = join(work, platform), out = join(own, "out");
    mkdirSync(own);
    // The library's build asks git for its version. Its source has no repository of its own, so git would find this one, and the
    // build stops when it sees one of our version tags. Git does not look for a repository from this folder upwards.
    const env = { ZIG_GLOBAL_CACHE_DIR: join(work, "global-cache"), ZIG_LOCAL_CACHE_DIR: join(own, "cache"), GIT_CEILING_DIRECTORIES: work };

    // A DLL has its own name inside, so it is built under the final one. A Mac file would have its whole path, so it is told what to say.
    const helper = join(own, PLATFORMS[platform].helper);
    const name = platform.startsWith("darwin") ? [`-Wl,-install_name,@rpath/${PLATFORMS[platform].helper}`] : [];
    run(
      [zig, "cc", "-shared", "-O2", "-Wall", "-Wextra", "-Werror", "-s", "-target", target, ...name,
        "-I", join(source, "include"), "-o", helper, join(root, "native", "helper.c")],
      own,
      env,
    );
    install(helper, helperFile);
    if (options.helper) continue;

    if (platform.startsWith("win32")) {
      install(await windowsLibrary(target, own), libraryFile);
      continue;
    }
    console.log(`building the library for ${platform} (about 3 minutes)`);
    run(
      [zig, "build", "-Doptimize=ReleaseFast", `-Dtarget=${target}`, "-Dcpu=baseline", "-Dstrip=true",
        `-j${Math.min(16, availableParallelism())}`, "--system", `${source}-deps`, "--cache-dir", join(own, "cache"), "-p", out],
      source,
      env,
    );
    install(join(out, "lib", platform.startsWith("darwin") ? `libghostty-vt.${VERSION}.dylib` : `libghostty-vt.so.${VERSION}`), libraryFile);
  }
});
