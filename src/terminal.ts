import { JSCallback, toArrayBuffer, type Pointer } from "bun:ffi";
import type { Rgb } from "./cell.ts";
import { check, checkInteger, GhosttyError } from "./error.ts";
import { Extras, formatScreen } from "./formatter.ts";
import * as c from "./generated.ts";
import { GridRef, type GridCell, type Point } from "./grid.ts";
import { native, slot, takeHandle } from "./library.ts";
import { Mode } from "./mode.ts";
import { copyBytes, encode } from "./text.ts";
import * as values from "./values.ts";

/** One call into the library that may run callbacks. Calls nest when a callback feeds another terminal. */
interface Call {
  readonly terminal: Terminal;
  /** Held here so that the memory the library is reading cannot be collected. */
  readonly input: Uint8Array | null;
  readonly outer: Call | null;
  errors: unknown[] | null;
}

let current: Call | null = null;
const shared = new Uint8Array(new ArrayBuffer(64 * 1024));

/** Bytes for the library, in memory that never moves. */
function fixed(text: string): Uint8Array {
  const bytes = encode(text), copy = new Uint8Array(new ArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
}
// What the library's own reset leaves as it was: a sequence or a character cut off in the middle, which CAN ends, and
// the text, background, and cursor colors that the program chose (OSC 110 to 112).
const CANCEL = fixed("\x18"), RESET_COLORS = fixed("\x1b]110\x1b\\\x1b]111\x1b\\\x1b]112\x1b\\");

/** The modes that switch to the alternate screen when a program sets them. */
const SCREEN_MODES = [Mode.ALT_SCREEN_LEGACY, Mode.ALT_SCREEN, Mode.ALT_SCREEN_SAVE] as const;

/** What a program is told about the size of its terminal. The cell sizes are in pixels. */
export interface SizeReportSize {
  readonly rows: number;
  readonly columns: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
}

/** Where to scroll: to either end, by some rows (up is negative), to a row counted from the oldest, or by some shell prompts. */
export type ScrollViewport = "top" | "bottom" | { readonly delta: number } | { readonly row: number } | { readonly deltaPrompt: number };

/** What there is for a scroll bar, in rows. `offset` rows are above the `len` that are on screen. */
export interface Scrollbar {
  readonly total: number;
  readonly offset: number;
  readonly len: number;
}

interface Callbacks {
  bell: ((terminal: Terminal) => void) | null;
  ptyWrite: ((terminal: Terminal, data: Uint8Array) => void) | null;
  titleChanged: ((terminal: Terminal) => void) | null;
  size: ((terminal: Terminal) => SizeReportSize | null) | null;
}

/** Runs one of the user's callbacks. An error waits for the call into the library to return, because it cannot pass through. */
function answer<T>(otherwise: T, run: (terminal: Terminal, callbacks: Callbacks) => T): T {
  const call = current!;
  try {
    return run(call.terminal, callbacksOf(call.terminal));
  } catch (error) {
    (call.errors ??= []).push(error);
    return otherwise;
  } finally {
    countChange(call.terminal); // The library goes on to change the terminal, so references from in here end here.
  }
}

// The library only calls back during a call we made, so one native callback serves every terminal and `current` says
// which one it is for. Nothing outside JavaScript ever refers to a Terminal, so a forgotten one is collected.
const makeNative: Readonly<Record<keyof Callbacks, () => JSCallback>> = {
  bell: () => new JSCallback(() => answer(undefined, (terminal, { bell }) => bell?.(terminal)), c.CALLBACKS.TerminalBellFn),
  titleChanged: () => new JSCallback(() => answer(undefined, (terminal, { titleChanged }) => titleChanged?.(terminal)), c.CALLBACKS.TerminalTitleChangedFn),
  ptyWrite: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, data: Pointer, length: bigint) =>
    answer(undefined, (terminal, { ptyWrite }) => ptyWrite?.(terminal, copyBytes(data, Number(length)))), c.CALLBACKS.TerminalWritePtyFn),
  size: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, out: Pointer) =>
    answer(false, (terminal, { size }) => writeSize(out, size?.(terminal) ?? null)), c.CALLBACKS.TerminalSizeFn),
};
const OPTIONS = { bell: "BELL", ptyWrite: "WRITE_PTY", titleChanged: "TITLE_CHANGED", size: "SIZE" } as const;
const natives: Partial<Record<keyof Callbacks, JSCallback>> = {};

