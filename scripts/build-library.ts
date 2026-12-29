// Builds libghostty-vt and the helper of these bindings for Linux x64, into prebuilds/linux-x64/. The library comes
// from its signed release source, the helper from native/helper.c.
// Usage: bun scripts/build-library.ts [--helper] [path to zig 0.17]     (default: zig on PATH)
//   --helper   only the helper, which takes a few seconds
import { copyFileSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, fetchSource, root, run, VERSION, withFolder } from "./source.ts";

if (process.platform !== "linux" || process.arch !== "x64") fail("only Linux x64 is supported so far");
const onlyHelper = process.argv.includes("--helper");
const given = process.argv.slice(2).find((argument) => argument !== "--helper");
const zig = given === undefined ? Bun.which("zig") : resolve(given);
if (zig === null) fail("Zig 0.17 is needed. Put zig on PATH, or give its path. https://ziglang.org/download/");
const zigVersion = run([zig, "version"], root);
if (!zigVersion.startsWith("0.17.")) fail(`Zig 0.17 is needed, and ${zig} is ${zigVersion}`);

const TARGET = "x86_64-linux-gnu.2.17";
const prebuilds = join(root, "prebuilds", "linux-x64");

/** Renamed into place, so a program that has the old file loaded keeps it intact. */
function install(from: string, name: string): void {
  mkdirSync(prebuilds, { recursive: true });
  copyFileSync(from, join(prebuilds, `new-${name}`));
  renameSync(join(prebuilds, `new-${name}`), join(prebuilds, name));
  console.log(`built ${join(prebuilds, name)} (${readFileSync(join(prebuilds, name)).length} bytes)`);
}

await withFolder("library", async (work) => {
  const source = await fetchSource(VERSION, work, !onlyHelper);
  const caches = { ZIG_GLOBAL_CACHE_DIR: join(work, "global-cache"), ZIG_LOCAL_CACHE_DIR: join(work, "cache") };

  const helper = join(work, "helper.so");
  run(
    [zig, "cc", "-shared", "-O2", "-Wall", "-Wextra", "-Werror", "-s", "-target", TARGET,
      "-I", join(source, "include"), "-o", helper, join(root, "native", "helper.c")],
    work,
    caches,
  );
  install(helper, "libghostty-vt-helper.so");
  if (onlyHelper) return;

  console.log("building the library (about 3 minutes)");
  const out = join(work, "out");
  run(
    [zig, "build", "-Doptimize=ReleaseFast", `-Dtarget=${TARGET}`, "-Dcpu=baseline", "-Dstrip=true",
      "-j16", "--system", `${source}-deps`, "--cache-dir", join(work, "cache"), "-p", out],
    source,
    caches,
  );
  install(join(out, "lib", `libghostty-vt.so.${VERSION}`), "libghostty-vt.so");
});
