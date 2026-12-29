// Shows what changed between two releases of the library. Fails if anything was removed or changed.
// Usage: bun scripts/compare.ts <old> <new>     Each is a version to download, or a folder with the library's source.
import { fail, withSource } from "./source.ts";
import { compare, readSurface } from "./surface.ts";

const [before, after] = process.argv.slice(2);
if (before === undefined || after === undefined) fail("give two versions, such as: bun scripts/compare.ts 1.0.2 1.1.0");
const [old, now] = await Promise.all([before, after].map((release) => withSource(release, readSurface)));
const result = compare(old!, now!);
console.log(`libghostty-vt ${old!.version} to ${now!.version}`);
for (const kind of ["added", "removed", "changed"] as const) {
  console.log(`${kind}: ${result[kind].length}`);
  for (const line of result[kind]) console.log(`  ${line}`);
}
if (result.removed.length + result.changed.length > 0) {
  console.log("Not compatible: the bindings need a change by hand.");
  process.exitCode = 1;
} else console.log("Only additions.");
