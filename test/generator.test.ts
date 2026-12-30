import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate, readMarks } from "../scripts/generate.ts";
import { compare, parseHeader, readSurface } from "../scripts/surface.ts";

const work = mkdtempSync(join(tmpdir(), "libghostty-vt-bun-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

// A small made-up library, in the shapes the real one uses.
const HEADER = `
#define GHOSTTY_VT_VERSION_MAJOR 1
#define GHOSTTY_VT_VERSION_MINOR 4
#define GHOSTTY_VT_VERSION_PATCH 0
#define GHOSTTY_API __attribute__((visibility("default")))
#define GHOSTTY_MODE_INSERT (ghostty_mode_new(4, true)) /**< Insert */
#define GHOSTTY_MODE_ORIGIN (ghostty_mode_new(6, false))
#define GHOSTTY_MODS_SHIFT (1 << 0)
#define GHOSTTY_MODS_CTRL (1u << 1)
#define GHOSTTY_MODS_BOTH \\
  (GHOSTTY_MODS_SHIFT | GHOSTTY_MODS_CTRL)
#define GHOSTTY_FORMATTER_EXTRAS_ALL 0xFFFu
#define GHOSTTY_STYLE_FLAG_BOLD ((GhosttyStyleFlags)(1u << 0))
/* GHOSTTY_API void ghostty_in_a_comment(void); */
typedef struct GhosttyThingImpl* GhosttyThing;
typedef void (*GhosttyReplyFn)(const GhosttyReply* reply);
typedef struct {
  const void* ctx; /**< For the library */
  GhosttyReplyFn reply;
} GhosttyRequest;
typedef struct GhosttyWriter GhosttyWriter;
struct GhosttyWriter {
  GhosttyReplyFn write;
};
GHOSTTY_API GhosttyResult ghostty_thing_new(const GhosttyAllocator *allocator,
                                            GhosttyThing* out, // the new one
                                            size_t limit);
GHOSTTY_DEPRECATED("use another") GHOSTTY_API void ghostty_thing_free(GhosttyThing thing);
GHOSTTY_API bool ghostty_thing_move(GhosttyThing thing, GhosttyPoint to);
GHOSTTY_API GhosttyResult ghostty_thing_set(GhosttyThing thing, GhosttyThingOption option, const void* value);
GHOSTTY_API const char* ghostty_name(void);
`;
const enumeration = (prefix: string, values: Record<string, number>, keys?: object) =>
  ({ kind: "enum", size: 4, align: 4, underlying: "i32", prefix, values, ...(keys && { keys }) });
const TYPES = {
  GhosttyThing: { kind: "opaque", size: 8, align: 8 },
  GhosttyResult: enumeration("GHOSTTY_", { SUCCESS: 0, RESULT_MAX_VALUE: 2147483647 }),
  GhosttyThingOption: enumeration("GHOSTTY_THING_OPT_", { BELL: 1, COLOR: 2, REQUEST: 3 }, { BELL: { direction: "in", type: "GhosttyBellFn" }, COLOR: { direction: "in", type: "GhosttyColor" }, REQUEST: { direction: "in", type: "GhosttyRequest" } }),
  GhosttyPoint: { kind: "struct", size: 4, align: 2, fields: { x: { offset: 0, size: 2, type: "u16" }, y: { offset: 2, size: 2, type: "u16" } } },
  GhosttyColor: { kind: "struct", size: 16, align: 8, fields: { size: { offset: 0, size: 8, type: "u64" }, index: { offset: 8, size: 1, type: "u8" } } },
  GhosttyBellFn: { kind: "callback", size: 8, align: 8, params: [{ type: "GhosttyThing" }, { type: "pointer", elem: "opaque", const: false }], return: { type: "void" } },
  GhosttyRequest: { kind: "struct", size: 16, align: 8, fields: { ctx: { offset: 0, size: 8, type: "pointer", elem: "opaque", const: true }, reply: { offset: 8, size: 8, type: "pointer", elem: "function", const: true } } },
  GhosttyReplyFn: { kind: "callback", size: 8, align: 8, params: [{ type: "pointer", elem: "GhosttyReply", const: true }], return: { type: "void" } },
  GhosttyReply: { kind: "struct", size: 1, align: 1, fields: { ok: { offset: 0, size: 1, type: "bool" } } },
  GhosttyCell: { kind: "packed", size: 8, align: 8, underlying: "u64", bits: { wide: { lsb: 42, width: 2, type: "u2" } } },
  GhosttyUnused: { kind: "struct", size: 1, align: 1, fields: { x: { offset: 0, size: 1, type: "u8" } } },
};
const MARKS = "- First: `thing_new`, `thing_free`, `name`\n- Second: `thing_move` (H), `thing_set`\n";

let count = 0;
type Edit = (types: Record<string, any>) => void;
/** Writes the made-up library's source to a new folder, changed as asked. */
function source(header = HEADER, edit: Edit = () => {}): string {
  const folder = join(work, String(count++));
  const types = structuredClone(TYPES);
  edit(types);
  mkdirSync(join(folder, "include", "ghostty", "vt"), { recursive: true });
  mkdirSync(join(folder, "src", "terminal", "c", "abi"), { recursive: true });
  writeFileSync(join(folder, "include", "ghostty", "vt", "thing.h"), header);
  writeFileSync(join(folder, "src", "terminal", "c", "abi", "linux.json"), JSON.stringify({ schema: 1, abi: { pointer_size: 8 }, types }));
  return folder;
}
const original = source();

describe("the comparison", () => {
  const differences = (header: string, edit?: Edit) => compare(readSurface(original), readSurface(source(header, edit)));
  const none = { added: [], removed: [], changed: [] };

  test("the same library has no differences", () => {
    expect(differences(HEADER)).toEqual(none);
  });

  test("additions are only additions", () => {
    const header = `${HEADER}#define GHOSTTY_MODE_NEW (ghostty_mode_new(9, false))\nGHOSTTY_API void ghostty_new(void);\n`;
    expect(differences(header, (types) => {
      types["GhosttyNew"] = TYPES.GhosttyPoint;
      types["GhosttyThingOption"].values.NEW = 4;
      types["GhosttyThingOption"].keys.NEW = { direction: "in", type: "bool" };
      types["GhosttyResult"].values.NEW = -1;
      // It starts with its own size, so it may grow.
      types["GhosttyColor"].fields.more = { offset: 16, size: 8, type: "u64" };
      types["GhosttyColor"].size = 24;
    })).toEqual({
      ...none,
      added: ["constant GHOSTTY_MODE_NEW", "field GhosttyColor.more", "function ghostty_new", "key GhosttyThingOption.NEW", "struct GhosttyNew", "value GhosttyResult.NEW"],
    });
  });

  test("bits that move are not a change, because they are read at load", () => {
    expect(differences(HEADER, (types) => { types["GhosttyCell"].bits.wide.lsb = 7; })).toEqual(none);
  });

  test.each<[string, string, Edit]>([
    ["function ghostty_name", "GHOSTTY_API const char* ghostty_name(void);", () => {}],
    ["constant GHOSTTY_MODE_ORIGIN", "#define GHOSTTY_MODE_ORIGIN (ghostty_mode_new(6, false))", () => {}],
    ["struct GhosttyUnused", "", (types) => { delete types["GhosttyUnused"]; }],
    ["value GhosttyResult.SUCCESS", "", (types) => { delete types["GhosttyResult"].values.SUCCESS; }],
    ["key GhosttyThingOption.COLOR", "", (types) => { delete types["GhosttyThingOption"].values.COLOR; }],
    ["field GhosttyColor.index", "", (types) => { delete types["GhosttyColor"].fields.index; }],
    ["bits GhosttyCell.wide", "", (types) => { delete types["GhosttyCell"].bits.wide; }],
  ])("removed: %s", (name, line, edit) => {
    expect(differences(HEADER.replace(line, ""), edit)).toEqual({ ...none, removed: [name] });
  });

  test.each<[string, [string, string], Edit]>([
    ["function ghostty_thing_new", ["size_t limit", "uint32_t limit"], () => {}],
    ["function ghostty_thing_free", ["void ghostty_thing_free", "bool ghostty_thing_free"], () => {}],
    ["constant GHOSTTY_MODE_INSERT", ["(4, true)", "(4, false)"], () => {}],
    ["key GhosttyThingOption.BELL", ["", ""], (types) => { types["GhosttyThingOption"].values.BELL = 9; }],
    ["key GhosttyThingOption.COLOR", ["", ""], (types) => { types["GhosttyThingOption"].keys.COLOR.type = "u32"; }],
    ["field GhosttyPoint.y", ["", ""], (types) => { types["GhosttyPoint"].fields.y.offset = 1; }],
    ["struct GhosttyPoint", ["", ""], (types) => { types["GhosttyPoint"].size = 8; }],
    ["constant GHOSTTY_FORMATTER_EXTRAS_ALL", ["0xFFFu", "0x7FFu"], () => {}],
    ["field GhosttyPoint.z", ["", ""], (types) => { types["GhosttyPoint"].fields.z = { offset: 3, size: 1, type: "u8" }; }],
    ["field GhosttyColor.pad", ["", ""], (types) => { types["GhosttyColor"].fields.pad = { offset: 9, size: 1, type: "u8" }; }],
    ["field GhosttyRequest.reply", ["GhosttyReplyFn reply;", "GhosttyBellFn reply;"], () => {}],
    ["callback GhosttyBellFn", ["", ""], (types) => { types["GhosttyBellFn"].params.pop(); }],
    ["bits GhosttyCell.wide", ["", ""], (types) => { types["GhosttyCell"].bits.wide.width = 3; }],
  ])("changed: %s", (name, [from, to], edit) => {
    const result = differences(HEADER.replace(from, to), edit);
    expect({ ...result, changed: result.changed.map((line) => line.split(":")[0]) }).toEqual({ ...none, changed: [name] });
  });

  test("the command fails for a removal and a change, and passes additions", () => {
    const run = (after: string) => {
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "scripts", "compare.ts"), original, after], { stdout: "pipe", stderr: "pipe" });
      return [result.exitCode, result.stdout.toString().trim().split("\n").at(-1)];
    };
    const incompatible = [1, "Not compatible: the bindings need a change by hand."];
    expect(run(source(`${HEADER}GHOSTTY_API void ghostty_new(void);`))).toEqual([0, "Only additions."]);
    expect(run(source(HEADER.replace("GHOSTTY_API const char* ghostty_name(void);", "")))).toEqual(incompatible);
    expect(run(source(HEADER.replace("size_t limit", "int limit")))).toEqual(incompatible);
  });
});

