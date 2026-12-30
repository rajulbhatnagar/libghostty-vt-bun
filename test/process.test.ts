import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { currentPlatform, nativeFiles, PLATFORMS } from "../src/platform.ts";

const { library, helper } = nativeFiles();
const allBuilt = Object.entries(PLATFORMS).every(([platform, files]) => Object.values(files).every((file) => existsSync(join(import.meta.dir, "..", "prebuilds", platform, file))));
const misuse = join(import.meta.dir, "misuse.ts");
const work = mkdtempSync(join(tmpdir(), "libghostty-vt-bun-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function run(command: string[], cwd = work): { code: number | null; signal: string | number | undefined; out: string } {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const out = (result.stdout.toString() + result.stderr.toString()).trim();
  return { code: result.exitCode, signal: result.signalCode, out };
}

/** A program of its own, compiled ahead of time or, with `build --compile`, with the JIT inside. */
function compile(source: string, name: string, command = ["compile"]): string {
  const outfile = join(work, process.platform === "win32" ? `${name}.exe` : name);
  const result = run([process.execPath, ...command, `--outfile=${outfile}`, source]);
  if (result.code !== 0) throw new Error(result.out);
  return outfile;
}

let compiledMisuse = "";
beforeAll(() => { compiledMisuse = compile(misuse, "misuse"); }, 60_000);

const commands = { JIT: () => [process.execPath, misuse], AOT: () => [compiledMisuse] };

describe.each(["JIT", "AOT"] as const)("in its own process, %s", (mode) => {
  const outcome = (name: string, path = library, helperPath = helper) => run([...commands[mode](), path, helperPath, name]);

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
    ["small array shrunk while it is written until a boundary", "no error, 0 left, screen abtail"],
    ["large array given away while it is written until a boundary", "InvalidValue, 0 left, screen abtail"],
    ["everything after close", `${Array(55 + 47 + 7).fill("Closed").join()}`],
    ["changes in every callback", "15,1,8 times, progress,status,prompt,window,unknown,enquiry,version,paste: InCallback"],
    ["stale references", "Stale,Stale,Stale,Stale,Stale,Closed"],
    ["reference to freed history", "Stale, after the library freed its memory"],
    ["reference kept from one callback to the next", "l,Stale,Stale,no error"],
    ["bad points", Array(12).fill("InvalidValue").join()],
    ["bad scrolling", Array(9).fill("InvalidValue").join()],
    ["bad values", Array(51).fill("InvalidValue").join()],
    ["bad answers to a size query", "InvalidValue,InvalidValue,InvalidValue,no error"],
    ["values that close the terminal while they are read", "Closed,Closed,Closed,Closed"],
    ["formatter misuse", "Closed,Closed,Closed,no error,Closed,InvalidValue,InvalidValue,InvalidValue,InvalidValue,InvalidValue"],
    ["what follows a terminal, in its callbacks", `${Array(13).fill("InCallback").join()},Stale,no error,no error,no error,no error, then t51`],
    ["stale selections", Array(21).fill("Stale").join()],
    ["selection set, and so stale", "Stale,no error"],
    ["selection in freed history", "Stale, needle, gone, n, true"],
    ["search in a screen that went away", "true"],
    ["bad selections", Array(22).fill("InvalidValue").join()],
    ["bad events", Array(38).fill("InvalidValue").join()],
    ["bad gestures", Array(21).fill("InvalidValue").join()],
    ["other objects after close", ["no error", ...Array(26).fill("Closed")].join()],
    ["helpers after close", ["no error", "no error", "no error", ...Array(7).fill("Closed")].join()],
    ["values that close a parser while they are read", "no error,Closed"],
    ["bad values for helpers", Array(47).fill("InvalidValue").join()],
    ["colors that a library is built without", Array(5).fill("Unsupported").join()],
    ["helpers in every callback", '5 times [{"kind":"changeWindowTitle","title":"inside"},{"kind":"fg256","index":9},{"length":1,"width":2},{"r":255,"g":0,"b":0},256,1,"1.1.0"], then end'],
    ["events that close things while they are read", Array(9).fill("Closed").join()],
    ["an event from inside another", "[A a [65;30;97;1;0;1_"],
    ["snapshots after close", "36 Closed, no error, alternate"],
    ["loading in its own terminal's callbacks", "InCallback,no error,no error,Closed, other"],
    ["bad snapshot values", Array(24).fill("InvalidValue").join()],
    ["damaged, cut off, and foreign snapshots", "true, all InvalidValue"],
    ["a snapshot changed while it is loaded", "fine"],
    ["a terminal changed in every way while it loads", "true"],
    ["answers that come too late", "400: 2: true,3: true"],
    ["a second library or helper", "Library,Library,no error"],
  ])("%s", (name, expected) => {
    expect(outcome(name)).toEqual({ code: 0, signal: undefined, out: expected });
  });

  test.each([
    ["bad image values", Array(54).fill("InvalidValue").join()],
    ["layers that close the terminal while they are read", "Closed"],
    ["damaged commands and pictures", "fine"],
    ["bombs", "15 kept, little memory"],
    ["messages on stderr", expect.stringMatching(/^done\n\[warning\]\(libghostty-vt-bun\): a PNG image was refused: .*\n\[warning\]\(kitty_gfx\): [^\n]*$/)],
    ["workers", "without: 0 there, 16 here; with: 4 there, 16 here; 16 after both ended"],
    ["a logger that throws", expect.stringMatching(/^mine(,mine)* after [1-9]$/)],
  ])("images: %s", (name, expected) => {
    expect(outcome(name)).toEqual({ code: 0, signal: undefined, out: expected });
  });

  test("5,000 terminals with images do not grow memory", () => {
    const { before, after } = JSON.parse(outcome("5000 terminals with images").out);
    console.log(`${mode}: ${before} MB before 5,000 terminals with images, ${after} MB after`);
    expect(after - before).toBeLessThan(15);
  }, 60_000);

  test("forgotten terminals with images are freed", () => {
    const { before, after, freed, states } = JSON.parse(outcome("forgotten images").out);
    console.log(`${mode}: ${freed} of 3,500 forgotten terminals with images freed, ${before} MB before, ${after} MB after`);
    expect(freed).toBeGreaterThan(3400);
    expect(states).toBeGreaterThan(3400);
    expect(after - before).toBeLessThan(30);
  }, 60_000);

  test("control: a real crash is noticed", () => {
    // Not from the folder that is removed at the end: Windows on arm64 keeps the folder of a crashed program in use until the tests end.
    const { code, out } = run([...commands[mode](), library, helper, "control: a real crash"], tmpdir());
    expect(code).not.toBe(0);
    expect(out).not.toContain("survived");
  });

  test("5,000 terminals opened, used, and closed do not grow memory", () => {
    const { before, after } = JSON.parse(outcome("5000 cycles").out);
    console.log(`${mode}: ${before} MB before 5,000 cycles, ${after} MB after`);
    expect(after - before).toBeLessThan(15);
  }, 60_000);

  test("5,000 snapshots saved, loaded, and closed do not grow memory", () => {
    const { before, after } = JSON.parse(outcome("5000 snapshots").out);
    console.log(`${mode}: ${before} MB before 5,000 snapshots, ${after} MB after`);
    expect(after - before).toBeLessThan(15);
  }, 60_000);

  test("5,000 terminals with clipboard questions, answered at once, later, and too late, do not grow memory", () => {
    const { before, after } = JSON.parse(outcome("5000 clipboard questions").out);
    console.log(`${mode}: ${before} MB before 5,000 terminals with clipboard questions, ${after} MB after`);
    expect(after - before).toBeLessThan(15);
  }, 60_000);

  test("50,000 uses of the helpers do not grow memory", () => {
    const { before, after } = JSON.parse(outcome("50000 uses of the helpers").out);
    console.log(`${mode}: ${before} MB before 50,000 uses of the helpers, ${after} MB after`);
    expect(after - before).toBeLessThan(15);
  }, 60_000);

  test("forgotten parsers are freed", () => {
    const { before, after, freed } = JSON.parse(outcome("forgotten parsers").out);
    console.log(`${mode}: ${freed} of 3,500 forgotten parsers freed, ${before} MB before, ${after} MB after`);
    expect(freed).toBeGreaterThan(3400);
    expect(after - before).toBeLessThan(30);
  }, 60_000);

  test("5,000 terminals with every callback for what a program tells, pastes of several kinds, and overscan do not grow memory", () => {
    const { before, after } = JSON.parse(outcome("5000 of everything a program can tell").out);
    console.log(`${mode}: ${before} MB before 5,000 terminals that are told everything, ${after} MB after`);
    expect(after - before).toBeLessThan(15);
  }, 60_000);

  test("terminals forgotten with a clipboard question open are freed", () => {
    const { before, after, freed } = JSON.parse(outcome("forgotten with a question open").out);
    console.log(`${mode}: ${freed} of 3,500 terminals forgotten with a question open freed, ${before} MB before, ${after} MB after`);
    expect(freed).toBeGreaterThan(3400);
    expect(after - before).toBeLessThan(30);
  }, 60_000);

  test("terminals forgotten with a callback set are freed", () => {
    const { before, after, freed } = JSON.parse(outcome("5000 forgotten").out);
    console.log(`${mode}: ${freed} of 5,500 forgotten terminals freed, ${before} MB before, ${after} MB after`);
    expect(freed).toBeGreaterThan(5400);
    expect(after - before).toBeLessThan(30);
  }, 60_000);

  test("forgotten formatters are freed, before or after their terminals", () => {
    const { before, after, freed } = JSON.parse(outcome("3000 forgotten formatters").out);
    console.log(`${mode}: ${freed} of 3,500 forgotten formatters freed, ${before} MB before, ${after} MB after`);
    expect(freed).toBeGreaterThan(3400);
    expect(after - before).toBeLessThan(30);
  }, 60_000);

  test("forgotten encoders, searches, gestures, and tracked references are freed, and their terminals too", () => {
    const { before, after, freed, terminals } = JSON.parse(outcome("forgotten input objects").out);
    console.log(`${mode}: ${freed.join(", ")} of 3,500 forgotten input objects of each kind freed, ${before} MB before, ${after} MB after`);
    for (const count of freed) expect(count).toBeGreaterThan(3400);
    expect(terminals).toBeGreaterThan(1700);
    expect(after - before).toBeLessThan(30);
  }, 60_000);

  test("forgotten snapshot decoders are freed, whatever they had loaded, and their terminals too", () => {
    const { before, after, freed, terminals } = JSON.parse(outcome("forgotten decoders").out);
    console.log(`${mode}: ${freed} of 3,500 forgotten decoders freed, ${before} MB before, ${after} MB after`);
    expect(freed).toBeGreaterThan(3400);
    expect(terminals).toBeGreaterThan(2250);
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
      const path = join(work, `${mode}-${to.replace(/\W/g, "")}${extname(library)}`);
      writeFileSync(path, copy);
      // A Mac refuses a library whose signature does not match what is in it.
      if (process.platform === "darwin") expect(run(["codesign", "--force", "--sign", "-", path]).code).toBe(0);
      return path;
    };
    const missing = join(work, `missing${extname(library)}`), text = join(work, `text${extname(library)}`);
    writeFileSync(text, "not a library");
    for (const path of [missing, text, helper]) {
      expect(outcome("double close", path).out).toContain("cannot load libghostty-vt");
    }
    expect(outcome("double close", patched("1.1.0", "2.1.0")).out).toContain("is libghostty-vt 2.1.0");
    expect(outcome("double close", patched("1.1.0", "1.0.2")).out).toContain("is libghostty-vt 1.0.2");
    expect(outcome("double close", patched("1.1.0", "1.2.0")).out).toBe("no error,no error,no error,no error");
    for (const path of [missing, text, library]) {
      expect(outcome("double close", library, path).out).toContain("cannot load the helper of these bindings");
    }
    expect(outcome("double close", patched('"style_id"', '"style_xx"')).out).toContain("does not describe GhosttyCell style_id");
  });
});

