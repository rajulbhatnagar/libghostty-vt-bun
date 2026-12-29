// Which step leaves its folder in use on Windows? Each step gets a folder of its own as its current folder.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeFiles } from "./src/platform.ts";
const { library, helper } = nativeFiles();
const root = import.meta.dir, misuse = join(root, "test", "misuse.ts"), program = join(root, "test", "program.ts"), bun = process.execPath;
const keep = mkdtempSync(join(tmpdir(), "diag-keep-"));
const run = (cwd: string, ...c: string[]) => { const r = Bun.spawnSync(c, { cwd, stdout: "pipe", stderr: "pipe" }); return `${r.exitCode}`; };
const exe = (n: string) => join(keep, `${n}.exe`);
console.log("prepare", run(root, bun, "compile", `--outfile=${exe("misuse")}`, misuse), run(root, bun, "compile", `--outfile=${exe("aot")}`, program), run(root, bun, "build", "--compile", `--outfile=${exe("jit")}`, program));
const steps: Record<string, (d: string) => string> = {
  "nothing": () => "",
  "cmd": (d) => run(d, "cmd", "/c", "exit 0"),
  "bun -e": (d) => run(d, bun, "-e", "1"),
  "bun run program": (d) => run(d, bun, program),
  "misuse JIT normal": (d) => run(d, bun, misuse, library, helper, "double close"),
  "misuse JIT crash": (d) => run(d, bun, misuse, library, helper, "control: a real crash"),
  "misuse AOT normal": (d) => run(d, exe("misuse"), library, helper, "double close"),
  "misuse AOT crash": (d) => run(d, exe("misuse"), library, helper, "control: a real crash"),
  "compiled AOT program": (d) => run(d, exe("aot")),
  "compiled JIT program": (d) => run(d, exe("jit")),
  "bun compile": (d) => run(d, bun, "compile", `--outfile=${join(d, "x.exe")}`, program),
  "bun build --compile": (d) => run(d, bun, "build", "--compile", `--outfile=${join(d, "x.exe")}`, program),
  "bun build bundle": (d) => run(d, bun, "build", "--target=bun", `--outdir=${join(d, "o")}`, program),
};
for (const [name, step] of Object.entries(steps)) {
  const d = mkdtempSync(join(tmpdir(), "diag-")), code = step(d), start = Date.now();
  let error = "";
  for (;;) {
    try { rmSync(d, { recursive: true, force: true }); error = ""; break; } catch (e) { error = String((e as Error).message); if (Date.now() - start > 3000) break; Bun.sleepSync(100); }
  }
  let left = ""; try { left = readdirSync(d).join(); } catch {}
  console.log(`${error === "" ? "ok  " : "BUSY"} ${name}: exit ${code}, ${Date.now() - start} ms ${error} left=[${left}]`);
}