describe("the generator", () => {
  const surface = readSurface(original);

  test("writes tables that say what the source says", async () => {
    const file = join(work, "generated.ts");
    writeFileSync(file, generate(surface, readMarks(MARKS)));
    expect({ ...(await import(file)) }).toEqual({
      MAJOR: 1,
      MINOR: 4,
      FIRST: {
        ghostty_thing_new: { args: ["ptr", "ptr", "usize"], returns: "i32" },
        ghostty_thing_free: { args: ["ptr"], returns: "void" },
        ghostty_name: { args: [], returns: "cstring" },
      },
      FIRST_BY_VALUE: {},
      SECOND: { ghostty_thing_set: { args: ["ptr", "i32", "ptr"], returns: "i32" } },
      SECOND_BY_VALUE: { ghostty_thing_move: { args: ["ptr", "ptr"], returns: "bool" } },
      CALLBACKS: { BellFn: { args: ["ptr", "ptr"], returns: "void" }, ReplyFn: { args: ["ptr"], returns: "void" } },
      Color: { SIZE: 16, size: 0, index: 8 },
      Point: { SIZE: 4, x: 0, y: 2 },
      Reply: { SIZE: 1, ok: 0 },
      Request: { SIZE: 16, ctx: 0, reply: 8 },
      Result: { SUCCESS: 0 },
      ThingOption: { BELL: 1, COLOR: 2, REQUEST: 3 },
      MODE: { INSERT: 0x8004, ORIGIN: 6 },
      COLOR_NAMED: {},
      DA: {},
      MODS: { SHIFT: 1, CTRL: 2, BOTH: 3 },
      KITTY_KEY: {},
      FORMATTER: { EXTRAS_ALL: 0xfff },
    });
  });

  test("stops for a function with no mark, and for a mark with no function", () => {
    expect(() => generate(surface, readMarks(MARKS.replace(", `name`", "")))).toThrow("mark these in docs/SURFACE.md first: ghostty_name");
    expect(() => generate(surface, readMarks(MARKS + "- Later: `gone`\n"))).toThrow("the library does not have: ghostty_gone");
    expect(() => readMarks(MARKS + "- Later: `name`\n")).toThrow("lists name twice");
  });

  test("stops for anything it cannot read, rather than leave it out", () => {
    expect(() => parseHeader("GHOSTTY_API void ghostty_odd(void (*callback)(int));")).toThrow("cannot read the function");
    expect(() => parseHeader("GHOSTTY_API void ghostty_odd(int);")).toThrow('cannot read the parameter "int"');
    for (const odd of ["(1 + 2)", "-1", "((1 | 2) << 3)", "(1 << (2 | 1))", "((1 | 2)) << 3", "((1 | 2) | 4) << 3", "1 << ((2 | 1))", "GHOSTTY_UNKNOWN"]) {
      expect(() => parseHeader(`#define GHOSTTY_ODD ${odd}\n`)).toThrow("cannot read the constant GHOSTTY_ODD");
    }
    expect(() => generate({ ...surface, functions: parseHeader("GHOSTTY_API void ghostty_name(wchar_t letter);").functions }, readMarks("- First: `name`"))).toThrow("does not describe wchar_t");
  });

  test("finds the callback a struct field holds, wherever the struct is named", () => {
    expect([...surface.callbackFields]).toEqual([["GhosttyRequest.reply", "GhosttyReplyFn"], ["GhosttyWriter.write", "GhosttyReplyFn"]]);
  });

  test("stops for a struct field that holds a callback the headers do not name", () => {
    expect(() => generate({ ...surface, callbackFields: new Map() }, readMarks(MARKS))).toThrow("which callback GhosttyRequest.reply holds");
  });

  test("--check never writes, wherever it stands", () => {
    // A copy, so that a mistake here cannot overwrite the committed file.
    const copy = join(work, "copy"), script = join(copy, "scripts", "generate.ts"), target = join(copy, "src", "generated.ts");
    cpSync(join(import.meta.dir, "..", "scripts"), join(copy, "scripts"), { recursive: true });
    mkdirSync(join(copy, "src"));
    mkdirSync(join(copy, "docs"));
    writeFileSync(join(copy, "docs", "SURFACE.md"), MARKS);
    writeFileSync(target, "stale");
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe" }).exitCode;
    for (const args of [["--check", original], [original, "--check"], ["--chekc", original], [original, original]]) {
      expect(run(...args)).not.toBe(0);
      expect(readFileSync(target, "utf8")).toBe("stale");
    }
    expect(run(original)).toBe(0);
    expect(run(original, "--check")).toBe(0);
  });

  test("the committed file is made for the marks in docs/SURFACE.md", async () => {
    const marks = readMarks(await Bun.file(join(import.meta.dir, "..", "docs", "SURFACE.md")).text());
    const { FIRST, FIRST_BY_VALUE, SECOND, SECOND_BY_VALUE } = await import("../src/generated.ts");
    const marked = (mark: string) => [...marks].filter(([, given]) => given === mark).map(([name]) => name).sort();
    expect(Object.keys({ ...FIRST, ...FIRST_BY_VALUE }).sort()).toEqual(marked("First"));
    expect(Object.keys({ ...SECOND, ...SECOND_BY_VALUE }).sort()).toEqual(marked("Second"));
  });
});
