import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import type { BitField } from "./layout.ts";
import { native, slot, takeHandle, type Library } from "./library.ts";
import { claimReader, terminalHandle, type Terminal } from "./terminal.ts";

// What the loops over cells use. Looking a number up in its table for every cell is measurably slower.
const { CELLS: ROW_CELLS, CELLS_RAW: ROW_CELLS_RAW } = c.RenderStateRowData;
const { STYLE: CELL_STYLE, GRAPHEMES_UTF8: CELL_GRAPHEMES_UTF8 } = c.RenderStateRowCellsData;
const { CODEPOINT: TAG_CODEPOINT, CODEPOINT_GRAPHEME: TAG_GRAPHEME, BG_COLOR_PALETTE: TAG_BG_PALETTE, BG_COLOR_RGB: TAG_BG_RGB } = c.CellContentTag;
const { fg_color: STYLE_FG, bg_color: STYLE_BG, underline_color: STYLE_UNDERLINE_COLOR, flags: STYLE_FLAGS } = c.Style;
const { tag: COLOR_TAG, value: COLOR_VALUE } = c.StyleColor;
const { NONE: COLOR_IS_NONE, PALETTE: COLOR_IS_PALETTE } = c.StyleColorTag;
const { r: RED, g: GREEN, b: BLUE } = c.ColorRgb;
const PALETTE_SIZE = 256 * c.ColorRgb.SIZE;

// How `Row.data` packs a color and the flags. Documented on `Row.data`.
const COLOR_PALETTE = 1 << 24, COLOR_RGB = 2 << 24;
const UNDERLINE_SHIFT = 8, WIDE_SHIFT = 16, JOINED = 1 << 20, UNDERLINE_COLOR = 1 << 21;
const PER_CELL = 4;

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

/** One row as copied out of the library. Not changed once it is in a Row. */
interface RowCopy {
  readonly data: Uint32Array;
  readonly palette: readonly Rgb[];
  /** Text of the cells that hold more than one code point, by column. */
  joined: Map<number, string> | null;
  underlineColors: Map<number, number> | null;
}

const rgb = (color: number): Rgb => ({ r: (color >>> 16) & 0xff, g: (color >>> 8) & 0xff, b: color & 0xff });
const styleColor = (color: number): StyleColor => (color === 0 ? null : color < COLOR_RGB ? color & 0xff : rgb(color));

/** How a cell looks. */
export class Style {
  readonly #copy: RowCopy;
  readonly #x: number;
  readonly #flags: number;

