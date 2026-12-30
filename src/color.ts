// Colors: reading them as text, comparing them, and making palettes, with the rules that Ghostty itself has.
import { CString, type Pointer } from "bun:ffi";
import { isSupported } from "./build-info.ts";
import type { Rgb } from "./cell.ts";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native } from "./library.ts";
import { copyBytes, nativeString } from "./text.ts";
import { packColors, packPalette, PALETTE_LENGTH } from "./values.ts";

/** Where the named colors are in a palette. */
export const PaletteIndex = c.COLOR_NAMED;
const NAMED = Object.keys(PaletteIndex).length;

export interface PaletteEntry {
  readonly index: number;
  readonly color: Rgb;
}

export interface X11ColorName {
  /** As in X11's own list, so some colors are there twice: "medium spring green" and "MediumSpringGreen". */
  readonly name: string;
  readonly color: Rgb;
}

export interface PaletteOptions {
  /** The 16 named colors to build on, or all 256 to keep some of the others too. The library's own if left out. */
  readonly base?: readonly Rgb[];
  /** Which of the colors from 16 on to take from `base` as they are. The first 16 always are. */
  readonly skip?: Iterable<number>;
  /**
   * Only has an effect with a light background. By default color 16 is dark and 231 light even then, as programs expect.
   * With this they go from the background to the foreground, as they do with a dark one.
   */
  readonly harmonious?: boolean;
}

const { r: RED, g: GREEN, b: BLUE, SIZE } = c.ColorRgb;

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const written = new Uint8Array(new ArrayBuffer(8)), index = new Uint8Array(new ArrayBuffer(8));

const colorAt = (bytes: Uint8Array, at: number): Rgb => ({ r: bytes[at + RED]!, g: bytes[at + GREEN]!, b: bytes[at + BLUE]! });
const unpack = (bytes: Uint8Array): Rgb[] => Array.from({ length: PALETTE_LENGTH }, (_, i) => colorAt(bytes, i * SIZE));

/** For the functions that have no way to say so themselves: a library without colors gives black, 0, or an empty list. */
function needColors(what: string): void {
  if (!isSupported("color")) throw new GhosttyError("Unsupported", `${what}: not supported by this library`);
}

function read(text: string, what: string, parse: (address: Pointer, length: number) => number): Rgb {
  if (typeof text !== "string") throw new GhosttyError("InvalidValue", `${what} is read from a string`);
  const [address, length] = nativeString(text), result = parse(Number(address) as Pointer, Number(length));
  if (result === c.Result.INVALID_VALUE) throw new GhosttyError("InvalidValue", `not ${what}: ${JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}...` : text)}`);
  check(result, what);
  return colorAt(written, 0);
}

/**
 * Reads a color as it is written in a theme or by a program: `#abc`, `#aabbcc`, or with 3 or 4 digits for each part, the
 * first two also without the `#`, `rgb:ff/80/00`, `rgbi:1.0/0.5/0`, or a name from X11. Throws for anything else.
 */
export const parse = (value: string): Rgb =>
  read(value, "a color", (address, length) => native().symbols.ghostty_color_parse(address, length, written));

/** Only the names from X11, such as `"ForestGreen"` or `"forest green"`. Throws for anything else. */
export const parseX11Color = (name: string): Rgb =>
  read(name, "the name of a color", (address, length) => native().symbols.ghostty_color_parse_x11(address, length, written));

/** Reads a line of a theme: `4=#81a2be`. The number can also be written as `0x4`, `0o4`, or `0b100`. */
export function parsePaletteEntry(value: string): PaletteEntry {
  const color = read(value, "an entry of a palette", (address, length) => native().symbols.ghostty_color_parse_palette_entry(address, length, index, written));
  return { index: index[0]!, color };
}

/** The 256 colors that a new terminal has. */
export function defaultPalette(): Rgb[] {
  needColors("defaultPalette");
  const bytes = new Uint8Array(new ArrayBuffer(PALETTE_LENGTH * SIZE));
  native().symbols.ghostty_color_palette_default(bytes);
  return unpack(bytes);
}

