import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { Cell, copyCells, PER_CELL, style, type CellsCopy, type CellSource, type Rgb } from "./cell.ts";
import { CURSOR_STYLES, type CursorStyle } from "./cursor.ts";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle, type Library } from "./library.ts";
import { Mode } from "./mode.ts";
import { readText } from "./text.ts";
import { claimReader, terminalHandle, type Terminal } from "./terminal.ts";
import { getColor, getMode, hasValue } from "./values.ts";

// Used for every cell with a style. Looking a number up in its table there is measurably slower.
const { STYLE: CELL_STYLE, GRAPHEMES_UTF8: CELL_GRAPHEMES_UTF8 } = c.RenderStateRowCellsData;
const PALETTE_SIZE = 256 * c.ColorRgb.SIZE;

/** One row of a snapshot. Later updates make new rows and leave this one as it is. */
export class Row {
  /** Rows down from the top of the screen, from 0. */
  readonly y: number;
  /** The selected columns, both included, or `null` for none. This is `terminal.selection`. */
  readonly selection: { readonly startX: number; readonly endX: number } | null;
  readonly #copy: CellsCopy;

  constructor(y: number, copy: CellsCopy, selection: Row["selection"]) {
    this.y = y;
    this.selection = selection;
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
    return new Cell(this.#copy, x, x * PER_CELL);
  }

  cells(): Cell[] {
    const cells: Cell[] = [];
    const copy = this.#copy, cols = copy.data.length / PER_CELL;
    for (let x = 0; x < cols; x++) cells.push(new Cell(copy, x, x * PER_CELL));
    return cells;
  }
}

/** How much changed since the last `clean()`: nothing, some rows, or so much that everything must be drawn again. */
export type Dirty = "clean" | "partial" | "full";

/** The cursor at the moment of one `update()`. */
export interface Cursor {
  /** Where it is on screen. `null` when the terminal is scrolled so far that it is out of view. */
  readonly viewport: {
    readonly x: number;
    readonly y: number;
    /** It is on the second half of a wide character. */
    readonly atWideTail: boolean;
  } | null;
  /** False when the program hides it. */
  readonly visible: boolean;
  readonly blinking: boolean;
  readonly visualStyle: CursorStyle;
}

/** The colors for whatever has none of its own. While `Mode.REVERSE_COLORS` is on, the first two have changed places. */
export interface Colors {
  /** Black when nobody chose one. */
  readonly background: Rgb;
  /** White when nobody chose one. */
  readonly foreground: Rgb;
  /** `null` when nobody chose one. */
  readonly cursor: Rgb | null;
  readonly palette: readonly Rgb[];
}

/** The screen at the moment of one `update()`. It stays readable for as long as you keep it. */
export class Snapshot {
  /** Every row on screen, top to bottom. */
  readonly rows: readonly Row[];
  readonly cols: number;
  readonly cursor: Cursor;
  readonly colors: Colors;
  #dirty: readonly Row[];
  #full: boolean;
  readonly #clean: (snapshot: Snapshot) => void;

  constructor(rows: readonly Row[], cursor: Cursor, colors: Colors, dirty: readonly Row[], full: boolean, clean: (snapshot: Snapshot) => void) {
    this.rows = rows;
    this.cols = rows[0]!.data.length / PER_CELL;
    this.cursor = cursor;
    this.colors = colors;
    this.#dirty = dirty;
    this.#full = full;
    this.#clean = clean;
  }

  /**
   * `"full"` can come with no `dirtyRows()`: when only a default color changed, the rows are the same but must be drawn again.
   * The cursor does not count, so compare `cursor` yourself.
   */
  get dirty(): Dirty {
    return this.#full ? "full" : this.#dirty.length > 0 ? "partial" : "clean";
  }

  /** The rows that may have changed since the last `clean()`. All of them the first time, and after a resize or a scroll. */
  dirtyRows(): readonly Row[] {
    return this.#dirty;
  }

