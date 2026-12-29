import type { Pointer } from "bun:ffi";
import { check, checkInteger, GhosttyError } from "./error.ts";
import { FORMATTER, FormatterFormat, FormatterOption, Result, Selection } from "./generated.ts";
import { locate } from "./grid.ts";
import { native, slot, takeHandle } from "./library.ts";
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

/** Formats one screen of cells, without the history. */
export function formatScreen(
  terminal: Pointer,
  space: "active" | "viewport",
  { cols, rows }: { cols: number; rows: number },
  { emit, unwrap, trim, extras }: { emit: Format; unwrap: boolean; trim: boolean; extras: number },
): string {
  const formatter = create(terminal);
  try {
    setOption(formatter, "EMIT", FORMATS[emit]);
    setOption(formatter, "UNWRAP", unwrap);
    setOption(formatter, "TRIM", trim);
    setOption(formatter, "EXTRAS", extras);
    const selection = new Uint8Array(new ArrayBuffer(Selection.SIZE));
    selection.set(locate(terminal, { space, x: 0, y: 0 }), Selection.start);
    selection.set(locate(terminal, { space, x: cols - 1, y: rows - 1 }), Selection.end);
    check(native().symbols.ghostty_formatter_set(formatter, FormatterOption.SELECTION, selection), "SELECTION");
    return run(formatter);
  } finally {
    native().symbols.ghostty_formatter_free(formatter);
  }
}

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_formatter_free(handle));

/**
 * Exports a terminal as text, escape sequences, or HTML, with all of its history. For the visible screen alone,
 * use `terminal.text()` and `terminal.vt()`.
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

  /** The terminal's contents as they are now. */
  format(): string {
    const formatter = this.#open();
    terminalHandle(this.#terminal); // Throws if the terminal is closed. The library would read freed memory.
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

function checkFlag(value: boolean, name: string): boolean {
  if (typeof value !== "boolean") throw new GhosttyError("InvalidValue", `${name} must be true or false, not ${String(value)}`);
  return value;
}
