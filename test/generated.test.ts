import { expect, test } from "bun:test";
import { dlopen } from "bun:ffi";
import * as generated from "../src/generated.ts";
import { FIRST, SECOND } from "../src/generated.ts";
import { nativeFiles } from "../src/platform.ts";
import type { Type } from "../scripts/surface.ts";

const { library } = nativeFiles();
const about = dlopen(library, { ghostty_type_json: FIRST.ghostty_type_json, ghostty_version: FIRST.ghostty_version }).symbols;
const { types } = JSON.parse(String(about.ghostty_type_json())) as { types: Record<string, Type> };

/** The tables that describe a type, by the type's name. */
const { MAJOR, MINOR, FIRST: _1, FIRST_BY_VALUE, SECOND: _2, SECOND_BY_VALUE, CALLBACKS, MODE, COLOR_NAMED, DA, MODS, KITTY_KEY, FORMATTER, ...tables } = generated;

test("every number is what the loaded library reports", () => {
  expect(String(about.ghostty_version()).startsWith(`${MAJOR}.${MINOR}.`)).toBe(true);
  let compared = 0;
  for (const [name, table] of Object.entries(tables)) {
    const type = types[`Ghostty${name}`];
    const reported: Record<string, number> = type?.values !== undefined ? { ...type.values } : { SIZE: type?.size ?? -1 };
    for (const [field, { offset }] of Object.entries(type?.fields ?? {})) reported[field] = offset;
    for (const value of Object.keys(reported)) if (value.endsWith("MAX_VALUE")) delete reported[value];
    expect<object>({ name, ...table }).toEqual({ name, ...reported });
    compared += Object.keys(table).length;
  }
  expect(compared).toBeGreaterThan(800);
  for (const [name, { args }] of Object.entries(CALLBACKS)) expect<unknown[]>([name, args.length]).toEqual([name, types[`Ghostty${name}`]?.params?.length ?? -1]);
});

test("the loaded library has every function", () => {
  // dlopen throws for a function that is missing.
  const byValue = Object.fromEntries(Object.keys({ ...FIRST_BY_VALUE, ...SECOND_BY_VALUE }).map((name) => [name, { args: [], returns: "void" as const }]));
  const all = { ...FIRST, ...SECOND, ...byValue };
  expect(Object.keys(dlopen(library, all).symbols).sort()).toEqual(Object.keys(all).sort());
  expect(Object.keys(all).length).toBe(38 + 105);
});

test("the packed names in Row.data follow the library's order", () => {
  const { CellWide, SgrUnderline } = generated;
  expect(Object.keys(CellWide)).toEqual(["NARROW", "WIDE", "SPACER_TAIL", "SPACER_HEAD"]);
  expect(Object.keys(SgrUnderline)).toEqual(["NONE", "SINGLE", "DOUBLE", "CURLY", "DOTTED", "DASHED"]);
  for (const names of [CellWide, SgrUnderline]) expect<number[]>(Object.values(names)).toEqual(Object.keys(names).map((_, i) => i));
});

test("modes are packed as the headers do it", () => {
  expect([MODE.INSERT, MODE.CURSOR_KEYS, MODE.BRACKETED_PASTE]).toEqual([0x8004, 1, 2004]);
  expect(DA.CONFORMANCE_VT220).toBe(62);
});

test("the named colors are where the headers put them", () => {
  expect(Object.keys(COLOR_NAMED).slice(0, 8)).toEqual(["BLACK", "RED", "GREEN", "YELLOW", "BLUE", "MAGENTA", "CYAN", "WHITE"]);
  expect(Object.values<number>(COLOR_NAMED)).toEqual(Array.from({ length: 16 }, (_, i) => i));
});

test("flags have the values the headers give", () => {
  expect([MODS.SHIFT, MODS.CTRL, MODS.SUPER_SIDE]).toEqual([1, 2, 512]);
  expect([KITTY_KEY.DISAMBIGUATE, KITTY_KEY.ALL]).toEqual([1, 31]);
  expect([FORMATTER.EXTRA_CHARSETS, FORMATTER.EXTRAS_NONE, FORMATTER.EXTRAS_ALL]).toEqual([2048, 0, 4095]);
  expect<number>(FORMATTER.EXTRAS_DEFAULT).toBe(FORMATTER.EXTRA_PALETTE | FORMATTER.EXTRA_STYLE | FORMATTER.EXTRA_HYPERLINK);
});
