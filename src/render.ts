import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { Cell, copyCells, PER_CELL, sameCells, style, type CellsCopy, type CellSource, type Rgb } from "./cell.ts";
import { CURSOR_STYLES, type CursorStyle } from "./cursor.ts";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { ImageReader, type ImagePlacement } from "./images.ts";
import { native, slot, takeHandle, type Library } from "./library.ts";
import { Mode } from "./mode.ts";
import { readText } from "./text.ts";
import { claimReader, terminalHandle, type Terminal } from "./terminal.ts";
import { getColor, getMode, getU32, hasValue } from "./values.ts";

// Used for every cell with a style. Looking a number up in its table there is measurably slower.
const { STYLE: CELL_STYLE, GRAPHEMES_UTF8: CELL_GRAPHEMES_UTF8 } = c.RenderStateRowCellsData;
const PALETTE_SIZE = 256 * c.ColorRgb.SIZE;

/** One row of a snapshot. Later updates make new rows and leave this one as it is. */
export class Row {
  /** Rows down from the top of the screen, from 0. Below 0, or from the height of the screen on, for `overscan`. */
  readonly y: number;
  /** The selected columns, both included, or `null` for none. This is `terminal.selection`. */
  readonly selection: { readonly startX: number; readonly endX: number } | null;
  readonly #copy: CellsCopy;
  /** The four halves of this row's id, from `#idAt` on. */
  readonly #ids: Uint32Array;
  readonly #idAt: number;
  /** Which screen of which terminal the row is on, because two screens can use the same ids. */
  readonly #space: number;

  constructor(y: number, copy: CellsCopy, selection: Row["selection"], ids: Uint32Array, idAt: number, space: number) {
    this.y = y;
    this.selection = selection;
    this.#copy = copy;
    this.#ids = ids;
    this.#idAt = idAt;
    this.#space = space;
  }

