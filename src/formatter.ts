import type { Pointer } from "bun:ffi";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import { FORMATTER, FormatterFormat, FormatterOption, Result, Selection as NativeSelection } from "./generated.ts";
import { locate } from "./grid.ts";
import { native, slot, takeHandle } from "./library.ts";
import { selectionBytes, type Selection } from "./selection.ts";
import { terminalHandle, type Terminal } from "./terminal.ts";
import { readText } from "./text.ts";

/** What a formatter writes: text alone, the escape sequences that draw it again, or a web page. */
export type Format = "plain" | "vt" | "html";

/** State that VT output restores besides the text and its styles. Combine them with `|`. */
export const Extras = {
  /** All 256 palette colors, which replaces the ones the receiving terminal had. Also used by HTML. */
  PALETTE: FORMATTER.EXTRA_PALETTE,
  MODES: FORMATTER.EXTRA_MODES,
  SCROLLING_REGION: FORMATTER.EXTRA_SCROLLING_REGION,
  TABSTOPS: FORMATTER.EXTRA_TABSTOPS,
  PWD: FORMATTER.EXTRA_PWD,
  KEYBOARD: FORMATTER.EXTRA_KEYBOARD,
  CURSOR: FORMATTER.EXTRA_CURSOR,
  STYLE: FORMATTER.EXTRA_STYLE,
  HYPERLINK: FORMATTER.EXTRA_HYPERLINK,
  PROTECTION: FORMATTER.EXTRA_PROTECTION,
  KITTY_KEYBOARD: FORMATTER.EXTRA_KITTY_KEYBOARD,
  CHARSETS: FORMATTER.EXTRA_CHARSETS,
  NONE: FORMATTER.EXTRAS_NONE,
  ALL: FORMATTER.EXTRAS_ALL,
  /** What a new formatter has: the palette, and the style and link that new text gets. */
  DEFAULT: FORMATTER.EXTRAS_DEFAULT,
} as const;

const FORMATS: Readonly<Record<Format, number>> = { plain: FormatterFormat.PLAIN, vt: FormatterFormat.VT, html: FormatterFormat.HTML };

// Scratch space. Safe to share, because nothing here can run a callback.
const word = new Uint32Array(new ArrayBuffer(4));
const length = new BigUint64Array(new ArrayBuffer(8));

function create(terminal: Pointer): Pointer {
  check(native().symbols.ghostty_formatter_terminal_new(null, slot, terminal), "new Formatter");
  return takeHandle();
}

/** For the options that are an int, a set of bits, or a bool, which takes the first byte. */
function setOption(formatter: Pointer, option: "EMIT" | "UNWRAP" | "TRIM" | "EXTRAS", value: number | boolean): void {
  word[0] = Number(value);
  check(native().symbols.ghostty_formatter_set(formatter, FormatterOption[option], word), option);
}

function run(formatter: Pointer): string {
  return readText((into) => {
    const result = native().symbols.ghostty_formatter_format_buf(formatter, into, into.length, length);
    if (result !== Result.OUT_OF_SPACE) check(result, "format");
    return Number(length[0]);
  });
}

interface Options {
  readonly emit: Format;
  readonly unwrap: boolean;
  readonly trim: boolean;
  readonly extras: number;
}

/** Formats one screen of cells, without the history. */
export function formatScreen(terminal: Pointer, space: "active" | "viewport", { cols, rows }: { cols: number; rows: number }, options: Options): string {
  const selection = new Uint8Array(new ArrayBuffer(NativeSelection.SIZE));
  selection.set(locate(terminal, { space, x: 0, y: 0 }), NativeSelection.start);
  selection.set(locate(terminal, { space, x: cols - 1, y: rows - 1 }), NativeSelection.end);
  return formatSelection(terminal, selection, options);
}

/** Formats the cells of a GhosttySelection. */
export function formatSelection(terminal: Pointer, selection: Uint8Array, { emit, unwrap, trim, extras }: Options): string {
  const formatter = create(terminal);
  try {
    setOption(formatter, "EMIT", FORMATS[emit]);
    setOption(formatter, "UNWRAP", unwrap);
    setOption(formatter, "TRIM", trim);
    setOption(formatter, "EXTRAS", extras);
    setSelection(formatter, selection);
    return run(formatter);
  } finally {
    native().symbols.ghostty_formatter_free(formatter);
  }
}

function setSelection(formatter: Pointer, selection: Uint8Array | null): void {
  check(native().symbols.ghostty_formatter_set(formatter, FormatterOption.SELECTION, selection), "SELECTION");
}

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_formatter_free(handle));

/**
 * Exports a terminal as text, escape sequences, or HTML, with all of its history. For the visible screen alone,
 * use `terminal.text()` and `terminal.vt()`, and for the text of a selection `selection.text()`.
 */
export class Formatter {
  readonly #terminal: Terminal;
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  #emit: Format = "plain";
  #unwrap = false;
  #trim = true;
  #extras: number = Extras.DEFAULT;
  #selection: Selection | null = null;

  constructor(terminal: Terminal) {
    this.#handle = create(terminalHandle(terminal));
    this.#terminal = terminal;
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /** What `format()` writes. Starts as `"plain"`. */
  get emit(): Format { return this.#emit; }
  set emit(emit: Format) {
    if (typeof emit !== "string" || !Object.hasOwn(FORMATS, emit)) throw new GhosttyError("InvalidValue", `emit must be "plain", "vt", or "html", not ${String(emit)}`);
    setOption(this.#open(), "EMIT", FORMATS[emit]);
    this.#emit = emit;
  }

  /** Joins the rows of a line that was too long for the screen. Starts as `false`. */
  get unwrap(): boolean { return this.#unwrap; }
  set unwrap(unwrap: boolean) {
    setOption(this.#open(), "UNWRAP", checkFlag(unwrap, "unwrap"));
    this.#unwrap = unwrap;
  }

  /** Leaves out the spaces at the end of each line. Starts as `true`. */
  get trim(): boolean { return this.#trim; }
  set trim(trim: boolean) {
    setOption(this.#open(), "TRIM", checkFlag(trim, "trim"));
    this.#trim = trim;
  }

  /** What else VT output restores: bits of `Extras`, combined with `|`. Starts as `Extras.DEFAULT`. */
  get extras(): number { return this.#extras; }
  set extras(extras: number) {
    setOption(this.#open(), "EXTRAS", checkInteger(extras, 0, Extras.ALL, "extras"));
    this.#extras = extras;
  }

  /** Writes only this part. `null`, the start value, is everything. Once the terminal changes, `format()` throws until you set a new one. */
  get selection(): Selection | null { return this.#selection; }
  set selection(selection: Selection | null) {
    const formatter = this.#open();
    if (selection === null) setSelection(formatter, null);
    else selectionBytes(selection, this.#terminal);
    this.#selection = selection;
  }

  /** The terminal's contents as they are now. */
  format(): string {
    const formatter = this.#open();
    terminalHandle(this.#terminal); // Throws if the terminal is closed. The library would read freed memory.
    // The same goes for a stale selection. The library keeps the one it was given last, and cannot tell.
    if (this.#selection !== null) setSelection(formatter, selectionBytes(this.#selection, this.#terminal));
    return run(formatter);
  }

  /** Frees the formatter, not the terminal. Closing twice does nothing. */
  close(): void {
    if (this.#handle === null) return;
    const handle = this.#handle;
    this.#handle = null;
    forgotten.unregister(this.#life);
    native().symbols.ghostty_formatter_free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this Formatter is closed");
    return this.#handle;
  }
}