  /** Call this once the frame is drawn. Until then, changed rows add up. Throws if this is not the latest snapshot. */
  clean(): void {
    this.#clean(this);
    this.#dirty = [];
    this.#full = false;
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
const colors = new Uint8Array(new ArrayBuffer(c.RenderStateColors.SIZE));
new BigUint64Array(colors.buffer, c.RenderStateColors.size, 1)[0] = BigInt(c.RenderStateColors.SIZE);
const cursor = new Uint8Array(new ArrayBuffer(c.RenderStateCursor.SIZE));
new BigUint64Array(cursor.buffer, c.RenderStateCursor.size, 1)[0] = BigInt(c.RenderStateCursor.SIZE);
const cursorShorts = new Uint16Array(cursor.buffer);
const rowSelection = new Uint16Array(new ArrayBuffer(c.RenderStateRowSelection.SIZE));
new BigUint64Array(rowSelection.buffer, c.RenderStateRowSelection.size, 1)[0] = BigInt(c.RenderStateRowSelection.SIZE);
const textBuffer = new BigUint64Array(new ArrayBuffer(c.Buffer.SIZE));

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
  /** Everything changed since the last `clean()`, so more than the rows may need drawing. */
  #full = false;
  #palette: readonly Rgb[] = [];
  #colors: Colors | null = null;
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
    const all = dirty === c.RenderStateDirty.FULL || !this.#copied;
    this.#readColors(state, handle, all);
    if (all || dirty !== c.RenderStateDirty.FALSE) this.#copy(state, handle, all);
    const changed: Row[] = [];
    if (this.#dirty.size !== 0) for (const row of this.#rows) if (this.#dirty.has(row.y)) changed.push(row);
    const snapshot = new Snapshot(this.#rows, readCursor(state), this.#colors!, changed, this.#full, this.#clean);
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
    this.#full = false;
  };

  /** A new native state reports every row as changed. */
  #renew(handles: Handles): void {
    const { symbols } = native();
    this.#copied = false;
    check(symbols.ghostty_render_state_new(null, slot), "update");
    symbols.ghostty_render_state_free(handles.state);
    handles.state = takeHandle();
  }

  #copy(state: Pointer, terminal: Pointer, all: boolean): void {
    const { symbols, layout } = native();
    const { iterator, cells } = this.#handles!;
    this.#copied = false;
    if (all) this.#dirty.clear();
    const rows: Row[] = [];
    if (!all) for (const row of this.#rows) rows.push(row);
    check(symbols.ghostty_render_state_get(state, c.RenderStateData.ROW_ITERATOR, ptr(this.#addresses)), "update");
    const row = new IteratorRow(symbols, cells!);
    const selecting = hasValue(terminal, "SELECTION"); // Saves a call for each row. Setting and clearing it marks rows as changed.
    while (all ? symbols.ghostty_render_state_row_iterator_next(iterator) : symbols.ghostty_render_state_row_iterator_next_dirty(iterator, number)) {
      const y = all ? rows.length : number[0]!;
      rows[y] = new Row(y, row.copy(iterator!, ptr(this.#addresses, 8), layout, this.#palette), selecting ? readRowSelection(iterator!) : null);
      this.#dirty.add(y);
    }
    // The library's own marks are cleared here, and `#dirty` remembers them until `clean()`.
    check(symbols.ghostty_render_state_clean(state), "update");
    this.#rows = rows;
    this.#copied = true;
  }

  /**
   * The default colors are compared every time, because the library does not report a new one as a change. The palette
   * needs that only when everything changed, which a new one always counts as.
   *
   * The text and background colors come from the terminal. The library's render state takes them only when both are set,
   * and otherwise keeps what it had, even after they are gone.
   */
  #readColors(state: Pointer, terminal: Pointer, all: boolean): void {
    check(native().symbols.ghostty_render_state_get(state, c.RenderStateData.COLORS, colors), "update");
    const at = c.RenderStateColors;
    let background = getColor(terminal, "COLOR_BACKGROUND") ?? BLACK, foreground = getColor(terminal, "COLOR_FOREGROUND") ?? WHITE;
    if (getMode(terminal, Mode.REVERSE_COLORS)) [background, foreground] = [foreground, background];
    if (all) this.#readPalette();
    else if (sameRgb(background, this.#colors!.background) && sameRgb(foreground, this.#colors!.foreground)
      && (colors[at.cursor_has_value] === 0 ? this.#colors!.cursor === null : this.#colors!.cursor !== null && sameColor(at.cursor, this.#colors!.cursor))) return;
    this.#colors = {
      background,
      foreground,
      cursor: colors[at.cursor_has_value] === 0 ? null : readRgb(at.cursor),
      palette: this.#palette,
    };
    this.#full = true;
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

// What the library's render state starts with.
const BLACK: Rgb = { r: 0, g: 0, b: 0 }, WHITE: Rgb = { r: 255, g: 255, b: 255 };
const sameRgb = (a: Rgb, b: Rgb): boolean => a.r === b.r && a.g === b.g && a.b === b.b;
const sameColor = (at: number, { r, g, b }: Rgb): boolean => colors[at + c.ColorRgb.r] === r && colors[at + c.ColorRgb.g] === g && colors[at + c.ColorRgb.b] === b;
const readRgb = (at: number): Rgb => ({ r: colors[at + c.ColorRgb.r]!, g: colors[at + c.ColorRgb.g]!, b: colors[at + c.ColorRgb.b]! });

function readCursor(state: Pointer): Cursor {
  const at = c.RenderStateCursor;
  check(native().symbols.ghostty_render_state_get(state, c.RenderStateData.CURSOR, cursor), "update");
  return {
    viewport: cursor[at.viewport_has_value] === 0 ? null
      : { x: cursorShorts[at.viewport_x / 2]!, y: cursorShorts[at.viewport_y / 2]!, atWideTail: cursor[at.wide_tail] !== 0 },
    visible: cursor[at.visible] !== 0,
    blinking: cursor[at.blinking] !== 0,
    visualStyle: CURSOR_STYLES[cursor[at.visual_style]!] ?? "block",
  };
}

function readRowSelection(iterator: Pointer): Row["selection"] {
  const at = c.RenderStateRowSelection;
  const result = native().symbols.ghostty_render_state_row_get(iterator, c.RenderStateRowData.SELECTION, rowSelection);
  if (result === c.Result.NO_VALUE) return null;
  check(result, "update");
  return { startX: rowSelection[at.start_x / 2]!, endX: rowSelection[at.end_x / 2]! };
}

/** The row the iterator is on. */
class IteratorRow implements CellSource {
  readonly #symbols: Library["symbols"];
  readonly #cells: Pointer;

  constructor(symbols: Library["symbols"], cells: Pointer) {
    this.#symbols = symbols;
    this.#cells = cells;
  }

  copy(iterator: Pointer, cellsAddress: Pointer, layout: Library["layout"], palette: readonly Rgb[]): CellsCopy {
    check(this.#symbols.ghostty_render_state_row_get(iterator, c.RenderStateRowData.CELLS_RAW, view), "update");
    check(this.#symbols.ghostty_render_state_row_get(iterator, c.RenderStateRowData.CELLS, cellsAddress), "update");
    // The library's own memory, valid until its next update. It is not kept.
    const words = new Uint32Array(toArrayBuffer(Number(view[c.CellsView.ptr / 8]) as Pointer, 0, Number(view[c.CellsView.len / 8]) * 8));
    return copyCells(words, this, layout, palette);
  }

  readStyle(x: number): void {
    check(this.#symbols.ghostty_render_state_row_cells_select(this.#cells, x), "update");
    check(this.#symbols.ghostty_render_state_row_cells_get(this.#cells, CELL_STYLE, style), "update");
  }

  readText(x: number): string {
    check(this.#symbols.ghostty_render_state_row_cells_select(this.#cells, x), "update");
    return readText(this.#fill);
  }

  readonly #fill = (into: Uint8Array): number => {
    textBuffer[c.Buffer.ptr / 8] = BigInt(ptr(into));
    textBuffer[c.Buffer.cap / 8] = BigInt(into.length);
    const result = this.#symbols.ghostty_render_state_row_cells_get(this.#cells, CELL_GRAPHEMES_UTF8, textBuffer);
    if (result !== c.Result.OUT_OF_SPACE) check(result, "update");
    return Number(textBuffer[c.Buffer.len / 8]);
  };
}