function writeSize(out: Pointer, size: SizeReportSize | null): boolean {
  if (size === null) return false;
  if (typeof size !== "object") throw new GhosttyError("InvalidValue", "onSize must return a size or null");
  const { rows, columns, cellWidth, cellHeight } = size, at = c.SizeReportSize;
  checkInteger(rows, 0, 0xffff, "rows");
  checkInteger(columns, 0, 0xffff, "columns");
  checkInteger(cellWidth, 0, 0xffffffff, "cellWidth");
  checkInteger(cellHeight, 0, 0xffffffff, "cellHeight");
  const view = new DataView(toArrayBuffer(out, 0, at.SIZE));
  view.setUint16(at.rows, rows, true);
  view.setUint16(at.columns, columns, true);
  view.setUint32(at.cell_width, cellWidth, true);
  view.setUint32(at.cell_height, cellHeight, true);
  return true;
}

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_terminal_free(handle));

let callbacksOf: (terminal: Terminal) => Callbacks;
let countChange: (terminal: Terminal) => void;
/** The native handle, for the rest of this package. Throws for anything but an open Terminal. */
export let terminalHandle: (terminal: Terminal) => Pointer;
/** Makes `reader` the last to read this terminal's changes. Returns whether it already was. */
export let claimReader: (terminal: Terminal, reader: object) => boolean;
/** Goes up whenever the terminal may have changed. */
export let changeCount: (terminal: Terminal) => number;

/** A terminal: it takes the bytes a program prints and keeps the screen they produce. */
export class Terminal {
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  #inCall = false;
  #reader: object | null = null;
  #changes = 0;
  /** The modes that `vt()` always writes out. The library leaves out any that are at this terminal's own default, which the other one may not share. */
  readonly #writtenModes = new Set<Mode>([Mode.WRAPAROUND]);
  readonly #callbacks: Callbacks = { bell: null, ptyWrite: null, titleChanged: null, size: null };

