// The parsers and helpers that need no terminal, in the official WebAssembly build of the library.
import type { color, osc, Rgb, sgr } from "../src/index.ts";
import * as c from "../src/generated.ts";
import { bytes, fn, offset, scratch, view } from "./wasm.ts";

const encoder = new TextEncoder();
/** Copies this to where the library can read it. Good until the next call. */
const INPUT = 256 * 1024, input = fn("wasm_alloc")(INPUT);
function put(data: string | Uint8Array | readonly number[], width: 1 | 2 | 4 = 1): number {
  const values = typeof data === "string" ? encoder.encode(data) : data;
  if (values.length * width > INPUT) throw new Error("too long for this test");
  if (width === 1) bytes(input, values.length).set(values);
  else values.forEach((value, i) => (width === 2 ? view().setUint16(input + i * 2, value, true) : view().setUint32(input + i * 4, value, true)));
  return input;
}
const length = (text: string): number => encoder.encode(text).length;
const rgb = (at: number): Rgb => ({ r: view().getUint8(at), g: view().getUint8(at + 1), b: view().getUint8(at + 2) });
const putRgb = (at: number, { r, g, b }: Rgb): number => {
  bytes(at, 3).set([r, g, b]);
  return at;
};
const camel = (name: string): string => name.toLowerCase().replace(/_(.)/g, (_, next: string) => next.toUpperCase());
const nameOf = (table: Record<string, number>, number: number): string => camel(Object.entries(table).find(([, value]) => value === number)![0]);

const parsed = (result: number, at: number): Rgb | null => (result === c.Result.SUCCESS ? rgb(at) : null);

/** A color, or `null` for what is not one. */
export const parseColor = (text: string): Rgb | null => parsed(fn("color_parse")(put(text), length(text), scratch), scratch);
export const parseX11Color = (text: string): Rgb | null => parsed(fn("color_parse_x11")(put(text), length(text), scratch), scratch);
export function parsePaletteEntry(text: string): color.PaletteEntry | null {
  const found = parsed(fn("color_parse_palette_entry")(put(text), length(text), scratch + 8, scratch), scratch);
  return found && { index: view().getUint8(scratch + 8), color: found };
}

const readPalette = (at: number): Rgb[] => Array.from({ length: 256 }, (_, i) => rgb(at + i * 3));
export function defaultPalette(): Rgb[] {
  fn("color_palette_default")(scratch);
  return readPalette(scratch);
}
export function generatePalette(background: Rgb, foreground: Rgb, base: readonly Rgb[] | null, skip: readonly number[], harmonious: boolean): Rgb[] {
  const mask = scratch + 1024, from = scratch + 2048;
  bytes(mask, 32).fill(0);
  for (const index of skip) view().setUint8(mask + (index >> 3), view().getUint8(mask + (index >> 3)) | (1 << (index & 7)));
  base?.forEach((color, i) => putRgb(from + i * 3, color));
  fn("color_palette_generate")(base === null ? 0 : from, mask, putRgb(scratch + 1100, background), putRgb(scratch + 1104, foreground), Number(harmonious), scratch);
  return readPalette(scratch);
}

export const luminance = (color: Rgb): number => fn("color_luminance")(putRgb(scratch, color));
export const perceivedLuminance = (color: Rgb): number => fn("color_perceived_luminance")(putRgb(scratch, color));
export const contrast = (a: Rgb, b: Rgb): number => fn("color_contrast")(putRgb(scratch, a), putRgb(scratch + 8, b));

export function x11ColorNames(): { name: string; color: Rgb }[] {
  const first = fn("color_x11_names")(), size = 8; // A 32-bit pointer and three bytes.
  return Array.from({ length: fn("color_x11_name_count")() }, (_, i) => {
    const at = first + i * size, name = view().getUint32(at + offset("ColorX11Entry", "name"), true);
    let end = name;
    while (view().getUint8(end) !== 0) end++;
    return { name: new TextDecoder().decode(bytes(name, end - name).slice()), color: rgb(at + offset("ColorX11Entry", "color")) };
  });
}

