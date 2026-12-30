// What a cell is once it is copied out of the library, and how to read one from the library's packed form.
import * as c from "./generated.ts";
import type { BitField, Layout } from "./layout.ts";

// What the loops over cells use. Looking a number up in its table for every cell is measurably slower.
const { CODEPOINT: TAG_CODEPOINT, CODEPOINT_GRAPHEME: TAG_GRAPHEME, BG_COLOR_PALETTE: TAG_BG_PALETTE, BG_COLOR_RGB: TAG_BG_RGB } = c.CellContentTag;
const { fg_color: STYLE_FG, bg_color: STYLE_BG, underline_color: STYLE_UNDERLINE_COLOR, flags: STYLE_FLAGS } = c.Style;
const { tag: COLOR_TAG, value: COLOR_VALUE } = c.StyleColor;
const { NONE: COLOR_IS_NONE, PALETTE: COLOR_IS_PALETTE } = c.StyleColorTag;
const { r: RED, g: GREEN, b: BLUE } = c.ColorRgb;

// How `Row.data` packs a color and the flags. Documented on `Row.data`.
const COLOR_PALETTE = 1 << 24, COLOR_RGB = 2 << 24;
const UNDERLINE_SHIFT = 8, WIDE_SHIFT = 16, JOINED = 1 << 20, UNDERLINE_COLOR = 1 << 21;
export const PER_CELL = 4;

export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** A color as the program asked for it: a palette index, an exact color, or `null` for the default. */
export type StyleColor = number | Rgb | null;
export type Underline = "none" | "single" | "double" | "curly" | "dotted" | "dashed";
/** `spacerTail` follows a wide character. `spacerHead` ends a line whose next character was too wide to fit. */
export type CellWide = "narrow" | "wide" | "spacerTail" | "spacerHead";

const UNDERLINES: readonly Underline[] = ["none", "single", "double", "curly", "dotted", "dashed"];
const WIDES: readonly CellWide[] = ["narrow", "wide", "spacerTail", "spacerHead"];

/** Cells as copied out of the library. Not changed once a Row or a Cell has them. */
export interface CellsCopy {
  readonly data: Uint32Array;
  readonly palette: readonly Rgb[];
  /** Text of the cells that hold more than one code point, by where the cell starts in `data`. */
  joined: Map<number, string> | null;
  /** By where the cell starts in `data`. */
  underlineColors: Map<number, number> | null;
}

const rgb = (color: number): Rgb => ({ r: (color >>> 16) & 0xff, g: (color >>> 8) & 0xff, b: color & 0xff });
const styleColor = (color: number): StyleColor => (color === 0 ? null : color < COLOR_RGB ? color & 0xff : rgb(color));

/** How a cell looks. */
export class Style {
  readonly #copy: CellsCopy;
  readonly #at: number;
  readonly #flags: number;

  constructor(copy: CellsCopy, at: number) {
    this.#copy = copy;
    this.#at = at;
    this.#flags = copy.data[at + 3]!;
  }