  constructor(copy: RowCopy, x: number) {
    this.#copy = copy;
    this.#x = x;
    this.#flags = copy.data[x * PER_CELL + 3]!;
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
  get fgColor(): StyleColor { return styleColor(this.#copy.data[this.#x * PER_CELL + 1]!); }
  get bgColor(): StyleColor { return styleColor(this.#copy.data[this.#x * PER_CELL + 2]!); }
  get underlineColor(): StyleColor {
    return (this.#flags & UNDERLINE_COLOR) === 0 ? null : styleColor(this.#copy.underlineColors!.get(this.#x)!);
  }
}

/** One cell. It keeps the values it had when it was read, so it is safe to hold on to. */
export class Cell {
  readonly x: number;
  readonly #copy: RowCopy;

  constructor(copy: RowCopy, x: number) {
    this.x = x;
    this.#copy = copy;
  }

  /** Everything in the cell, such as a letter with its accents or a joined emoji. Empty if there is no text. */
  get text(): string {
    const { data, joined } = this.#copy;
    const n = this.x * PER_CELL;
    if ((data[n + 3]! & JOINED) !== 0) return joined!.get(this.x)!;
    const codepoint = data[n]!;
    return codepoint === 0 ? "" : String.fromCodePoint(codepoint);
  }

  /** The text color with the palette applied. `null` means the default. Bold does not change it. */
  get fgColor(): Rgb | null { return this.#color(1); }
  /** The background color with the palette applied. `null` means the default. */
  get bgColor(): Rgb | null { return this.#color(2); }
  get wide(): CellWide { return WIDES[(this.#copy.data[this.x * PER_CELL + 3]! >>> WIDE_SHIFT) & 3]!; }
  get style(): Style { return new Style(this.#copy, this.x); }

  #color(part: number): Rgb | null {
    const color = this.#copy.data[this.x * PER_CELL + part]!;
    return color === 0 ? null : color < COLOR_RGB ? this.#copy.palette[color & 0xff]! : rgb(color);
  }
}

/** One row of a snapshot. Later updates make new rows and leave this one as it is. */
export class Row {
  /** Rows down from the top of the screen, from 0. */
  readonly y: number;
  readonly #copy: RowCopy;

  constructor(y: number, copy: RowCopy) {
    this.y = y;
    this.#copy = copy;
  }

  /**
   * The row as plain numbers, four for each cell, for fast drawing. Do not write to it.
   *
   * 0. The code point, or 0 for none.
   * 1. The text color: 0 for the default, `0x01000000 | index` for the palette, `0x02000000 | rgb` for an exact one.
   * 2. The background color, the same way.
   * 3. Flags. Bits 0 to 7: bold, italic, faint, blink, inverse, invisible, strikethrough, overline.
   *    Bits 8 to 10: underline (none, single, double, curly, dotted, dashed). Bits 16 and 17: width (narrow,
   *    wide, spacer tail, spacer head). Bit 20: more than one code point, so read `cell(x).text`.
   *    Bit 21: `cell(x).style` has an underline color.
   */
  get data(): Uint32Array { return this.#copy.data; }

  cell(x: number): Cell {
    checkInteger(x, 0, this.#copy.data.length / PER_CELL - 1, "x");
    return new Cell(this.#copy, x);
  }

  cells(): Cell[] {
    const cells: Cell[] = [];
    const copy = this.#copy, cols = copy.data.length / PER_CELL;
    for (let x = 0; x < cols; x++) cells.push(new Cell(copy, x));
    return cells;
  }
}

/** The screen at the moment of one `update()`. It stays readable for as long as you keep it. */
export class Snapshot {
  /** Every row on screen, top to bottom. */
  readonly rows: readonly Row[];
  #dirty: readonly Row[];
  readonly #clean: (snapshot: Snapshot) => void;

  constructor(rows: readonly Row[], dirty: readonly Row[], clean: (snapshot: Snapshot) => void) {
    this.rows = rows;
    this.#dirty = dirty;
    this.#clean = clean;
  }

  /** The rows that may have changed since the last `clean()`. All of them the first time, and after a resize or a scroll. */
  dirtyRows(): readonly Row[] {
    return this.#dirty;
  }

  /** Call this once the frame is drawn. Until then, changed rows add up. Throws if this is not the latest snapshot. */
  clean(): void {
    this.#clean(this);
    this.#dirty = [];
  }
}

interface Handles {
  state: Pointer | null;
  iterator: Pointer | null;
  cells: Pointer | null;
}

function free({ state, iterator, cells }: Handles): void {
  const { symbols } = native();
  symbols.ghostty_render_state_row_cells_free(cells);
  symbols.ghostty_render_state_row_iterator_free(iterator);
  symbols.ghostty_render_state_free(state);
}

const forgotten = new FinalizationRegistry<Handles>(free);

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const number = new Uint16Array(new ArrayBuffer(8));
const view = new BigUint64Array(new ArrayBuffer(c.CellsView.SIZE));
const style = new Uint8Array(new ArrayBuffer(c.Style.SIZE));
const colors = new Uint8Array(new ArrayBuffer(c.RenderStateColors.SIZE));
new BigUint64Array(colors.buffer, c.RenderStateColors.size, 1)[0] = BigInt(c.RenderStateColors.SIZE);
const textBuffer = new BigUint64Array(new ArrayBuffer(c.Buffer.SIZE));
let text = new Uint8Array(new ArrayBuffer(64)); // Grows when a cell needs more.
const decoder = new TextDecoder();

/**
 * Reads a terminal's screen, copying only what changed.
 *
 * Quickest with one for each terminal. Whenever a terminal's last reader was a different one, all of it is copied again.
 */
export class RenderState {
  #handles: Handles | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  /** Names this object to a terminal, which keeps it. Not `#life`, or an open terminal would keep a forgotten RenderState's memory. */
  readonly #reader = {};
  /** The iterator and cells handles in memory, because the library takes them by address. */
  readonly #addresses = new BigUint64Array(new ArrayBuffer(16));
  #rows: readonly Row[] = [];
  #dirty = new Set<number>();
  #palette: readonly Rgb[] = [];
  #paletteBytes = new Uint8Array(0);
  /** False until a copy finishes, so that one cut short by an error is done again in full. */
  #copied = false;
  #latest: Snapshot | null = null;

  constructor() {
    const { symbols } = native();
    const handles: Handles = { state: null, iterator: null, cells: null };
    try {
      check(symbols.ghostty_render_state_new(null, slot), "new RenderState");
      handles.state = takeHandle();
      check(symbols.ghostty_render_state_row_iterator_new(null, slot), "new RenderState");
      handles.iterator = takeHandle();
      check(symbols.ghostty_render_state_row_cells_new(null, slot), "new RenderState");
      handles.cells = takeHandle();
    } catch (error) {
      free(handles);
      throw error;
    }
    this.#handles = handles;
    this.#addresses[0] = BigInt(handles.iterator);
    this.#addresses[1] = BigInt(handles.cells);
    forgotten.register(this.#life, handles, handles);
  }

  /** Reads the terminal's screen as it is now. */
  update(terminal: Terminal): Snapshot {
    if (this.#handles === null) throw new GhosttyError("Closed", "this RenderState is closed");
    const { symbols } = native();
    const handle = terminalHandle(terminal);
    try {
      // The library marks a change as seen by whoever reads it first. So after another reader, start afresh.
      if (!claimReader(terminal, this.#reader)) this.#renew(this.#handles);
      check(symbols.ghostty_render_state_update(this.#handles.state, handle), "update");
    } catch (error) {
      claimReader(terminal, {}); // Changes may have been missed, so the next update starts afresh too.
      throw error;
    }
    const state = this.#handles.state!;
    check(symbols.ghostty_render_state_get(state, c.RenderStateData.DIRTY, number), "update");
    const dirty = number[0]!; // An int, but its values fit in the first half.
    if (dirty !== c.RenderStateDirty.FALSE || !this.#copied) this.#copy(state, dirty === c.RenderStateDirty.FULL || !this.#copied);
    const changed: Row[] = [];
    if (this.#dirty.size !== 0) for (const row of this.#rows) if (this.#dirty.has(row.y)) changed.push(row);
    const snapshot = new Snapshot(this.#rows, changed, this.#clean);
    this.#latest = snapshot;
    return snapshot;
  }

  /** Frees the native memory. Snapshots already taken stay readable. Closing twice does nothing. */
  close(): void {
    if (this.#handles === null) return;
    const handles = this.#handles;
    this.#handles = null;
    this.#latest = null;
    forgotten.unregister(handles);
    free(handles);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  readonly #clean = (snapshot: Snapshot): void => {
    if (this.#handles === null) throw new GhosttyError("Closed", "this RenderState is closed");
    if (snapshot !== this.#latest) throw new GhosttyError("InvalidValue", "only the latest snapshot can be cleaned");
    this.#dirty.clear();
  };

  /** A new native state reports every row as changed. */
  #renew(handles: Handles): void {
    const { symbols } = native();
    this.#copied = false;
    check(symbols.ghostty_render_state_new(null, slot), "update");
    symbols.ghostty_render_state_free(handles.state);
    handles.state = takeHandle();
  }

  #copy(state: Pointer, all: boolean): void {
    const { symbols, layout } = native();
    const { iterator, cells } = this.#handles!;
    this.#copied = false;
    if (all) {
      // A new size or palette always makes the library report every row as changed.
      this.#dirty.clear();
      check(symbols.ghostty_render_state_get(state, c.RenderStateData.COLORS, colors), "update");
      this.#readPalette();
    }
    const rows: Row[] = [];
    if (!all) for (const row of this.#rows) rows.push(row);
    check(symbols.ghostty_render_state_get(state, c.RenderStateData.ROW_ITERATOR, ptr(this.#addresses)), "update");
    while (all ? symbols.ghostty_render_state_row_iterator_next(iterator) : symbols.ghostty_render_state_row_iterator_next_dirty(iterator, number)) {
      const y = all ? rows.length : number[0]!;
      rows[y] = new Row(y, copyRow(symbols, layout, iterator!, cells!, ptr(this.#addresses, 8), this.#palette));
      this.#dirty.add(y);
    }
    // The library's own marks are cleared here, and `#dirty` remembers them until `clean()`.
    check(symbols.ghostty_render_state_clean(state), "update");
    this.#rows = rows;
    this.#copied = true;
  }

  #readPalette(): void {
    const old = this.#paletteBytes;
    let same = old.length === PALETTE_SIZE;
    for (let i = 0; same && i < PALETTE_SIZE; i++) same = old[i] === colors[c.RenderStateColors.palette + i];
    if (same) return;
    const bytes = new Uint8Array(PALETTE_SIZE);
    const palette: Rgb[] = [];
    for (let i = 0; i < PALETTE_SIZE; i++) bytes[i] = colors[c.RenderStateColors.palette + i]!;
    for (let i = 0; i < PALETTE_SIZE; i += 3) palette.push({ r: bytes[i]!, g: bytes[i + 1]!, b: bytes[i + 2]! });
    this.#paletteBytes = bytes;
    this.#palette = palette;
  }
}

/** One field of a 64-bit value given as two words. */
const read = (low: number, high: number, f: BitField): number =>
  (((f.word === 0 ? low : high) >>> f.shift) & f.mask) | ((high & f.highMask) << f.highShift);

/** Copies the row the iterator is on. The loop is written for speed: it runs for every cell of every changed row. */
function copyRow(symbols: Library["symbols"], layout: Library["layout"], iterator: Pointer, cells: Pointer, cellsAddress: Pointer, palette: readonly Rgb[]): RowCopy {
  check(symbols.ghostty_render_state_row_get(iterator, ROW_CELLS_RAW, view), "update");
  check(symbols.ghostty_render_state_row_get(iterator, ROW_CELLS, cellsAddress), "update");
  const cols = Number(view[c.CellsView.len / 8]);
  // The library's own memory, valid until its next update. It is not kept.
  const words = new Uint32Array(toArrayBuffer(Number(view[c.CellsView.ptr / 8]) as Pointer, 0, cols * 8));
  const data = new Uint32Array(cols * PER_CELL);
  const codepoint = layout.cell.codepoint;
  const { word, shift, mask, highMask } = codepoint;
  const inLow = word === 0 && highMask === 0; // So far it always is, and that is quicker to read.
  // All bits but the code point's. While they stay the same, so do the style, the width, and the kind of cell.
  const restLow = ~(word === 0 ? mask << shift : 0), restHigh = ~(word === 1 ? mask << shift : highMask);
  const copy: RowCopy = { data, palette, joined: null, underlineColors: null };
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
          check(symbols.ghostty_render_state_row_cells_select(cells, x), "update");
          check(symbols.ghostty_render_state_row_cells_get(cells, CELL_STYLE, style), "update");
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
  if (special) copySpecial(copy, words, symbols, layout, cells);
  return copy;
}

/** A second pass, only for rows where some cell has more than a code point and a style. */
function copySpecial(copy: RowCopy, words: Uint32Array, symbols: Library["symbols"], layout: Library["layout"], cells: Pointer): void {
  const { data } = copy, { cell } = layout;
  let lastId = 0, underlineColor = 0;
  const select = (x: number): void => check(symbols.ghostty_render_state_row_cells_select(cells, x), "update");
  for (let x = 0, n = 0; n < data.length; x++, n += PER_CELL) {
    const low = words[x * 2]!, high = words[x * 2 + 1]!, tag = read(low, high, cell.tag);
    if (tag === TAG_GRAPHEME) {
      select(x);
      (copy.joined ??= new Map()).set(x, readText(symbols, cells));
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
        select(x);
        check(symbols.ghostty_render_state_row_cells_get(cells, CELL_STYLE, style), "update");
        underlineColor = readColor(STYLE_UNDERLINE_COLOR);
      }
      (copy.underlineColors ??= new Map()).set(x, underlineColor);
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
function readFlags(layout: Library["layout"]): number {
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

/** The text of the selected cell, however many code points it has. */
function readText(symbols: Library["symbols"], cells: Pointer): string {
  for (;;) {
    textBuffer[c.Buffer.ptr / 8] = BigInt(ptr(text));
    textBuffer[c.Buffer.cap / 8] = BigInt(text.length);
    const result = symbols.ghostty_render_state_row_cells_get(cells, CELL_GRAPHEMES_UTF8, textBuffer);
    const length = Number(textBuffer[c.Buffer.len / 8]);
    if (result !== c.Result.OUT_OF_SPACE || length <= text.length) {
      check(result, "update");
      return String(decoder.decode(text.subarray(0, length)));
    }
    text = new Uint8Array(new ArrayBuffer(length));
  }
}
