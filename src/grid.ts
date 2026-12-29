// One cell at a time, anywhere in the terminal, history included. For a whole screen, RenderState is far quicker.
import type { Pointer } from "bun:ffi";
import { Cell, copyCells, read, style, usedPalette, type CellsCopy, type CellSource, type Style } from "./cell.ts";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native } from "./library.ts";
import { changeCount, terminalHandle, type Terminal } from "./terminal.ts";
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

/** The native reference to the cell at `point`. It is good until the terminal changes. */
export function locate(terminal: Pointer, { space, x, y }: Point): Uint8Array {
  const ref = new Uint8Array(new ArrayBuffer(c.GridRef.SIZE));
  pointWords[c.Point.tag / 4] = SPACES.indexOf(space);
  pointWords[(c.Point.value + c.PointCoordinate.x) / 4] = x;
  pointWords[(c.Point.value + c.PointCoordinate.y) / 4] = y;
  const result = native().gridRef(terminal, pointWords, ref);
  if (result === c.Result.INVALID_VALUE) throw new GhosttyError("InvalidValue", `there is no cell ${x}, ${y} in the ${space}`);
  check(result, "gridRef");
  return ref;
}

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

  /** The same as `terminal.gridRef(point)`. */
  constructor(terminal: Terminal, point: Point) {
    if (typeof point !== "object" || point === null) throw new GhosttyError("InvalidValue", "a point is an object like { space: \"active\", x: 0, y: 0 }");
    // The terminal's handle comes last: reading the caller's object may run the caller's code.
    const { space, x, y } = point;
    if (!SPACES.includes(space)) throw new GhosttyError("InvalidValue", `space must be one of ${SPACES.join(", ")}, not ${String(space)}`);
    checkInteger(x, 0, 0xffff, "x");
    checkInteger(y, 0, 0xffffffff, "y");
    this.#ref = locate(terminalHandle(terminal), { space, x, y });
    this.#terminal = terminal;
    this.#x = x;
    this.#changes = changeCount(terminal);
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
      throw new GhosttyError("Stale", "the terminal changed since this GridRef was made. Ask for a new one with terminal.gridRef()");
    }
    return handle;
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