  get bold(): boolean { return (this.#flags & 1) !== 0; }
  get italic(): boolean { return (this.#flags & 2) !== 0; }
  get faint(): boolean { return (this.#flags & 4) !== 0; }
  get blink(): boolean { return (this.#flags & 8) !== 0; }
  get inverse(): boolean { return (this.#flags & 16) !== 0; }
  get invisible(): boolean { return (this.#flags & 32) !== 0; }
  get strikethrough(): boolean { return (this.#flags & 64) !== 0; }
  get overline(): boolean { return (this.#flags & 128) !== 0; }
  get underline(): Underline { return UNDERLINES[(this.#flags >>> UNDERLINE_SHIFT) & 7] ?? "single"; }
  get fgColor(): StyleColor { return styleColor(this.#copy.data[this.#at + 1]!); }
  get bgColor(): StyleColor { return styleColor(this.#copy.data[this.#at + 2]!); }
  get underlineColor(): StyleColor {
    return (this.#flags & UNDERLINE_COLOR) === 0 ? null : styleColor(this.#copy.underlineColors!.get(this.#at)!);
  }
}

/** One cell. It keeps the values it had when it was read, so it is safe to hold on to. */
export class Cell {
  readonly x: number;
  readonly #copy: CellsCopy;
  readonly #at: number;

  constructor(copy: CellsCopy, x: number, at: number) {
    this.x = x;
    this.#copy = copy;
    this.#at = at;
  }

  /** Everything in the cell, such as a letter with its accents or a joined emoji. Empty if there is no text. */
  get text(): string {
    const { data, joined } = this.#copy;
    if ((data[this.#at + 3]! & JOINED) !== 0) return joined!.get(this.#at)!;
    const codepoint = data[this.#at]!;
    return codepoint === 0 ? "" : String.fromCodePoint(codepoint);
  }

  /** The text color with the palette applied. `null` means the default. Bold does not change it. */
  get fgColor(): Rgb | null { return this.#color(1); }
  /** The background color with the palette applied. `null` means the default. */
  get bgColor(): Rgb | null { return this.#color(2); }
  get wide(): CellWide { return WIDES[(this.#copy.data[this.#at + 3]! >>> WIDE_SHIFT) & 3]!; }
  get style(): Style { return new Style(this.#copy, this.#at); }

  #color(part: number): Rgb | null {
    const color = this.#copy.data[this.#at + part]!;
    return color === 0 ? null : color < COLOR_RGB ? this.#copy.palette[color & 0xff]! : rgb(color);
  }
}

/** Where the rest of a cell comes from, for what does not fit in its 64 bits. `x` is its column in the copy. */
export interface CellSource {
  /** Writes the cell's GhosttyStyle into `style`. */
  readStyle(x: number): void;
  readText(x: number): string;
}

/** Scratch space for one GhosttyStyle. Safe to share, because nothing that uses it can run a callback. */
export const style = new Uint8Array(new ArrayBuffer(c.Style.SIZE));

/** The style that `fill` writes into the scratch space, as a copy. */
export function styleNow(layout: Layout, fill: (style: Uint8Array) => void): Style {
  fill(style);
  const underline = readColor(STYLE_UNDERLINE_COLOR), data = new Uint32Array([0, readColor(STYLE_FG), readColor(STYLE_BG), readFlags(layout) | (underline === 0 ? 0 : UNDERLINE_COLOR)]);
  return new Style({ data, palette: [], joined: null, underlineColors: underline === 0 ? null : new Map([[0, underline]]) }, 0);
}

/** One field of a 64-bit value given as two words. */
export const read = (low: number, high: number, f: BitField): number =>
  (((f.word === 0 ? low : high) >>> f.shift) & f.mask) | ((high & f.highMask) << f.highShift);

/** Decodes packed cells, two words each. The loop is written for speed: it runs for every cell of every changed row. */
export function copyCells(words: Uint32Array, source: CellSource, layout: Layout, palette: readonly Rgb[]): CellsCopy {
  const cols = words.length / 2;
  const data = new Uint32Array(cols * PER_CELL);
  const codepoint = layout.cell.codepoint;
  const { word, shift, mask, highMask } = codepoint;
  const inLow = word === 0 && highMask === 0; // So far it always is, and that is quicker to read.
  // All bits but the code point's. While they stay the same, so do the style, the width, and the kind of cell.
  const restLow = ~(word === 0 ? mask << shift : 0), restHigh = ~(word === 1 ? mask << shift : highMask);
  const copy: CellsCopy = { data, palette, joined: null, underlineColors: null };
  let lastLow = 0, lastHigh = 0, lastId = 0;
  let special = false, fg = 0, bg = 0, flags = 0, cellFlags = 0;

  for (let x = 0, i = 0, n = 0; x < cols; x++, i += 2, n += PER_CELL) {
    const low = words[i]!, high = words[i + 1]!;
    if ((((low ^ lastLow) & restLow) | ((high ^ lastHigh) & restHigh)) !== 0 || x === 0) {
      lastLow = low;
      lastHigh = high;
      const tag = read(low, high, layout.cell.tag);
      const id = read(low, high, layout.cell.styleId);
      if (id !== lastId) {
        lastId = id;
        if (id === 0) fg = bg = flags = 0;
        else {
          source.readStyle(x);
          fg = readColor(STYLE_FG);
          bg = readColor(STYLE_BG);
          flags = readFlags(layout) | (style[STYLE_UNDERLINE_COLOR + COLOR_TAG] === COLOR_IS_NONE ? 0 : UNDERLINE_COLOR);
        }
      }
      cellFlags = flags | (read(low, high, layout.cell.wide) << WIDE_SHIFT) | (tag === TAG_GRAPHEME ? JOINED : 0);
      if (tag !== TAG_CODEPOINT || (flags & UNDERLINE_COLOR) !== 0) special = true;
    }
    data[n] = inLow ? (low >>> shift) & mask : read(low, high, codepoint);
    data[n + 1] = fg;
    data[n + 2] = bg;
    data[n + 3] = cellFlags;
  }
  if (special) copySpecial(copy, words, source, layout);
  return copy;
}

/** Whether two copies are the same in every way, so that one can stand for the other. */
export function sameCells(a: CellsCopy, b: CellsCopy): boolean {
  const { data } = a, other = b.data, { length } = data;
  if (length !== other.length || a.palette !== b.palette) return false;
  for (let n = 0; n < length; n++) if (data[n] !== other[n]) return false;
  return sameEntries(a.joined, b.joined) && sameEntries(a.underlineColors, b.underlineColors);
}

/** The same places are in both, because `data` marks them. */
function sameEntries<T>(a: ReadonlyMap<number, T> | null, b: ReadonlyMap<number, T> | null): boolean {
  if (a !== null) for (const [at, value] of a) if (b!.get(at) !== value) return false;
  return true;
}

/** A second pass, only where some cell has more than a code point and a style. */
function copySpecial(copy: CellsCopy, words: Uint32Array, source: CellSource, layout: Layout): void {
  const { data } = copy, { cell } = layout;
  let lastId = 0, underlineColor = 0;
  for (let x = 0, n = 0; n < data.length; x++, n += PER_CELL) {
    const low = words[x * 2]!, high = words[x * 2 + 1]!, tag = read(low, high, cell.tag);
    if (tag === TAG_GRAPHEME) {
      (copy.joined ??= new Map()).set(n, source.readText(x));
    } else if (tag === TAG_BG_PALETTE) {
      data[n] = 0;
      data[n + 2] = COLOR_PALETTE | read(low, high, cell.paletteIndex);
    } else if (tag === TAG_BG_RGB) {
      data[n] = 0;
      data[n + 2] = COLOR_RGB | (read(low, high, cell.red) << 16) | (read(low, high, cell.green) << 8) | read(low, high, cell.blue);
    }
    if ((data[n + 3]! & UNDERLINE_COLOR) !== 0) {
      const id = read(low, high, cell.styleId);
      if (id !== lastId) {
        lastId = id;
        source.readStyle(x);
        underlineColor = readColor(STYLE_UNDERLINE_COLOR);
      }
      (copy.underlineColors ??= new Map()).set(n, underlineColor);
    }
  }
}

/** A GhosttyStyleColor in the packing of `Row.data`. */
function readColor(offset: number): number {
  const tag = style[offset + COLOR_TAG]!, value = offset + COLOR_VALUE;
  if (tag === COLOR_IS_NONE) return 0;
  if (tag === COLOR_IS_PALETTE) return COLOR_PALETTE | style[value]!;
  return COLOR_RGB | (style[value + RED]! << 16) | (style[value + GREEN]! << 8) | style[value + BLUE]!;
}

/** The style bits in the packing of `Row.data`. Real screens use few combinations, so each is worked out once. */
const knownFlags = new Map<number, number>();
function readFlags(layout: Layout): number {
  const raw = style[STYLE_FLAGS]! | (style[STYLE_FLAGS + 1]! << 8);
  if (raw === 0) return 0;
  let flags = knownFlags.get(raw);
  if (flags === undefined) {
    flags = read(raw, 0, layout.underline) << UNDERLINE_SHIFT;
    for (let bit = 0; bit < layout.styleFlags.length; bit++) flags |= read(raw, 0, layout.styleFlags[bit]!) << bit;
    knownFlags.set(raw, flags);
  }
  return flags;
}

/** The palette entries that `copy` uses. `bytes` gives all 256, and is only asked when there is a need. */
export function usedPalette({ data }: CellsCopy, bytes: () => Uint8Array): Rgb[] {
  const palette: Rgb[] = [];
  for (let n = 0; n < data.length; n += PER_CELL) {
    for (const color of [data[n + 1]!, data[n + 2]!]) {
      if (color < COLOR_PALETTE || color >= COLOR_RGB) continue;
      const all = bytes(), index = color & 0xff, at = index * c.ColorRgb.SIZE;
      palette[index] = { r: all[at + RED]!, g: all[at + GREEN]!, b: all[at + BLUE]! };
    }
  }
  return palette;
}