  /**
   * Stays with the line when it scrolls, so that what you drew for it can be found again at another `y`. Compare it only
   * with other ids from the same `RenderState`. A line of its own never gets the id of an earlier one,
   * except on the alternate screen when the terminal is reset and back on that screen between two updates.
   *
   * It says which line this is and not whether it changed. For that, see `data`. Inserting or deleting lines gives a
   * new id to every line that moved. One that stayed where it was, and as it was, can keep its id, although the library
   * counts it as a new one too.
   */
  get id(): bigint {
    const word = (i: number): bigint => BigInt(this.#ids[this.#idAt + i]!);
    return (BigInt(this.#space) << 128n) | (word(3) << 96n) | (word(2) << 64n) | (word(1) << 32n) | word(0);
  }

  /**
   * The row as plain numbers, four for each cell, for fast drawing. Do not write to it.
   *
   * **While a line stays as it is, this stays the same array, also when it scrolls to another `y`.** So keep what you
   * drew together with the array, by `id`, and draw only the lines where it is another one. A scroll marks every row
   * as dirty, although most of them only moved. What is not in here you compare yourself: `selection`,
   * `snapshot.colors`, and the links.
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

/** A number of rows above and below the screen. */
export interface Overscan {
  readonly above: number;
  readonly below: number;
}
const NO_OVERSCAN: Overscan = { above: 0, below: 0 };

/** The screen at the moment of one `update()`. It stays readable for as long as you keep it. */
export class Snapshot {
  /** Every row on screen, top to bottom. Those of `overscan` come before and after them, so find a row by its `y` if you use that. */
  readonly rows: readonly Row[];
  readonly cols: number;
  readonly cursor: Cursor;
  /** The same object as before if no color changed. */
  readonly colors: Colors;
  /** How many of `rows` are above and below the screen. Never more than `overscan` of the `RenderState`, and fewer where there are none, such as below the newest line. */
  readonly overscan: Overscan;
  /**
   * The images on screen, and in the rows of `overscan`, in the order to draw them. The same array as before for as long as nothing about them changes.
   *
   * Empty until the terminal knows how large a cell is: give `resize` its size in pixels.
   */
  readonly imagePlacements: readonly ImagePlacement[];
  /** Another one whenever `imagePlacements` is, and never the same for two terminals. `dirty` does not count images, so compare this yourself. */
  readonly imagePlacementsGeneration: bigint;
  #dirty: readonly Row[];
  #full: boolean;
  readonly #clean: (snapshot: Snapshot) => void;

  constructor(rows: readonly Row[], cursor: Cursor, colors: Colors, overscan: Overscan, images: ImageReader, dirty: readonly Row[], full: boolean, clean: (snapshot: Snapshot) => void) {
    this.rows = rows;
    this.cols = rows[0]!.data.length / PER_CELL;
    this.cursor = cursor;
    this.colors = colors;
    this.overscan = overscan;
    this.imagePlacements = images.placements;
    this.imagePlacementsGeneration = images.generation;
    this.#dirty = dirty;
    this.#full = full;
    this.#clean = clean;
  }

  /**
   * `"full"` can come with no `dirtyRows()`: when only a default color changed, the rows are the same but must be drawn again.
   * The cursor and the images do not count, so compare `cursor` and `imagePlacementsGeneration` yourself.
   */
  get dirty(): Dirty {
    return this.#full ? "full" : this.#dirty.length > 0 ? "partial" : "clean";
  }

  /** The rows that may have changed since the last `clean()`. All of them the first time, and after a resize or a scroll. Then `row.data` tells which ones only moved. */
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

/** The numbers that tell a terminal's screens apart in `row.id`. */
interface Spaces {
  readonly primary: number;
  /** Another one each time the screen is found in use again, because the library can have made a new one that starts over with its ids. */
  alternate: number;
  inAlternate: boolean;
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
const twoSizes = new Uint16Array(new ArrayBuffer(c.RenderStateOverscan.SIZE));
const ID_WORDS = c.RenderStateRowId.SIZE / 4;
const rowId = new Uint32Array(new ArrayBuffer(c.RenderStateRowId.SIZE));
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
  /** What each of `#rows` was made of, and its id, by its place in `#rows`. */
  #copies: readonly CellsCopy[] = [];
  #ids = new Uint32Array(0);
  readonly #spaces = new WeakMap<Terminal, Spaces>();
  #nextSpace = 0;
  /** Places in `#rows`. */
  #dirty = new Set<number>();
  /** What was asked for, and what the last update found. */
  #overscan: Overscan = NO_OVERSCAN;
  #captured: Overscan = NO_OVERSCAN;
  /** What the native state was last updated with. */
  #applied: Overscan = NO_OVERSCAN;
  /** Everything changed since the last `clean()`, so more than the rows may need drawing. */
  #full = false;
  #palette: readonly Rgb[] = [];
  #colors: Colors | null = null;
  #paletteBytes = new Uint8Array(0);
  /** False until a copy finishes, so that one cut short by an error is done again in full. */
  #copied = false;
  #latest: Snapshot | null = null;
  readonly #images = new ImageReader();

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

  /**
   * How many rows beyond the screen to read with it, up to 65535 each. None at first. With one more row, you can draw the
   * screen shifted by a part of a row, to scroll smoothly, or keep the next rows ready. Takes effect with the next `update`.
   */
  get overscan(): Overscan {
    this.#open();
    return this.#overscan;
  }
  set overscan(overscan: Overscan) {
    if (typeof overscan !== "object" || overscan === null) throw new GhosttyError("InvalidValue", "overscan is { above, below }");
    const { above, below } = overscan;
    const copy = { above: checkInteger(above, 0, 0xffff, "above"), below: checkInteger(below, 0, 0xffff, "below") };
    setOverscan(this.#open().state!, copy);
    this.#overscan = copy;
  }

  /** Reads the terminal's screen as it is now. */
  update(terminal: Terminal): Snapshot {
    const handles = this.#open();
    const { symbols } = native();
    const handle = terminalHandle(terminal);
    try {
      // The library marks a change as seen by whoever reads it first. So after another reader, start afresh.
      const isLastReader = claimReader(terminal, this.#reader), asked = this.#overscan, applied = this.#applied;
      // The library misses that its rows move when `above` changes and the sum does not. Images then come out in the wrong rows.
      const moves = asked.above !== applied.above && asked.above + asked.below === applied.above + applied.below;
      if (!isLastReader || moves) this.#renew(handles);
      check(symbols.ghostty_render_state_update(handles.state, handle), "update");
      this.#applied = asked;
    } catch (error) {
      claimReader(terminal, {}); // Changes may have been missed, so the next update starts afresh too.
      throw error;
    }
    const state = handles.state!;
    check(symbols.ghostty_render_state_get(state, c.RenderStateData.DIRTY, number), "update");
    const dirty = number[0]!; // An int, but its values fit in the first half.
    const all = dirty === c.RenderStateDirty.FULL || !this.#copied;
    if (all) this.#captured = this.#overscan === NO_OVERSCAN ? NO_OVERSCAN : readOverscan(state);
    this.#readColors(state, handle, all);
    if (all || dirty !== c.RenderStateDirty.FALSE) this.#copy(state, handle, all, this.#spaceOf(terminal, handle));
    this.#images.read(state);
    const changed: Row[] = [];
    if (this.#dirty.size !== 0) this.#rows.forEach((row, i) => { if (this.#dirty.has(i)) changed.push(row); });
    const snapshot = new Snapshot(this.#rows, readCursor(state), this.#colors!, this.#captured, this.#images, changed, this.#full, this.#clean);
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

  #open(): Handles {
    if (this.#handles === null) throw new GhosttyError("Closed", "this RenderState is closed");
    return this.#handles;
  }

  readonly #clean = (snapshot: Snapshot): void => {
    this.#open();
    if (snapshot !== this.#latest) throw new GhosttyError("InvalidValue", "only the latest snapshot can be cleaned");
    this.#dirty.clear();
    this.#full = false;
  };

  /** A new native state reports every row as changed. */
  #renew(handles: Handles): void {
    const { symbols } = native();
    this.#copied = false;
    this.#images.renew();
    check(symbols.ghostty_render_state_new(null, slot), "update");
    symbols.ghostty_render_state_free(handles.state);
    handles.state = takeHandle();
    if (this.#overscan !== NO_OVERSCAN) setOverscan(handles.state, this.#overscan);
  }

  #spaceOf(terminal: Terminal, handle: Pointer): number {
    let spaces = this.#spaces.get(terminal);
    if (spaces === undefined) this.#spaces.set(terminal, (spaces = { primary: this.#nextSpace++, alternate: 0, inAlternate: false }));
    const inAlternate = getU32(handle, "ACTIVE_SCREEN") === c.TerminalScreen.ALTERNATE;
    if (inAlternate && !spaces.inAlternate) spaces.alternate = this.#nextSpace++;
    spaces.inAlternate = inAlternate;
    return inAlternate ? spaces.alternate : spaces.primary;
  }

  #copy(state: Pointer, terminal: Pointer, all: boolean, space: number): void {
    const { symbols, layout } = native();
    const { iterator, cells } = this.#handles!;
    this.#copied = false;
    if (all) this.#dirty.clear();
    const rows: Row[] = all ? [] : this.#rows.slice(), copies: CellsCopy[] = all ? [] : this.#copies.slice();
    const oldCopies = this.#copies, oldIds = this.#ids, count = oldCopies.length * ID_WORDS;
    let ids = all ? new Uint32Array(Math.max(count, ID_WORDS)) : oldIds.slice();
    check(symbols.ghostty_render_state_get(state, c.RenderStateData.ROW_ITERATOR, ptr(this.#addresses)), "update");
    const row = new IteratorRow(symbols, cells!);
    const selecting = hasValue(terminal, "SELECTION"); // Saves a call for each row. Setting and clearing it marks rows as changed.
    const palette = this.#palette, { above } = this.#captured;
    let table: Int32Array | null = null;
    let next = 0; // Where the next row most likely was before: after the one that came before it.
    while (all ? symbols.ghostty_render_state_row_iterator_next(iterator) : symbols.ghostty_render_state_row_iterator_next_dirty(iterator, number)) {
      const i = all ? rows.length : number[0]!, at = i * ID_WORDS;
      check(symbols.ghostty_render_state_row_get(iterator, c.RenderStateRowData.ID, rowId), "update");
      let copy = row.copy(iterator!, ptr(this.#addresses, 8), layout, palette);
      // The same line as before, and nothing in it changed? Then it keeps its array.
      const guess = all ? next : at;
      let before = guess;
      if (guess >= count || !isId(oldIds, guess)) {
        if (count > SCANNED) before = findInTable(table ??= tableOf(oldIds, count), oldIds);
        else before = findId(oldIds, count);
      }
      if (before >= 0) {
        const old = oldCopies[before / ID_WORDS]!;
        if (sameCells(copy, old)) copy = old;
        next = before + ID_WORDS;
      }
      if (at + ID_WORDS > ids.length) ids = grown(ids);
      for (let word = 0; word < ID_WORDS; word++) ids[at + word] = rowId[word]!;
      rows[i] = new Row(i - above, copy, selecting ? readRowSelection(iterator!) : null, ids, at, space);
      copies[i] = copy;
      this.#dirty.add(i);
    }
    // The library's own marks are cleared here, and `#dirty` remembers them until `clean()`.
    check(symbols.ghostty_render_state_clean(state), "update");
    this.#rows = rows;
    this.#copies = copies;
    this.#ids = ids;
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
    if (all) {
      this.#readPalette();
      this.#full = true;
    }
    const old = this.#colors;
    if (old !== null && old.palette === this.#palette && sameRgb(background, old.background) && sameRgb(foreground, old.foreground)
      && (colors[at.cursor_has_value] === 0 ? old.cursor === null : old.cursor !== null && sameColor(at.cursor, old.cursor))) return;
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

function setOverscan(state: Pointer, { above, below }: Overscan): void {
  twoSizes[c.RenderStateOverscan.above / 2] = above;
  twoSizes[c.RenderStateOverscan.below / 2] = below;
  check(native().symbols.ghostty_render_state_set(state, c.RenderStateOption.OVERSCAN, twoSizes), "overscan");
}

function readOverscan(state: Pointer): Overscan {
  check(native().symbols.ghostty_render_state_get(state, c.RenderStateData.OVERSCAN, twoSizes), "update");
  return { above: twoSizes[c.RenderStateOverscan.above / 2]!, below: twoSizes[c.RenderStateOverscan.below / 2]! };
}

/** Up to this many words of ids are searched one by one. With more, as with much overscan, a table is far quicker. */
const SCANNED = 256 * ID_WORDS;

/** Whether the id at this place is the one in the scratch space. */
const isId = (ids: Uint32Array, at: number): boolean => ids[at] === rowId[0] && ids[at + 1] === rowId[1] && ids[at + 2] === rowId[2] && ids[at + 3] === rowId[3];

/** Where the id in the scratch space is among the first `count` words of `ids`, or -1. */
function findId(ids: Uint32Array, count: number): number {
  for (let at = 0; at < count; at += ID_WORDS) if (isId(ids, at)) return at;
  return -1;
}

function hashId(ids: Uint32Array, at: number): number {
  let hash = 0;
  for (let word = 0; word < ID_WORDS; word++) {
    hash = Math.imul(hash ^ ids[at + word]!, 0x9e3779b1);
    hash ^= hash >>> 15;
  }
  return hash;
}

/** Finds ids by their hash. Each entry is a place in `ids` plus 1, or 0 for none, and at least half are 0. */
function tableOf(ids: Uint32Array, count: number): Int32Array {
  const table = new Int32Array(2 ** Math.ceil(Math.log2((count / ID_WORDS) * 2))), mask = table.length - 1;
  for (let at = 0; at < count; at += ID_WORDS) {
    let entry = hashId(ids, at) & mask;
    while (table[entry] !== 0) entry = (entry + 1) & mask;
    table[entry] = at + 1;
  }
  return table;
}

/** The same as `findId`, with the table of those ids. */
function findInTable(table: Int32Array, ids: Uint32Array): number {
  const mask = table.length - 1;
  for (let entry = hashId(rowId, 0) & mask; table[entry] !== 0; entry = (entry + 1) & mask) {
    const at = table[entry]! - 1;
    if (isId(ids, at)) return at;
  }
  return -1;
}

function grown(ids: Uint32Array): Uint32Array<ArrayBuffer> {
  const larger = new Uint32Array(ids.length * 2);
  larger.set(ids);
  return larger;
}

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
