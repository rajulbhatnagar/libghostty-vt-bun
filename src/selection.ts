// Selections: ranges of cells to copy, to show as selected, or to find words and lines with.
import type { Pointer } from "bun:ffi";
import { check, checkFlag, GhosttyError } from "./error.ts";
import { Extras, formatSelection } from "./formatter.ts";
import * as c from "./generated.ts";
import { GridRef, packPoint, readPoint, refBytesInUse, type Point } from "./grid.ts";
import { native } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { changeCount, terminalHandle, type Terminal } from "./terminal.ts";
import { codepoints, type Codepoints } from "./text.ts";

/**
 * Which way a selection runs. `"mirroredForward"` and `"mirroredReverse"` are for rectangles from the top right to the
 * bottom left, and back.
 */
export type SelectionOrder = NameOf<typeof c.SelectionOrder>;
/** How to move the end of a selection, as Shift with an arrow key does. */
export type SelectionAdjustment = NameOf<typeof c.SelectionAdjust>;

const ORDERS = names<SelectionOrder>(c.SelectionOrder), ADJUSTMENTS = names<SelectionAdjustment>(c.SelectionAdjust);

export interface SelectLineOptions {
  /** The characters to leave out at both ends. The library's own if left out: spaces, tabs, and empty cells. */
  readonly whitespace?: string;
  /** Stops where a shell's prompt, the command, or its output begins, in a shell that marks them (OSC 133). */
  readonly semanticPromptBoundary?: boolean;
}

export interface SelectWordOptions {
  /** The characters that end a word. The library's own if left out: spaces, quotes, brackets, and a few more. */
  readonly boundaryCodepoints?: string;
}

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const word = new Uint32Array(new ArrayBuffer(4));

/** The bytes of a fresh selection in this terminal, for the library to read. */
export let selectionBytes: (selection: Selection, terminal: Terminal) => Uint8Array;

/**
 * A range of cells, both ends included. `terminal.select()` and the like make one. It is not what the terminal shows as
 * selected until you set `terminal.selection`.
 *
 * Use it at once: any call that changes the terminal makes it stale, and then it throws. To keep one, keep its ends with
 * `terminal.trackGridRef()`.
 */
export class Selection {
  readonly #terminal: Terminal;
  readonly #changes: number;
  readonly #bytes: Uint8Array;