describe("a program that only imports these bindings", () => {
  const source = join(import.meta.dir, "program-files.ts");
  const screen = readFileSync(join(import.meta.dir, "program.txt"), "utf8").trim().split("\n");
  const bundle = (format: string): string[] => {
    const folder = join(work, `bundle-${format}`);
    const built = run([process.execPath, "build", "--target=bun", `--format=${format}`, `--outdir=${folder}`, source]);
    if (built.code !== 0) throw new Error(built.out);
    return [process.execPath, join(folder, "program-files.js")];
  };
  const check = (_: string, command: () => string[], last: { aot: boolean; embedded: boolean[] }): void => {
    const { code, out } = run(command());
    expect(out.split("\n")).toEqual([...screen, JSON.stringify({ aot: last.aot }), JSON.stringify({ embedded: last.embedded })]);
    expect(code).toBe(0);
  };

  test.each([
    ["as it is", () => [process.execPath, source], { aot: false, embedded: [false, false] }],
    ["compiled ahead of time", () => [compile(source, "program-aot")], { aot: true, embedded: [true, true] }],
  ])("%s", check, 60_000);

  // These stop when a file that they could need is missing: on Linux the other C library's, and in a folder any platform's.
  test.skipIf(!allBuilt).each([
    ["compiled with the JIT inside", () => [compile(source, "program-jit", ["build", "--compile"])], { aot: false, embedded: [true, true] }],
    ["bundled into a folder", () => bundle("esm"), { aot: false, embedded: [false, false] }],
    ["bundled into a folder as CommonJS", () => bundle("cjs"), { aot: false, embedded: [false, false] }],
  ])("%s", check, 60_000);

  test("says so if it was compiled where the library was not built", () => {
    const copy = join(work, "no-prebuilds");
    cpSync(join(import.meta.dir, "..", "src"), join(copy, "src"), { recursive: true });
    writeFileSync(join(copy, "main.ts"), 'import { Terminal } from "./src/index.ts";\nnew Terminal(20, 2);\n');
    expect(run([compile(join(copy, "main.ts"), "no-library")]).out).toContain(`the native files for ${currentPlatform()} are missing`);
    expect(run([process.execPath, join(copy, "main.ts")]).out).toContain(`the native files for ${currentPlatform()} are missing`);
  }, 60_000);

  test("a library of your own needs only the helper to be built", () => {
    const copy = join(work, "only-helper"), folder = join(copy, "prebuilds", currentPlatform());
    cpSync(join(import.meta.dir, "..", "src"), join(copy, "src"), { recursive: true });
    cpSync(helper, join(folder, basename(helper)));
    writeFileSync(join(copy, "main.ts"), `import { loadLibrary, Terminal } from "./src/index.ts";\nloadLibrary(${JSON.stringify(library)});\nconsole.log(new Terminal(20, 2).cols);\n`);
    expect(run([process.execPath, join(copy, "main.ts")])).toEqual({ code: 0, signal: undefined, out: "20" });
  });
});

test("every platform has a module that imports its files", () => {
  const source = readFileSync(join(import.meta.dir, "..", "src", "platform.ts"), "utf8");
  for (const [platform, files] of Object.entries(PLATFORMS)) {
    expect(source).toContain(`require("./platforms/${platform}.ts")`);
    const module = readFileSync(join(import.meta.dir, "..", "src", "platforms", `${platform}.ts`), "utf8");
    for (const [name, file] of Object.entries(files)) expect(module).toContain(`import ${name} from "../../prebuilds/${platform}/${file}" with { type: "file" };`);
  }
});
