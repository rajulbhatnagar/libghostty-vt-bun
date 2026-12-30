// One cell at a time, anywhere in the terminal, history included. For a whole screen, RenderState is far quicker.
import type { Pointer } from "bun:ffi";
import { Cell, copyCells, read, style, usedPalette, type CellsCopy, type CellSource, type Style } from "./cell.ts";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";
import { changeCount, checkOutside, exclusiveHandle, terminalHandle, type Terminal } from "./terminal.ts";
import { readText } from "./text.ts";
import { getPaletteBytes } from "./values.ts";

/**
 * A place in the terminal. `x` and `y` count from 0, at the top left of its `space`:
 *
 * - `active`: the part the program draws on
 * - `viewport`: what is on screen, which differs from `active` while scrolled up
 * - `screen` and `history`: the oldest line still kept
 */
export interface Point {
  readonly space: "active" | "viewport" | "screen" | "history";
  readonly x: number;
  readonly y: number;
}

/** A place without its space. */
export type Coordinate = Omit<Point, "space">;

/** What a cell belongs to, in a shell that marks its prompts (OSC 133). */
export type SemanticContent = "output" | "input" | "prompt";
/** Whether a row starts a prompt or carries on with one, in a shell that marks them (OSC 133). */
export type SemanticPrompt = "none" | "prompt" | "promptContinuation";

const SPACES: readonly Point["space"][] = ["active", "viewport", "screen", "history"];
const CONTENTS: readonly SemanticContent[] = ["output", "input", "prompt"];
const PROMPTS: readonly SemanticPrompt[] = ["none", "prompt", "promptContinuation"];

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const cellWords = new Uint32Array(new ArrayBuffer(8));
const row = new BigUint64Array(new ArrayBuffer(8));
const value = new Uint32Array(new ArrayBuffer(8));
const length = new BigUint64Array(new ArrayBuffer(8));
const pointWords = new Uint32Array(new ArrayBuffer(c.Point.SIZE));
let codepoints = new Uint32Array(new ArrayBuffer(64));

function spaceNumber(space: Point["space"]): number {
  const number = SPACES.indexOf(space);
  if (number < 0) throw new GhosttyError("InvalidValue", `space must be one of ${SPACES.join(", ")}, not ${String(space)}`);
  return number;
}

/** A copy of the caller's point, which is checked. Read it before asking for the terminal's handle: it may run the caller's code. */
export function readPoint(point: Point): Point {
  if (typeof point !== "object" || point === null) throw new GhosttyError("InvalidValue", "a point is an object like { space: \"active\", x: 0, y: 0 }");
  const { space, x, y } = point;
  spaceNumber(space);
  return { space, x: checkInteger(x, 0, 0xffff, "x"), y: checkInteger(y, 0, 0xffffffff, "y") };
}

/** A GhosttyPoint, which is good until the next call. */
export function packPoint({ space, x, y }: Point): Uint32Array {
  pointWords[c.Point.tag / 4] = SPACES.indexOf(space);
  pointWords[(c.Point.value + c.PointCoordinate.x) / 4] = x;
  pointWords[(c.Point.value + c.PointCoordinate.y) / 4] = y;
  return pointWords;
}

/** Throws for a point that the library did not find. */
export function checkPoint(result: number, { space, x, y }: Point, what: string): void {
  if (result === c.Result.INVALID_VALUE) throw new GhosttyError("InvalidValue", `there is no cell ${x}, ${y} in the ${space}`);
  check(result, what);
}

/** The native reference to the cell at `point`. It is good until the terminal changes. */
export function locate(terminal: Pointer, point: Point): Uint8Array {
  const ref = new Uint8Array(new ArrayBuffer(c.GridRef.SIZE));
  checkPoint(native().gridRef(terminal, packPoint(point), ref), point, "gridRef");
  return ref;
}

/** Reads the coordinate that `fill` writes. `null` if the cell is not in that space. */
function readCoordinate(space: Point["space"], fill: (space: number, into: Uint32Array) => number): Coordinate | null {
  const result = fill(spaceNumber(space), value);
  if (result === c.Result.NO_VALUE) return null;
  check(result, "point");
  return { x: value[c.PointCoordinate.x / 4]! & 0xffff, y: value[c.PointCoordinate.y / 4]! };
}

/** Where a cell is in `space`, or `null` if it is not there. */
export function pointFromGridRef(terminal: Terminal, ref: GridRef, space: Point["space"]): Coordinate | null {
  const bytes = refBytes(ref, terminal), handle = terminalHandle(terminal);
  return readCoordinate(space, (tag, into) => native().symbols.ghostty_terminal_point_from_grid_ref(handle, bytes, tag, into));
}

