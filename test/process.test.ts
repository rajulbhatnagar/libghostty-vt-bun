import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const library = join(import.meta.dir, "..", "prebuilds", "linux-x64", "libghostty-vt.so");
const misuse = join(import.meta.dir, "misuse.ts");
const work = mkdtempSync(join(tmpdir(), "libghostty-vt-bun-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function run(command: string[]): { code: number | null; signal: string | number | undefined; out: string } {
  const result = Bun.spawnSync(command, { cwd: work, stdout: "pipe", stderr: "pipe" });
  const out = (result.stdout.toString() + result.stderr.toString()).trim();
  return { code: result.exitCode, signal: result.signalCode, out };
}

function compile(source: string, name: string): string {
  const outfile = join(work, name);
  const result = run([process.execPath, "compile", `--outfile=${outfile}`, source]);
  if (result.code !== 0) throw new Error(result.out);
  return outfile;
}

beforeAll(() => { compile(misuse, "misuse"); }, 60_000);

const commands = { JIT: [process.execPath, misuse], AOT: [join(work, "misuse")] };

describe.each(["JIT", "AOT"] as const)("in its own process, %s", (mode) => {
  const outcome = (name: string, path = library) => run([...commands[mode], path, name]);

  test.each([
    ["use after close", "Closed,Closed,Closed,Closed"],
    ["double close", "no error,no error,no error,no error"],
    ["render state after close", "Closed,Closed,t"],
    ["bad sizes", Array(6).fill("InvalidValue").join()],
    ["wrong object", Array(7).fill("InvalidValue").join()],
    ["lying array", "InvalidValue"],
    ["array that closes its terminal", "Closed"],
    ["close in bell", "InCallback, then abcd"],
    ["write in bell", "InCallback, then abcd"],
    ["resize in bell", "InCallback, then abcd"],
    ["onBell in bell", "InCallback, then abcd"],
    ["small array shrunk in bell", "0 left, screen abtail"],
    ["large array shrunk in bell", "0 left, screen abtail"],
    ["large array given away in bell", "0 left, screen abtail"],
  ])("%s", (name, expected) => {
    expect(outcome(name)).toEqual({ code: 0, signal: undefined, out: expected });
  });

  test("control: a real crash is noticed", () => {
    const { code, out } = outcome("control: a real crash");
    expect(code).not.toBe(0);
    expect(out).not.toContain("survived");
  });

  test("5,000 terminals opened, used, and closed do not grow memory", () => {
    const { before, after } = JSON.parse(outcome("5000 cycles").out);
    console.log(`${mode}: ${before} MB before 5,000 cycles, ${after} MB after`);
    expect(after - before).toBeLessThan(15);
  }, 60_000);

  test("terminals forgotten with a callback set are freed", () => {
    const { before, after, freed } = JSON.parse(outcome("5000 forgotten").out);
    console.log(`${mode}: ${freed} of 5,500 forgotten terminals freed, ${before} MB before, ${after} MB after`);
    expect(freed).toBeGreaterThan(5400);
    expect(after - before).toBeLessThan(30);
  }, 60_000);

  test("a forgotten RenderState is freed while its terminal stays open", () => {
    const [, freed] = /^(\d+) freed, 2 rows in the one kept, 300 terminals still fine$/.exec(outcome("forgotten readers of open terminals").out) ?? [];
    expect(Number(freed)).toBeGreaterThan(290);
  });

  test("a missing, unrelated, or wrong version of the library is refused", () => {
    const original = readFileSync(library);
    // The same file with its version changed, in every place it is written.
    const patched = (from: string, to: string): string => {
      const copy = Buffer.from(original);
      let at = -1, count = 0;
      while ((at = copy.indexOf(from, at + 1)) !== -1) count += copy.write(to, at) > 0 ? 1 : 0;
      if (count === 0) throw new Error(`${from} is not in the library`);
      const path = join(work, `${mode}-${to.replace(/\W/g, "")}.so`);
      writeFileSync(path, copy);
      return path;
    };
    writeFileSync(join(work, "text.so"), "not a library");
    for (const path of [join(work, "missing.so"), join(work, "text.so"), "/lib64/libm.so.6"]) {
      expect(outcome("double close", path).out).toContain("cannot load libghostty-vt");
    }
    expect(outcome("double close", patched("1.1.0", "2.1.0")).out).toContain("is libghostty-vt 2.1.0");
    expect(outcome("double close", patched("1.1.0", "1.0.2")).out).toContain("is libghostty-vt 1.0.2");
    expect(outcome("double close", patched("1.1.0", "1.2.0")).out).toBe("no error,no error,no error,no error");
    expect(outcome("double close", patched('"style_id"', '"style_xx"')).out).toContain("does not describe GhosttyCell style_id");
  });
});

test("a compiled program with the library inside it reads a screen", () => {
  const source = join(import.meta.dir, "program.ts");
  const screen = ["hello \u4f60\u597d", "from a program", '{"bells":1,"bold":true,"fg":2}'];
  const compiled = run([compile(source, "program")]);
  expect(compiled.out.split("\n")).toEqual([...screen, '{"aot":true,"embedded":true}']);
  expect(compiled.code).toBe(0);
  expect(run([process.execPath, source]).out.split("\n")).toEqual([...screen, '{"aot":false,"embedded":false}']);
}, 60_000);