  static {
    selectionBytes = (selection, terminal) => {
      if (typeof selection !== "object" || selection === null || !(#bytes in selection)) throw new GhosttyError("InvalidValue", "expected a Selection, as terminal.select() gives");
      if (selection.#terminal !== terminal) throw new GhosttyError("InvalidValue", "this Selection belongs to another Terminal");
      selection.#fresh();
      return selection.#bytes;
    };
  }

  /** `bytes` is a GhosttySelection that the library gave just now. It is kept. */
  constructor(terminal: Terminal, bytes: Uint8Array) {
    this.#terminal = terminal;
    this.#changes = changeCount(terminal);
    this.#bytes = bytes;
  }

  /** Where it began. That can be after `end`, if it was made upwards or to the left. */
  get start(): GridRef { return this.#end(c.Selection.start); }
  get end(): GridRef { return this.#end(c.Selection.end); }
  /** A block with `start` and `end` at opposite corners, not running text. */
  get rectangle(): boolean {
    this.#fresh();
    return this.#bytes[c.Selection.rectangle] !== 0;
  }

  /** What there is to copy: lines too long for the screen are joined, and spaces at the end of lines are left out. A `Formatter` can do more. */
  text(): string {
    return formatSelection(this.#fresh(), this.#bytes, { emit: "plain", unwrap: true, trim: true, extras: Extras.NONE });
  }

  /** Moves `end`, wherever that is, and changes this object. */
  adjust(adjustment: SelectionAdjustment): void {
    const number = ADJUSTMENTS.number(adjustment, "adjustment");
    check(native().symbols.ghostty_terminal_selection_adjust(this.#fresh(), this.#bytes, number), "adjust");
  }

  contains(point: Point): boolean {
    const at = readPoint(point);
    word[0] = 0;
    const result = native().selectionContains(this.#fresh(), this.#bytes, packPoint(at), word);
    if (result === c.Result.INVALID_VALUE) return false; // There is no such cell.
    check(result, "contains");
    return word[0] !== 0;
  }

  equals(other: Selection): boolean {
    const bytes = selectionBytes(other, this.#terminal);
    word[0] = 0;
    check(native().symbols.ghostty_terminal_selection_equal(this.#fresh(), this.#bytes, bytes, word), "equals");
    return word[0] !== 0;
  }

  order(): SelectionOrder {
    check(native().symbols.ghostty_terminal_selection_order(this.#fresh(), this.#bytes, word), "order");
    return ORDERS.name(word[0]!, "forward");
  }

  /** The same cells, running the other way if need be. The two mirrored orders are the same as `"forward"` here. */
  toOrdered(desired: SelectionOrder): Selection {
    const number = ORDERS.number(desired, "desired"), out = newBytes();
    check(native().symbols.ghostty_terminal_selection_ordered(this.#fresh(), this.#bytes, number, out), "toOrdered");
    return new Selection(this.#terminal, out);
  }

  #end(at: number): GridRef {
    this.#fresh();
    return new GridRef(this.#terminal, this.#bytes.slice(at, at + c.GridRef.SIZE));
  }

  /** The terminal's handle, if nothing changed since this was made. The library cannot tell, and would read freed memory. */
  #fresh(): Pointer {
    const handle = terminalHandle(this.#terminal);
    if (changeCount(this.#terminal) !== this.#changes) throw new GhosttyError("Stale", "the terminal changed since this Selection was made. Make a new one");
    return handle;
  }
}

const newBytes = (): Uint8Array => new Uint8Array(new ArrayBuffer(c.Selection.SIZE));

/** The selection that `fill` writes, or `null` if there is nothing to select. */
export function readSelection(terminal: Terminal, what: string, fill: (handle: Pointer, out: Uint8Array) => number): Selection | null {
  const out = newBytes();
  const result = fill(terminalHandle(terminal), out);
  if (result === c.Result.NO_VALUE) return null;
  check(result, what);
  return new Selection(terminal, out);
}

export function select(terminal: Terminal, start: GridRef, end: GridRef, rectangle: boolean): Selection {
  checkFlag(rectangle, "rectangle");
  const bytes = newBytes();
  bytes.set(refBytesInUse(start, terminal), c.Selection.start);
  bytes.set(refBytesInUse(end, terminal), c.Selection.end);
  bytes[c.Selection.rectangle] = Number(rectangle);
  return new Selection(terminal, bytes);
}

/** A struct of options: its size first, then references, then characters by address and count. */
function pack(size: number, refs: readonly [at: number, ref: Uint8Array][], charactersAt: number, characters: Codepoints | null): Uint8Array {
  const bytes = new Uint8Array(new ArrayBuffer(size)), longs = new BigUint64Array(bytes.buffer);
  longs[0] = BigInt(size);
  for (const [at, ref] of refs) bytes.set(ref, at);
  if (characters !== null) {
    longs[charactersAt / 8] = BigInt(characters.address);
    longs[charactersAt / 8 + 1] = BigInt(characters.length);
  }
  return bytes;
}

/** Kept here while the library reads them by address. */
let held: Codepoints | null;
const hold = (characters: string | undefined, name: string): Codepoints | null => (held = characters === undefined ? null : codepoints(characters, name));

export function selectLine(terminal: Terminal, ref: GridRef, { whitespace, semanticPromptBoundary = false }: SelectLineOptions): Selection | null {
  checkFlag(semanticPromptBoundary, "semanticPromptBoundary");
  const at = c.TerminalSelectLineOptions, characters = hold(whitespace, "whitespace");
  const options = pack(at.SIZE, [[at.ref, refBytesInUse(ref, terminal)]], at.whitespace, characters);
  options[at.semantic_prompt_boundary] = Number(semanticPromptBoundary);
  return readSelection(terminal, "selectLine", (handle, out) => native().symbols.ghostty_terminal_select_line(handle, options, out));
}

export function selectWord(terminal: Terminal, ref: GridRef, { boundaryCodepoints }: SelectWordOptions): Selection | null {
  const at = c.TerminalSelectWordOptions, characters = hold(boundaryCodepoints, "boundaryCodepoints");
  const options = pack(at.SIZE, [[at.ref, refBytesInUse(ref, terminal)]], at.boundary_codepoints, characters);
  return readSelection(terminal, "selectWord", (handle, out) => native().symbols.ghostty_terminal_select_word(handle, options, out));
}

export function selectWordBetween(terminal: Terminal, start: GridRef, end: GridRef, { boundaryCodepoints }: SelectWordOptions): Selection | null {
  const at = c.TerminalSelectWordBetweenOptions, characters = hold(boundaryCodepoints, "boundaryCodepoints");
  const options = pack(at.SIZE, [[at.start, refBytesInUse(start, terminal)], [at.end, refBytesInUse(end, terminal)]], at.boundary_codepoints, characters);
  return readSelection(terminal, "selectWordBetween", (handle, out) => native().symbols.ghostty_terminal_select_word_between(handle, options, out));
}

export function selectOutput(terminal: Terminal, ref: GridRef): Selection | null {
  const bytes = refBytesInUse(ref, terminal);
  return readSelection(terminal, "selectOutput", (handle, out) => native().symbols.ghostty_terminal_select_output(handle, bytes, out));
}