/** The bytes of a fresh reference into this terminal, for the library to read. */
export let refBytes: (ref: GridRef, terminal: Terminal) => Uint8Array;
/** The same, for a function that looks only at the screen in use and would go wrong with a cell of the other one. */
export let refBytesInUse: (ref: GridRef, terminal: Terminal) => Uint8Array;

/** A cell found with a `GridRef`. It keeps the values it had when it was read. */
export class GridCell extends Cell {
  /** The program asked for this cell to be left alone when it erases only the rest (DECSCA). */
  readonly isProtected: boolean;
  readonly semanticContent: SemanticContent;

  constructor(copy: CellsCopy, x: number, isProtected: boolean, semanticContent: SemanticContent) {
    super(copy, x, 0);
    this.isProtected = isProtected;
    this.semanticContent = semanticContent;
  }
}

/** What there is to know about the row of a `GridRef`, as it was when read. */
export interface GridRow {
  /** Its text goes on in the next row, because the line was too long. */
  readonly isWrapped: boolean;
  /** It goes on from the row before. */
  readonly isWrapContinuation: boolean;
  /** Some of its cells have the character U+10EEEE, which stands for a piece of an image. Do not draw it as text. */
  readonly hasKittyVirtualPlaceholder: boolean;
  readonly semanticPrompt: SemanticPrompt;
}

/**
 * Points at one cell. Use it at once: any call that changes the terminal makes it stale, and then it throws.
 * What it returned before that stays good.
 */
export class GridRef {
  readonly #terminal: Terminal;
  readonly #x: number;
  readonly #changes: number;
  readonly #ref: Uint8Array;

  /** False for a cell of the screen that is not in use, which only a TrackedGridRef can lead to. */
  readonly #inUse: boolean;