export const codepointWidth = (codepoint: number): number => fn("unicode_codepoint_width")(codepoint);
/** In UTF-16 units, as the package counts. */
export function graphemeWidth(text: string): { length: number; width: number } {
  const points = Array.from(text, (character) => character.codePointAt(0)!);
  const count = fn("unicode_grapheme_width")(put(points, 4), points.length, scratch);
  return { length: String.fromCodePoint(...points.slice(0, count)).length, width: view().getUint8(scratch) };
}

const number = (at: number): number => view().getUint32(at, true);

/** Every attribute, or `null` if the library does not take the parameters. */
export function attributes(params: readonly number[], separators?: string): unknown[] | null {
  fn("sgr_new")(0, scratch);
  const parser = number(scratch), out = scratch + 64, value = out + offset("SgrAttribute", "value"), found: unknown[] = [];
  const at = put(params, 2), seps = separators === undefined ? 0 : scratch + 1024;
  if (separators !== undefined) bytes(seps, separators.length).set(encoder.encode(separators));
  const list = (name: "full" | "partial"): number[] => {
    const from = number(value + offset("SgrUnknown", `${name}_ptr`));
    return Array.from({ length: number(value + offset("SgrUnknown", `${name}_len`)) }, (_, i) => view().getUint16(from + i * 2, true));
  };
  const result = fn("sgr_set_params")(parser, at, seps, params.length);
  while (result === c.Result.SUCCESS && fn("sgr_next")(parser, out)) {
    const kind = nameOf(c.SgrAttributeTag, number(out)) as sgr.Attribute["kind"];
    if (kind === "unknown") found.push({ kind, full: list("full"), partial: list("partial") });
    else if (kind === "underline") found.push({ kind, underline: nameOf(c.SgrUnderline, number(value)) });
    else if (/^direct|^underlineColor$/.test(kind)) found.push({ kind, color: rgb(value) });
    else if (/\d$/.test(kind)) found.push({ kind, index: view().getUint8(value) });
    else found.push({ kind });
  }
  fn("sgr_free")(parser);
  return result === c.Result.SUCCESS ? found : null;
}

/** The command of one whole sequence. */
export function command(sequence: Uint8Array, terminator: number, unknownMaxBytes: number): unknown {
  fn("osc_new")(0, scratch);
  const parser = number(scratch), D = c.OscCommandData;
  view().setUint32(scratch, unknownMaxBytes, true);
  fn("osc_set")(parser, c.OscOption.UNKNOWN_MAX_BYTES, scratch);
  for (const byte of sequence) fn("osc_next")(parser, byte);
  const found = fn("osc_end")(parser, terminator), kind = nameOf(c.OscCommandType, fn("osc_command_type")(found)) as osc.Command["kind"];
  const data = (key: number): number => {
    if (fn("osc_command_data")(found, key, scratch) !== c.Result.SUCCESS) throw new Error("no such data");
    return scratch;
  };
  const text = (key: number): Uint8Array => bytes(number(data(key) + offset("String", "ptr")), number(scratch + offset("String", "len"))).slice();
  const result = kind === "changeWindowTitle" ? { kind, title: new TextDecoder("utf-8", { ignoreBOM: true }).decode(text(D.CHANGE_WINDOW_TITLE_STR)) }
    : kind === "unknown" ? { kind, content: text(D.UNKNOWN_CONTENT), truncated: view().getUint8(data(D.UNKNOWN_TRUNCATED)) !== 0, terminator: number(data(D.UNKNOWN_TERMINATOR)) === c.OscTerminator.BEL ? "bel" : "st" }
      : { kind: (kind as string) === "conemuGuimacro" ? "conemuGuiMacro" : kind };
  fn("osc_free")(parser);
  return result;
}

/** What `build_info` says for a key whose value is a yes or no. */
export function buildFlag(key: number): boolean {
  fn("build_info")(key, scratch);
  return view().getUint8(scratch) !== 0;
}
