// Builds libghostty-vt for Linux x64 from its signed release source, into prebuilds/linux-x64/.
// Usage: bun scripts/build-library.ts [path to zig 0.17]     (default: zig on PATH)
import { copyFileSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, fetchSource, root, run, VERSION, withFolder } from "./source.ts";

if (process.platform !== "linux" || process.arch !== "x64") fail("only Linux x64 is supported so far");
const given = process.argv[2];
const zig = given === undefined ? Bun.which("zig") : resolve(given);
if (zig === null) fail("Zig 0.17 is needed. Put zig on PATH, or give its path. https://ziglang.org/download/");
const zigVersion = run([zig, "version"], root);
if (!zigVersion.startsWith("0.17.")) fail(`Zig 0.17 is needed, and ${zig} is ${zigVersion}`);

await withFolder("library", async (work) => {
  const source = await fetchSource(VERSION, work, true);
  console.log("building (about 3 minutes)");
  const out = join(work, "out");
  run(
    [zig, "build", "-Doptimize=ReleaseFast", "-Dtarget=x86_64-linux-gnu.2.17", "-Dcpu=baseline", "-Dstrip=true",
      "-j16", "--system", `${source}-deps`, "--cache-dir", join(work, "cache"), "-p", out],
    source,
    { ZIG_GLOBAL_CACHE_DIR: join(work, "global-cache") },
  );
  const target = join(root, "prebuilds", "linux-x64");
  mkdirSync(target, { recursive: true });
  // Renamed into place, so a program that has the old file loaded keeps it intact.
  copyFileSync(join(out, "lib", `libghostty-vt.so.${VERSION}`), join(target, "new.so"));
  renameSync(join(target, "new.so"), join(target, "libghostty-vt.so"));
  const built = readFileSync(join(target, "libghostty-vt.so"));
  console.log(`built ${join(target, "libghostty-vt.so")} (${built.length} bytes)`);
});