  static {
    refBytes = (ref, terminal) => {
      if (typeof ref !== "object" || ref === null || !(#ref in ref)) throw new GhosttyError("InvalidValue", "expected a GridRef, as terminal.gridRef() gives");
      if (ref.#terminal !== terminal) throw new GhosttyError("InvalidValue", "this GridRef belongs to another Terminal");
      ref.#fresh();
      return ref.#ref;
    };
    refBytesInUse = (ref, terminal) => {
      const bytes = refBytes(ref, terminal);
      if (!ref.#inUse) throw new GhosttyError("InvalidValue", "this GridRef is on the screen that is not in use now");
      return bytes;
    };
  }

  /** `ref` is what the library gave just now. It is kept. */
  constructor(terminal: Terminal, ref: Uint8Array, inUse = true) {
    this.#ref = ref;
    this.#terminal = terminal;
    this.#x = ref[c.GridRef.x]! | (ref[c.GridRef.x + 1]! << 8);
    this.#changes = changeCount(terminal);
    this.#inUse = inUse;
  }

  get cell(): GridCell {
    const handle = this.#fresh(), { symbols, layout } = native();
    check(symbols.ghostty_grid_ref_cell(this.#ref, cellWords), "cell");
    const low = cellWords[0]!, high = cellWords[1]!;
    const copy = copyCells(cellWords, new RefSource(this.#ref), layout, []);
    const palette = usedPalette(copy, () => getPaletteBytes(handle, "COLOR_PALETTE"));
    return new GridCell(
      { ...copy, palette },
      this.#x,
      read(low, high, layout.cell.protected) !== 0,
      CONTENTS[read(low, high, layout.cell.semanticContent)] ?? "output",
    );
  }

  get row(): GridRow {
    this.#fresh();
    check(native().symbols.ghostty_grid_ref_row(this.#ref, row), "row");
    return {
      isWrapped: rowValue(c.RowData.WRAP) !== 0,
      isWrapContinuation: rowValue(c.RowData.WRAP_CONTINUATION) !== 0,
      hasKittyVirtualPlaceholder: rowValue(c.RowData.KITTY_VIRTUAL_PLACEHOLDER) !== 0,
      semanticPrompt: PROMPTS[rowValue(c.RowData.SEMANTIC_PROMPT)] ?? "none",
    };
  }

  /** The same as `cell.style`. */
  get style(): Style { return this.cell.style; }
  /** The same as `cell.text`. */
  get text(): string { return this.cell.text; }

  /** Where the link on this cell leads (OSC 8), or `null` if there is none. */
  get hyperlinkUri(): string | null {
    this.#fresh();
    const uri = readText((into) => {
      const result = native().symbols.ghostty_grid_ref_hyperlink_uri(this.#ref, into, into.length, length);
      if (result !== c.Result.OUT_OF_SPACE) check(result, "hyperlinkUri");
      return Number(length[0]);
    });
    return uri === "" ? null : uri;
  }

  /** The terminal's handle, if nothing changed since this was made. The library cannot tell, and would read freed memory. */
  #fresh(): Pointer {
    const handle = terminalHandle(this.#terminal);
    if (changeCount(this.#terminal) !== this.#changes) {
      throw new GhosttyError("Stale", "the terminal changed since this GridRef was made. Ask for a new one, or keep the place with terminal.trackGridRef()");
    }
    return handle;
  }
}

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_tracked_grid_ref_free(handle));

/**
 * Follows one cell while the terminal changes: when it moves up into the history, and when a resize wraps its line
 * again. Close it when done, because the terminal does a little work for each one whenever it moves lines.
 */
export class TrackedGridRef {
  readonly #terminal: Terminal;
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};

  /** The same as `terminal.trackGridRef(point)`. */
  constructor(terminal: Terminal, point: Point) {
    const at = readPoint(point);
    checkPoint(native().trackGridRef(exclusiveHandle(terminal), packPoint(at), slot), at, "trackGridRef");
    this.#handle = takeHandle();
    this.#terminal = terminal;
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /** False once the cell is gone: erased, dropped from the history, or lost with its terminal. */
  get hasValue(): boolean { return native().symbols.ghostty_tracked_grid_ref_has_value(this.#open()); }

  /** The cell as it is now, or `null` if it is gone. Like every `GridRef`, use it at once. */
  snapshot(): GridRef | null {
    const ref = new Uint8Array(new ArrayBuffer(c.GridRef.SIZE)), { symbols } = native();
    const result = symbols.ghostty_tracked_grid_ref_snapshot(this.#open(), ref);
    if (result === c.Result.NO_VALUE) return null;
    check(result, "snapshot");
    // Every cell of the screen in use is somewhere in "screen". Those of the other one are not.
    const place = symbols.ghostty_terminal_point_from_grid_ref(terminalHandle(this.#terminal), ref, c.PointTag.SCREEN, value);
    return new GridRef(this.#terminal, ref, place === c.Result.SUCCESS);
  }

  /** Where the cell is now, or `null` if it is gone or not in that space. It is on the screen it was found on, even if another is in use now. */
  point(space: Point["space"]): Coordinate | null {
    const handle = this.#open();
    return readCoordinate(space, (tag, into) => native().symbols.ghostty_tracked_grid_ref_point(handle, tag, into));
  }

  /** Follows another cell from now on. */
  set(point: Point): void {
    const at = readPoint(point), handle = this.#open();
    checkPoint(native().setTrackedGridRef(handle, exclusiveHandle(this.#terminal), packPoint(at)), at, "set");
  }

  /** Stops following. Closing twice does nothing, and closing after the terminal is fine. */
  close(): void {
    if (this.#handle === null) return;
    checkOutside(this.#terminal);
    const handle = this.#handle;
    this.#handle = null;
    forgotten.unregister(this.#life);
    native().symbols.ghostty_tracked_grid_ref_free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this TrackedGridRef is closed");
    return this.#handle;
  }
}

/** Reads the rest of the one cell that `ref` points at. */
class RefSource implements CellSource {
  readonly #ref: Uint8Array;

  constructor(ref: Uint8Array) {
    this.#ref = ref;
  }

  readStyle(): void {
    check(native().symbols.ghostty_grid_ref_style(this.#ref, style), "style");
  }

  readText(): string {
    const { symbols } = native();
    let result = symbols.ghostty_grid_ref_graphemes(this.#ref, codepoints, codepoints.length, length);
    if (result === c.Result.OUT_OF_SPACE) {
      codepoints = new Uint32Array(new ArrayBuffer(Number(length[0]) * 4));
      result = symbols.ghostty_grid_ref_graphemes(this.#ref, codepoints, codepoints.length, length);
    }
    check(result, "text");
    let text = "";
    for (let i = 0; i < Number(length[0]); i++) text += String.fromCodePoint(codepoints[i]!);
    return text;
  }
}

function rowValue(data: number): number {
  value[0] = 0; // Some are one byte, some are four.
  check(native().symbols.ghostty_row_get(row[0]!, data, value), "row");
  return value[0]!;
}