  static {
    callbacksOf = (terminal) => terminal.#callbacks;
    countChange = (terminal) => { terminal.#changes++; };
    changeCount = (terminal) => terminal.#changes;
    terminalHandle = (terminal) => {
      if (typeof terminal !== "object" || terminal === null || !(#handle in terminal)) {
        throw new GhosttyError("InvalidValue", "expected a Terminal");
      }
      return terminal.#open();
    };
    claimReader = (terminal, reader) => {
      const same = terminal.#reader === reader;
      terminal.#reader = reader;
      return same;
    };
  }

  /** Both sizes are in cells, from 1 to 65535. */
  constructor(cols: number, rows: number) {
    checkInteger(cols, 1, 0xffff, "cols");
    checkInteger(rows, 1, 0xffff, "rows");
    check(native().symbols.ghostty_terminal_new(null, slot, cols, rows), "new Terminal");
    this.#handle = takeHandle();
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /**
   * Feeds a program's output to the terminal. Never fails on malformed input.
   *
   * The input is copied first, so a callback may do anything to `data`. If a callback throws, the rest of
   * the input is still processed, and then this throws that error (an `AggregateError` if there were more).
   */
  vtWrite(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? encode(data) : data;
    if (!(bytes instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "vtWrite takes a string or a Uint8Array");
    const length = checkInteger(bytes.length, 0, Number.MAX_SAFE_INTEGER, "length");
    // The shared buffer is taken when this write comes from another terminal's callback.
    const input = current === null && length <= shared.length ? shared : new Uint8Array(new ArrayBuffer(length));
    input.set(bytes);
    const handle = this.#changeable(); // Read last: nothing of the caller's runs between here and the write.
    const call = this.#enter(input);
    try {
      native().symbols.ghostty_terminal_vt_write(handle, input, length);
    } finally {
      this.#leave(call);
    }
    rethrow(call);
  }

  /** Changes the size. Text on the main screen is wrapped again. The pixel sizes are what a program sees when it asks. */
  resize(cols: number, rows: number, cellWidthPx = 0, cellHeightPx = 0): void {
    const handle = this.#changeable();
    checkInteger(cols, 1, 0xffff, "cols");
    checkInteger(rows, 1, 0xffff, "rows");
    checkInteger(cellWidthPx, 0, 0xffffffff, "cellWidthPx");
    checkInteger(cellHeightPx, 0, 0xffffffff, "cellHeightPx");
    const call = this.#enter(null);
    let result;
    try {
      result = native().symbols.ghostty_terminal_resize(handle, cols, rows, cellWidthPx, cellHeightPx);
    } finally {
      this.#leave(call);
    }
    check(result, "resize");
    rethrow(call);
  }

  /** Back to how it was when new, with an empty screen and no history. The size, the callbacks, the limits, and the defaults stay. */
  reset(): void {
    const handle = this.#changeable();
    const call = this.#enter(null);
    try {
      const { symbols } = native();
      if (!values.getFlag(handle, "VT_GROUND")) symbols.ghostty_terminal_vt_write(handle, CANCEL, CANCEL.length);
      symbols.ghostty_terminal_reset(handle);
      symbols.ghostty_terminal_vt_write(handle, RESET_COLORS, RESET_COLORS.length);
    } finally {
      this.#leave(call);
    }
    rethrow(call);
  }

  /** Moves the view over the history. What the program does is not affected, and new output does not move it back. */
  scrollViewport(to: ScrollViewport): void {
    const behavior = packScroll(to);
    check(native().scrollViewport(this.#changeable(), behavior), "scrollViewport");
  }

  /**
   * Sets what happens when a program rings the bell, replacing any earlier callback. `null` removes it.
   *
   * This and the other callbacks run in the middle of `vtWrite`. They may read this terminal, but not change or close it.
   */
  onBell(callback: ((terminal: Terminal) => void) | null): void { this.#on("bell", callback); }

  /**
   * Sets where the terminal's answers go, such as the cursor position when a program asks for it. Pass them on to the
   * program as if they were typed. Without this it gets no answers. The bytes are yours to keep.
   */
  onPtyWrite(callback: ((terminal: Terminal, data: Uint8Array) => void) | null): void { this.#on("ptyWrite", callback); }

  /** Sets what happens when a program changes `title`. */
  onTitleChanged(callback: ((terminal: Terminal) => void) | null): void { this.#on("titleChanged", callback); }

  /**
   * Sets the answer to a program that asks for the terminal's size. Return `null` to give none, as happens without this.
   * The answer goes out through `onPtyWrite`.
   */
  onSize(callback: ((terminal: Terminal) => SizeReportSize | null) | null): void { this.#on("size", callback); }

  /** One cell, history included. For a whole screen, `RenderState` is far quicker. */
  gridRef(point: Point): GridRef {
    return new GridRef(this, point);
  }

  /** The text on screen now, scrolled or not. One line for each row, without the spaces and empty rows at the end. */
  text(): string {
    return formatScreen(this.#open(), "viewport", this, { emit: "plain", unwrap: false, trim: true, extras: Extras.NONE });
  }

  /**
   * Escape sequences that draw this screen in another terminal, for example after a reconnect. Write them to a new or
   * reset terminal of the same size.
   *
   * They restore the screen the program draws on, whether or not this one is scrolled: text, styles, links, the cursor
   * position, the modes, and the colors the program changed. They leave out the history, the other screen while a
   * full-screen program runs, the title, and the shape of the cursor. Joined emoji can come apart, or separate ones
   * join, if `Mode.GRAPHEME_CLUSTER` changed after they were printed.
   *
   * They also leave out a sequence or character that the output so far ends in the middle of, and the other terminal
   * would show the rest of it as text. So if more output is to follow there, call this while `isVtGround` is true.
   */
  vt(): string {
    const handle = this.#open();
    let modes = "";
    for (const mode of this.#writtenModes) modes += modeSequence(mode, values.getMode(handle, mode));
    let screen = formatScreen(handle, "active", this, {
      emit: "vt",
      unwrap: this.#wrapsAgain(),
      trim: false,
      extras: Extras.ALL & ~Extras.PALETTE, // All 256 colors would replace the other terminal's own.
    });
    // The other terminal switches screens when it reads one of these modes. But here they can disagree with the screen in
    // use: after `setMode`, or when a program enters with one and leaves with another. Then the screen counts.
    const on = SCREEN_MODES.filter((mode) => values.getMode(handle, mode));
    if (this.activeScreen === "primary") for (const mode of on) screen = screen.replace(modeSequence(mode, true), ""); // Modes come first, so this is never text.
    else if (on.length === 0) modes += modeSequence(Mode.ALT_SCREEN_SAVE, true);
    return changedColors(handle) + modes + screen;
  }

  /**
   * Whether long lines can go into `vt()` whole, for the other terminal to wrap in the same places. Then it knows that
   * the rows belong together, and a later resize treats them so. But it only wraps where text meets the edge, so with
   * a gap there the rows go in one by one. The same goes for a gap before a wide character that did not fit, because
   * the library miscounts the empty cells of such a row.
   */
  #wrapsAgain(): boolean {
    if (!this.mode(Mode.WRAPAROUND)) return false;
    const { cols, rows } = this;
    /** The last cell of the row before, if that row goes on in this one. */
    let before: GridCell | null = null;
    /** The cell next to `before` is empty. */
    let gapBefore = false;
    for (let y = 0; y < rows; y++) {
      const ref = this.gridRef({ space: "active", x: 0, y }), { isWrapped, isWrapContinuation } = ref.row, first = ref.cell;
      if (y > 0 && isWrapContinuation !== (before !== null)) return false;
      if (before !== null && (first.text === "" || (before.text === "" && before.wide === "narrow") || (before.wide === "spacerHead" && (first.wide !== "wide" || gapBefore)))) return false;
      before = isWrapped ? this.gridRef({ space: "active", x: cols - 1, y }).cell : null;
      if (before?.wide === "spacerHead") {
        const next = cols > 1 ? this.gridRef({ space: "active", x: cols - 2, y }).cell : null;
        gapBefore = next === null || (next.text === "" && next.wide !== "spacerTail");
      }
    }
    return before === null;
  }

  mode(mode: Mode): boolean { return values.getMode(this.#open(), mode); }

  /** Sets a mode as if the program had. Only the setting changes: `Mode.ALT_SCREEN`, for one, does not switch screens. */
  setMode(mode: Mode, value: boolean): void {
    values.set(this.#changeable(), "MODE", values.packMode(mode, value));
  }

  /** Sets a mode now and after every reset. Throws for the few that stand for more than a setting, such as the alternate screen. */
  setDefaultMode(mode: Mode, value: boolean): void {
    values.set(this.#changeable(), "MODE_DEFAULT", values.packMode(mode, value));
    this.#writtenModes.add(mode);
  }

  get cols(): number { return values.getU16(this.#open(), "COLS"); }
  get rows(): number { return values.getU16(this.#open(), "ROWS"); }
  /** The width of all columns, from the cell size given to `resize`. */
  get widthPx(): number { return values.getU32(this.#open(), "WIDTH_PX"); }
  get heightPx(): number { return values.getU32(this.#open(), "HEIGHT_PX"); }

  /** Where the program's next character goes, in the active area. For drawing, use `cursor` of a snapshot. */
  get cursorX(): number { return values.getU16(this.#open(), "CURSOR_X"); }
  get cursorY(): number { return values.getU16(this.#open(), "CURSOR_Y"); }
  get isCursorVisible(): boolean { return values.getFlag(this.#open(), "CURSOR_VISIBLE"); }
  /** The last column was just filled, so the next character starts a new row. */
  get isCursorPendingWrap(): boolean { return values.getFlag(this.#open(), "CURSOR_PENDING_WRAP"); }
  /** The cursor is at a shell's prompt or in the command being typed, in a shell that marks them (OSC 133). */
  get isCursorAtPrompt(): boolean { return values.getFlag(this.#open(), "CURSOR_AT_PROMPT"); }
  /** Full-screen programs use the `alternate` one, which has no history. */
  get activeScreen(): "primary" | "alternate" {
    return values.getU32(this.#open(), "ACTIVE_SCREEN") === c.TerminalScreen.ALTERNATE ? "alternate" : "primary";
  }
  /** The program wants to hear about the mouse. */
  get isMouseTracking(): boolean { return values.getFlag(this.#open(), "MOUSE_TRACKING"); }

  /** Empty if the program set none. Setting it here does not call `onTitleChanged`. */
  get title(): string { return values.getString(this.#open(), "TITLE"); }
  set title(title: string) {
    const packed = values.packString(title, "title");
    values.set(this.#changeable(), "TITLE", packed);
  }
  /**
   * The folder the program says it is in (OSC 7), as it was sent, which is usually a `file://` address.
   *
   * Setting it throws if there are control characters in it, which a folder's name can have. `vt()` writes it out as it
   * is, so they could end the sequence there and start another. Encode them, as `Bun.pathToFileURL` does.
   */
  get pwd(): string { return values.getString(this.#open(), "PWD"); }
  set pwd(pwd: string) {
    const packed = values.packString(pwd, "pwd");
    if (/[\x00-\x1f\x7f-\x9f]/.test(pwd)) throw new GhosttyError("InvalidValue", "pwd must not have control characters in it");
    values.set(this.#changeable(), "PWD", packed);
  }

  /** Rows in all, history and screen. */
  get totalRows(): number { return values.getSize(this.#open(), "TOTAL_ROWS") ?? 0; }
  get scrollbackRows(): number { return values.getSize(this.#open(), "SCROLLBACK_ROWS") ?? 0; }
  /**
   * How much memory history may take. `null` is no limit, and 0 is no history.
   *
   * **This limit and `scrollbackMaxLines` both apply, and the smaller one wins.** This one starts very small: 10,000 bytes,
   * which the library rounds up to one block of about 400 KB, or several hundred rows. So to keep more lines, raise this one as well.
   */
  get scrollbackMaxBytes(): number | null { return values.getSize(this.#open(), "SCROLLBACK_MAX_BYTES"); }
  set scrollbackMaxBytes(limit: number | null) {
    const packed = values.packLimit(limit, "scrollbackMaxBytes");
    values.set(this.#changeable(), "SCROLLBACK_MAX_BYTES", packed);
  }
  /**
   * How many rows of history to keep, roughly. `null`, the start value, is no limit. The library drops whole blocks of
   * several hundred rows, so what is left can be that much less or more. A limit of 100 can leave a single row.
   *
   * **This limit and `scrollbackMaxBytes` both apply, and the smaller one wins.** Setting only this one does not keep
   * more than the few hundred rows that the other starts with.
   */
  get scrollbackMaxLines(): number | null { return values.getSize(this.#open(), "SCROLLBACK_MAX_LINES"); }
  set scrollbackMaxLines(limit: number | null) {
    const packed = values.packLimit(limit, "scrollbackMaxLines");
    values.set(this.#changeable(), "SCROLLBACK_MAX_LINES", packed);
  }
  get scrollbar(): Scrollbar {
    const [total, offset, len] = values.getSizes(this.#open(), "SCROLLBAR", 3) as [number, number, number];
    return { total, offset, len };
  }
  /** Not scrolled: the screen shows what the program draws on. */
  get viewportActive(): boolean { return values.getFlag(this.#open(), "VIEWPORT_ACTIVE"); }

  /** The output so far does not end in the middle of a character or an escape sequence. */
  get isVtGround(): boolean { return values.getFlag(this.#open(), "VT_GROUND"); }
  /** Some output was lost to an internal failure, such as running out of memory. It stays true. */
  get didVtProcessingError(): boolean { return values.getFlag(this.#open(), "VT_PROCESSING_ERROR"); }

  /** The color for text that has none: the program's choice, or else `defaultFgColor`. `null` if neither is set. */
  get fgColor(): Rgb | null { return values.getColor(this.#open(), "COLOR_FOREGROUND"); }
  get bgColor(): Rgb | null { return values.getColor(this.#open(), "COLOR_BACKGROUND"); }
  get cursorColor(): Rgb | null { return values.getColor(this.#open(), "COLOR_CURSOR"); }
  /** 256 colors, with those the program changed. */
  get colorPalette(): Rgb[] { return values.getPalette(this.#open(), "COLOR_PALETTE"); }

  /** Your theme's color for text, which a program can override. `null` for none. */
  get defaultFgColor(): Rgb | null { return values.getColor(this.#open(), "COLOR_FOREGROUND_DEFAULT"); }
  set defaultFgColor(color: Rgb | null) { this.#setColor("COLOR_FOREGROUND", color, "defaultFgColor"); }
  get defaultBgColor(): Rgb | null { return values.getColor(this.#open(), "COLOR_BACKGROUND_DEFAULT"); }
  set defaultBgColor(color: Rgb | null) { this.#setColor("COLOR_BACKGROUND", color, "defaultBgColor"); }
  get defaultCursorColor(): Rgb | null { return values.getColor(this.#open(), "COLOR_CURSOR_DEFAULT"); }
  set defaultCursorColor(color: Rgb | null) { this.#setColor("COLOR_CURSOR", color, "defaultCursorColor"); }
  /** Your theme's 256 colors. */
  get defaultColorPalette(): Rgb[] { return values.getPalette(this.#open(), "COLOR_PALETTE_DEFAULT"); }
  set defaultColorPalette(colors: readonly Rgb[]) {
    const packed = values.packPalette(colors);
    values.set(this.#changeable(), "COLOR_PALETTE", packed);
  }

  /** Frees the terminal. Closing twice does nothing. */
  close(): void {
    if (this.#handle === null) return;
    const handle = this.#changeable();
    this.#handle = null;
    Object.assign(this.#callbacks, { bell: null, ptyWrite: null, titleChanged: null, size: null });
    forgotten.unregister(this.#life);
    native().symbols.ghostty_terminal_free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this Terminal is closed");
    return this.#handle;
  }

  #changeable(): Pointer {
    const handle = this.#open();
    if (this.#inCall) throw new GhosttyError("InCallback", "a Terminal cannot be changed or closed inside its own callback");
    this.#changes++;
    return handle;
  }

  #on<K extends keyof Callbacks>(name: K, callback: Callbacks[K]): void {
    const handle = this.#changeable();
    if (callback !== null && typeof callback !== "function") throw new GhosttyError("InvalidValue", "a callback is a function or null");
    values.set(handle, OPTIONS[name], callback === null ? null : (natives[name] ??= makeNative[name]()).ptr!);
    this.#callbacks[name] = callback;
  }

  #setColor(name: "COLOR_FOREGROUND" | "COLOR_BACKGROUND" | "COLOR_CURSOR", color: Rgb | null, property: string): void {
    const packed = color === null ? null : values.packColors([color], property);
    values.set(this.#changeable(), name, packed);
  }

  #enter(input: Uint8Array | null): Call {
    this.#inCall = true;
    return (current = { terminal: this, input, outer: current, errors: null });
  }

  #leave(call: Call): void {
    current = call.outer;
    this.#inCall = false;
  }
}

function rethrow({ errors }: Call): void {
  if (errors === null) return;
  throw errors.length === 1 ? errors[0] : new AggregateError(errors, "several callbacks threw");
}

function packScroll(to: ScrollViewport): BigUint64Array {
  const { TOP, BOTTOM, DELTA, ROW, DELTA_PROMPT } = c.TerminalScrollViewportTag;
  const pack = (tag: number, value: number): BigUint64Array => {
    const packed = new BigUint64Array(new ArrayBuffer(c.TerminalScrollViewport.SIZE));
    packed[c.TerminalScrollViewport.tag / 8] = BigInt(tag);
    packed[c.TerminalScrollViewport.value / 8] = BigInt(value); // A negative number wraps around to its 64-bit form.
    return packed;
  };
  if (to === "top") return pack(TOP, 0);
  if (to === "bottom") return pack(BOTTOM, 0);
  if (typeof to === "object" && to !== null) {
    const { delta, row, deltaPrompt } = to as { delta?: number; row?: number; deltaPrompt?: number };
    const most = Number.MAX_SAFE_INTEGER;
    if ([delta, row, deltaPrompt].filter((value) => value !== undefined).length === 1) {
      if (delta !== undefined) return pack(DELTA, checkInteger(delta, -most, most, "delta"));
      if (row !== undefined) return pack(ROW, checkInteger(row, 0, most, "row"));
      return pack(DELTA_PROMPT, checkInteger(deltaPrompt!, -most, most, "deltaPrompt"));
    }
  }
  throw new GhosttyError("InvalidValue", 'scrollViewport takes "top", "bottom", or one of { delta }, { row }, and { deltaPrompt }');
}

/** The sequence that turns a mode on or off. The top bit of a mode marks the ANSI ones, which have no question mark. */
const modeSequence = (mode: Mode, on: boolean): string => `\x1b[${(mode & 0x8000) === 0 ? "?" : ""}${mode & 0x7fff}${on ? "h" : "l"}`;

/** The sequences that set the colors in which a terminal differs from its defaults (OSC 4 and OSC 10 to 12). */
function changedColors(handle: Pointer): string {
  const code = ({ r, g, b }: Rgb): string => `rgb:${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("/")}`;
  const same = (a: Rgb | null | undefined, b: Rgb | null | undefined): boolean => a?.r === b?.r && a?.g === b?.g && a?.b === b?.b;
  let changed = "";
  const defaults = values.getPalette(handle, "COLOR_PALETTE_DEFAULT");
  values.getPalette(handle, "COLOR_PALETTE").forEach((color, i) => {
    if (!same(color, defaults[i])) changed += `\x1b]4;${i};${code(color)}\x1b\\`;
  });
  for (const [number, name] of [[10, "COLOR_FOREGROUND"], [11, "COLOR_BACKGROUND"], [12, "COLOR_CURSOR"]] as const) {
    const color = values.getColor(handle, name);
    if (color !== null && !same(color, values.getColor(handle, `${name}_DEFAULT`))) changed += `\x1b]${number};${code(color)}\x1b\\`;
  }
  return changed;
}