/**
 * Makes the other 240 colors to go with the 16 of a theme, so that programs that use all 256 fit in with it:
 *
 *     terminal.defaultColorPalette = color.generatePalette(theme.background, theme.foreground, { base: theme.colors });
 */
export function generatePalette(background: Rgb, foreground: Rgb, options: PaletteOptions = {}): Rgb[] {
  if (typeof options !== "object" || options === null) throw new GhosttyError("InvalidValue", "the options must be an object");
  const { base, skip = [], harmonious = false } = options;
  const from = packColors([background], "background"), to = packColors([foreground], "foreground");
  const whole = base?.length === NAMED ? [...base, ...defaultPalette().slice(NAMED)] : base;
  const colors = whole === undefined ? null : packPalette(whole, "base");
  const mask = new Uint8Array(new ArrayBuffer(c.ColorPaletteMask.SIZE));
  if (typeof skip !== "object" || skip === null || !(Symbol.iterator in skip)) throw new GhosttyError("InvalidValue", "skip must be a list of numbers");
  for (const wanted of skip) mask[checkInteger(wanted, 0, PALETTE_LENGTH - 1, "skip") >> 3]! |= 1 << (wanted & 7);
  checkFlag(harmonious, "harmonious");
  needColors("generatePalette");
  const bytes = new Uint8Array(new ArrayBuffer(PALETTE_LENGTH * SIZE));
  native().symbols.ghostty_color_palette_generate(colors, mask, from, to, harmonious, bytes);
  return unpack(bytes);
}

/** Every name that `parse` knows, in X11's order. It is a new list each time, so keep it if you need it often. */
export function x11ColorNames(): X11ColorName[] {
  needColors("x11ColorNames");
  const { symbols } = native(), at = c.ColorX11Entry, count = Number(symbols.ghostty_color_x11_name_count());
  const bytes = copyBytes(Number(symbols.ghostty_color_x11_names()) as Pointer, count * at.SIZE), view = new DataView(bytes.buffer);
  return Array.from({ length: count }, (_, i) => ({
    name: String(new CString(Number(view.getBigUint64(i * at.SIZE + at.name, true)) as Pointer)),
    color: colorAt(bytes, i * at.SIZE + at.color),
  }));
}

// A program may want these for every cell of every frame, so they are worked out here. The library's `luminance` is a sum
// with one part for each of r, g, and b, and it says what the 3 * 256 parts are. So the results are its own, to the last bit.
let parts: Float64Array | undefined;

function luminanceParts(): Float64Array {
  needColors("luminance");
  const made = new Float64Array(3 * 256), one = new Uint8Array(new ArrayBuffer(SIZE));
  [RED, GREEN, BLUE].forEach((channel, i) => {
    one.fill(0);
    for (let value = 0; value < 256; value++) {
      one[channel] = value;
      made[i * 256 + value] = native().symbols.ghostty_color_luminance(one);
    }
  });
  return made;
}

function checkColor(color: Rgb): Rgb {
  if (typeof color !== "object" || color === null) throw new GhosttyError("InvalidValue", "expected a color like { r: 255, g: 128, b: 0 }");
  const { r, g, b } = color;
  checkInteger(r, 0, 255, "r");
  checkInteger(g, 0, 255, "g");
  checkInteger(b, 0, 255, "b");
  return { r, g, b };
}

/** How light a color is, from 0 for black to 1 for white, as WCAG defines it. */
export function luminance(color: Rgb): number {
  const { r, g, b } = checkColor(color);
  parts ??= luminanceParts();
  return parts[r]! + parts[256 + g]! + parts[512 + b]!;
}

/** How light a color looks, from 0 to 1. Ghostty calls a background light when this is over 0.5. */
export function perceivedLuminance(color: Rgb): number {
  const { r, g, b } = checkColor(color);
  return 0.299 * (r / 255) + 0.587 * (g / 255) + 0.114 * (b / 255);
}

/** How well two colors can be told apart, from 1 for the same color to 21 for black and white. WCAG asks for 4.5 for text. */
export function contrast(a: Rgb, b: Rgb): number {
  const one = luminance(a), other = luminance(b);
  return (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
}
