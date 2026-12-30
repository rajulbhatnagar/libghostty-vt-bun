import { JSCallback, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import type { Rgb } from "./cell.ts";
import { LateAnswer, readClipboardRead, readClipboardWrite, replyToRead, replyToWrite, type ClipboardRead, type ClipboardReadReply, type ClipboardWrite } from "./clipboard.ts";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import { CURSOR_STYLES, type CursorStyle } from "./cursor.ts";
import { encodeSnapshot } from "./decoder.ts";
import { writeDeviceAttributes, type DeviceAttributes } from "./device.ts";
import { Extras, formatScreen } from "./formatter.ts";
import * as c from "./generated.ts";
import { GridRef, locate, pointFromGridRef, readPoint, TrackedGridRef, type Coordinate, type GridCell, type Point } from "./grid.ts";
import { native, slot, takeHandle } from "./library.ts";
import { Mode } from "./mode.ts";
import { SHAPES, type Shape } from "./mouse.ts";
import * as selecting from "./selection.ts";
import type { Selection, SelectLineOptions, SelectWordOptions } from "./selection.ts";
import { copyBytes, encode, readStringAt } from "./text.ts";
import * as values from "./values.ts";

/** One call into the library that may run callbacks. Calls nest when a callback feeds another terminal. */
interface Call {
  readonly terminal: Terminal;
  /** Held here so that the memory the library is reading cannot be collected. */
  readonly input: Uint8Array | null;
  readonly outer: Call | null;
  errors: unknown[] | null;
  /** A question that was just left for later. The next thing the library writes is its refusal. */
  late: LateAnswer | null;
}

let current: Call | null = null;
const shared = new Uint8Array(new ArrayBuffer(64 * 1024));

/** Bytes for the library, in memory that never moves. */
function fixed(text: string): Uint8Array {
  const bytes = encode(text), copy = new Uint8Array(new ArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
}
// What the library's own reset leaves as it was: a sequence or a character cut off in the middle, which CAN ends, the
// text, background, and cursor colors that the program chose (OSC 110 to 112), and the pointer it asked for (OSC 22).
const CANCEL = fixed("\x18"), RESET_CHOICES = fixed("\x1b]110\x1b\\\x1b]111\x1b\\\x1b]112\x1b\\\x1b]22;text\x1b\\");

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

/** What a program is told about your colors, so that it can choose fitting ones. */
export type ColorScheme = "light" | "dark";

/** What a program wants to tell the person. */
export interface DesktopNotification {
  /** Empty if the program gave none. */
  readonly title: string;
  readonly body: string;
}

export interface PasteOptions {
  /** Pastes even what could run a command. `false` if left out. */
  readonly allowUnsafe?: boolean;
}

interface Callbacks {
  bell: ((terminal: Terminal) => void) | null;
  ptyWrite: ((terminal: Terminal, data: Uint8Array) => void) | null;
  titleChanged: ((terminal: Terminal) => void) | null;
  size: ((terminal: Terminal) => SizeReportSize | null) | null;
  pwdChanged: ((terminal: Terminal) => void) | null;
  colorScheme: ((terminal: Terminal) => ColorScheme | null) | null;
  deviceAttributes: ((terminal: Terminal) => DeviceAttributes | null) | null;
  renderHold: ((terminal: Terminal, held: boolean) => void) | null;
  reset: ((terminal: Terminal) => void) | null;
  desktopNotification: ((terminal: Terminal, notification: DesktopNotification) => void) | null;
  clipboardWrite: ((terminal: Terminal, write: ClipboardWrite) => boolean | Promise<boolean>) | null;
  clipboardRead: ((terminal: Terminal, read: ClipboardRead) => ClipboardReadReply | null | Promise<ClipboardReadReply | null>) | null;
}
const NO_CALLBACKS: Readonly<Callbacks> = {
  bell: null, ptyWrite: null, titleChanged: null, size: null, pwdChanged: null, colorScheme: null, deviceAttributes: null, renderHold: null, reset: null,
  desktopNotification: null, clipboardWrite: null, clipboardRead: null,
};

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

/** Gives the library an answer that is there already, with `reply`. One that is still to come goes to the program by itself. */
function answerQuestion<T extends ClipboardReadReply | boolean | null>(terminal: Terminal, late: LateAnswer, run: () => T | Promise<T>, reply: (answer: T) => void): void {
  const call = current!;
  call.late = null;
  const answer = run();
  if (typeof (answer as Promise<T> | null | undefined)?.then !== "function") return reply(answer as T);
  call.late = late;
  const asker = askerOf(terminal);
  const finish = (answer: T | null): void => {
    const data = askerOf(terminal) === asker ? late.bytes(answer) : null;
    try {
      if (data !== null) callbacksOf(terminal).ptyWrite?.(terminal, data); // A closed terminal has no callbacks.
    } catch {
      // There is no call to throw it from, and most likely the program is gone.
    }
  };
  Promise.resolve(answer).then(finish, () => finish(null));
}

// The library only calls back during a call we made, so one native callback serves every terminal and `current` says
// which one it is for. Nothing outside JavaScript ever refers to a Terminal, so a forgotten one is collected.
const makeNative: Readonly<Record<keyof Callbacks, () => JSCallback>> = {
  bell: () => new JSCallback(() => answer(undefined, (terminal, { bell }) => bell?.(terminal)), c.CALLBACKS.TerminalBellFn),
  titleChanged: () => new JSCallback(() => answer(undefined, (terminal, { titleChanged }) => titleChanged?.(terminal)), c.CALLBACKS.TerminalTitleChangedFn),
  ptyWrite: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, data: Pointer, length: bigint) =>
    answer(undefined, (terminal, { ptyWrite }) => {
      const bytes = copyBytes(data, Number(length)), { late } = current!;
      current!.late = null;
      if (late === null || !late.hold(bytes)) ptyWrite?.(terminal, bytes);
    }), c.CALLBACKS.TerminalWritePtyFn),
  size: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, out: Pointer) =>
    answer(false, (terminal, { size }) => writeSize(out, size?.(terminal) ?? null)), c.CALLBACKS.TerminalSizeFn),
  pwdChanged: () => new JSCallback(() => answer(undefined, (terminal, { pwdChanged }) => pwdChanged?.(terminal)), c.CALLBACKS.TerminalPwdChangedFn),
  colorScheme: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, out: Pointer) =>
    answer(false, (terminal, { colorScheme }) => writeColorScheme(out, colorScheme?.(terminal) ?? null)), c.CALLBACKS.TerminalColorSchemeFn),
  deviceAttributes: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, out: Pointer) =>
    answer(false, (terminal, { deviceAttributes }) => {
      const attributes = deviceAttributes?.(terminal) ?? null;
      if (attributes !== null) writeDeviceAttributes(new DataView(toArrayBuffer(out, 0, c.DeviceAttributes.SIZE)), attributes);
      return attributes !== null;
    }), c.CALLBACKS.TerminalDeviceAttributesFn),
  renderHold: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, held: boolean) =>
    answer(undefined, (terminal, { renderHold }) => renderHold?.(terminal, held)), c.CALLBACKS.TerminalRenderHoldFn),
  reset: () => new JSCallback(() => answer(undefined, (terminal, { reset }) => reset?.(terminal)), c.CALLBACKS.TerminalResetFn),
  desktopNotification: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, notification: Pointer) =>
    answer(undefined, (terminal, { desktopNotification }) => desktopNotification?.(terminal, readNotification(notification))), c.CALLBACKS.TerminalDesktopNotificationFn),
  clipboardWrite: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, request: Pointer) =>
    answer(undefined, (terminal, { clipboardWrite }) => {
      const write = readClipboardWrite(request);
      answerQuestion(terminal, new LateAnswer(null), () => clipboardWrite?.(terminal, write) ?? false, (done) => replyToWrite(request, done));
    }), c.CALLBACKS.TerminalClipboardWriteFn),
  clipboardRead: () => new JSCallback((_terminal: Pointer, _userdata: Pointer, request: Pointer) =>
    answer(undefined, (terminal, { clipboardRead }) => {
      const read = readClipboardRead(request);
      answerQuestion(terminal, new LateAnswer(read), () => clipboardRead?.(terminal, read) ?? null, (reply) => replyToRead(request, reply));
    }), c.CALLBACKS.TerminalClipboardReadFn),
};
const OPTIONS = {
  bell: "BELL", ptyWrite: "WRITE_PTY", titleChanged: "TITLE_CHANGED", size: "SIZE", pwdChanged: "PWD_CHANGED",
  colorScheme: "COLOR_SCHEME", deviceAttributes: "DEVICE_ATTRIBUTES", renderHold: "RENDER_HOLD", reset: "RESET",
  desktopNotification: "DESKTOP_NOTIFICATION", clipboardWrite: "CLIPBOARD_WRITE", clipboardRead: "CLIPBOARD_READ",
} as const;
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

function readNotification(notification: Pointer): DesktopNotification {
  const at = c.TerminalDesktopNotification, view = new DataView(toArrayBuffer(notification, 0, at.SIZE));
  return { title: readStringAt(view, at.title), body: readStringAt(view, at.body) };
}

function writeColorScheme(out: Pointer, scheme: ColorScheme | null): boolean {
  if (scheme === null) return false;
  if (scheme !== "light" && scheme !== "dark") throw new GhosttyError("InvalidValue", 'onColorScheme must return "light", "dark", or null');
  new DataView(toArrayBuffer(out, 0, 4)).setInt32(0, scheme === "dark" ? c.ColorScheme.DARK : c.ColorScheme.LIGHT, true);
  return true;
}

/** Where a terminal's handle is while it is open. What must outlive a forgotten Terminal holds this and not the Terminal. */
export interface HandleBox {
  handle: Pointer | null;
}

const forgotten = new FinalizationRegistry<HandleBox>(freeTerminal);

function freeTerminal(box: HandleBox): void {
  const { handle } = box;
  box.handle = null;
  native().symbols.ghostty_terminal_free(handle);
}

let callbacksOf: (terminal: Terminal) => Callbacks;
let countChange: (terminal: Terminal) => void;
/** Stands for the program in the terminal. Another one after a reset, which must not get what was meant for the one before. */
let askerOf: (terminal: Terminal) => object;
/** The native handle, for the rest of this package. Throws for anything but an open Terminal. */
export let terminalHandle: (terminal: Terminal) => Pointer;
/**
 * The same, for what works on the insides of the terminal without counting as a change. It throws in the terminal's own
 * callbacks. With `changes`, it counts as one.
 */
export let exclusiveHandle: (terminal: Terminal, changes?: boolean) => Pointer;
/** Throws in the terminal's own callbacks, whether or not it is closed. */
export let checkOutside: (terminal: Terminal) => void;
/** The handle for as long as there is one. */
export let lastHandle: (terminal: Terminal) => HandleBox;
/** Makes `reader` the last to read this terminal's changes. Returns whether it already was. */
export let claimReader: (terminal: Terminal, reader: object) => boolean;
/** Makes a Terminal of a native one that nothing else uses. */
export let adoptTerminal: (handle: Pointer) => Terminal;
/** Goes up whenever the terminal may have changed. */
export let changeCount: (terminal: Terminal) => number;

/** For the constructor: the native terminal to use, and not a new one. */
let adopted: Pointer | null = null;

/** The modes that are on in a new terminal. */
let onAtFirst: ReadonlySet<Mode> | null = null;
function modesAtFirst(): ReadonlySet<Mode> {
  if (onAtFirst === null) {
    using terminal = new Terminal(1, 1);
    onAtFirst = new Set(Object.values(Mode).filter((mode) => terminal.mode(mode)));
  }
  return onAtFirst;
}

/** A terminal: it takes the bytes a program prints and keeps the screen they produce. */
export class Terminal {
  readonly #box: HandleBox;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  #inCall = false;
  #reader: object | null = null;
  #changes = 0;
  /** The modes that `vt()` always writes out. The library leaves out any that are at this terminal's own default, which the other one may not share. */
  readonly #writtenModes = new Set<Mode>([Mode.WRAPAROUND]);
  /** It comes from a snapshot, which has defaults of its own that the library does not tell. */
  readonly #isLoaded: boolean;
  readonly #callbacks: Callbacks = { ...NO_CALLBACKS };
  // The library does not give these back.
  #cursorStyle: Exclude<CursorStyle, "blockHollow"> | null = null;
  #cursorBlink: boolean | null = null;
  #resizePullScrollback = true;
  #asker = {};

  static {
    callbacksOf = (terminal) => terminal.#callbacks;
    countChange = (terminal) => { terminal.#changes++; };
    askerOf = (terminal) => terminal.#asker;
    changeCount = (terminal) => terminal.#changes;
    terminalHandle = (terminal) => {
      if (typeof terminal !== "object" || terminal === null || !(#box in terminal)) {
        throw new GhosttyError("InvalidValue", "expected a Terminal");
      }
      return terminal.#open();
    };
    exclusiveHandle = (terminal, changes = false) => {
      const handle = terminalHandle(terminal);
      checkOutside(terminal);
      if (changes) terminal.#changes++;
      return handle;
    };
    checkOutside = (terminal) => {
      if (terminal.#inCall) throw new GhosttyError("InCallback", "a Terminal cannot be changed or closed inside its own callback, nor can what follows it");
    };
    lastHandle = (terminal) => terminal.#box;
    adoptTerminal = (handle) => {
      adopted = handle;
      return new Terminal(1, 1);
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
    this.#isLoaded = adopted !== null;
    if (adopted === null) check(native().symbols.ghostty_terminal_new(null, slot, cols, rows), "new Terminal");
    this.#box = { handle: adopted ?? takeHandle() };
    adopted = null;
    forgotten.register(this.#life, this.#box, this.#life);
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

  /**
   * Back to how it was when new, with an empty screen and no history. The size, the callbacks, the limits, and the defaults stay.
   * Clipboard questions still open are dropped, so the next program does not get the answers.
   */
  reset(): void {
    const handle = this.#changeable();
    this.#asker = {};
    const call = this.#enter(null);
    try {
      const { symbols } = native();
      if (!values.getFlag(handle, "VT_GROUND")) symbols.ghostty_terminal_vt_write(handle, CANCEL, CANCEL.length);
      symbols.ghostty_terminal_reset(handle);
      symbols.ghostty_terminal_vt_write(handle, RESET_CHOICES, RESET_CHOICES.length);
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
   * Only `onPtyWrite` can also run later, for an answer about the clipboard that took its time.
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

  /** Sets what happens when a program changes `pwd`. */
  onPwdChanged(callback: ((terminal: Terminal) => void) | null): void { this.#on("pwdChanged", callback); }

  /** Sets the answer to a program that asks whether your colors are light or dark. Return `null` to give none, as happens without this. */
  onColorScheme(callback: ((terminal: Terminal) => ColorScheme | null) | null): void { this.#on("colorScheme", callback); }

  /** Sets the answer to a program that asks what terminal this is. Return `null` for the library's own, as happens without this: a VT220 with colors. */
  onDeviceAttributes(callback: ((terminal: Terminal) => DeviceAttributes | null) | null): void { this.#on("deviceAttributes", callback); }

  /**
   * Sets what happens when a program begins to draw in one go (`held` is true) and when it is done (false), with
   * `Mode.SYNCHRONIZED_OUTPUT`. Do not draw in between, or half a picture shows. Set a time limit, because a program can
   * fail to end it. The end comes from `reset` and `resize` too.
   */
  onRenderHold(callback: ((terminal: Terminal, held: boolean) => void) | null): void { this.#on("renderHold", callback); }

  /** Sets what happens after a program resets the terminal (`ESC c`). The title and folder are gone then, without a call for those. */
  onReset(callback: ((terminal: Terminal) => void) | null): void { this.#on("reset", callback); }

  /**
   * Sets what happens when a program asks to show a notification (OSC 9 or OSC 777). Any program can, also one on another
   * computer, so do not take the text for your own.
   */
  onDesktopNotification(callback: ((terminal: Terminal, notification: DesktopNotification) => void) | null): void { this.#on("desktopNotification", callback); }

  /**
   * Sets what happens when a program writes to the clipboard (OSC 52, OSC 1337, or OSC 5522). Any program can, also one on
   * another computer. Return `true` once it is there and `false` if it is not, or a promise for that. Only programs that
   * use OSC 5522, the Kitty protocol, hear which.
   */
  onClipboardWrite(callback: ((terminal: Terminal, write: ClipboardWrite) => boolean | Promise<boolean>) | null): void { this.#on("clipboardWrite", callback); }

  /**
   * Sets what a program gets when it asks for the clipboard (OSC 52 or OSC 5522). **Any program can ask, also one on
   * another computer, and there can be a password on it. So ask the person first.** Return `null` to refuse, as happens
   * without this. To take your time, return a promise. The terminal goes on meanwhile.
   *
   * The answer goes out through `onPtyWrite`, in the form that the program asked in. A promise that is rejected, or gives
   * something wrong, refuses, without an error that you would see. If the terminal was closed or `reset()` meanwhile,
   * nothing is sent. Set a time limit of your own: the program waits, and may be gone by the time you answer.
   */
  onClipboardRead(callback: ((terminal: Terminal, read: ClipboardRead) => ClipboardReadReply | null | Promise<ClipboardReadReply | null>) | null): void { this.#on("clipboardRead", callback); }

  /**
   * Types text into the program as a paste, in the form it asked for. The bytes go out through `onPtyWrite`, so set that first.
   *
   * **Text that could run a command by itself throws a `GhosttyError` with the code `"Rejected"`**, and nothing is sent. That is
   * a line end, unless the program turned on `Mode.BRACKETED_PASTE`, and always the end marker of such a paste. Ask the
   * person, and then use `allowUnsafe`. Control characters are sent as spaces either way.
   *
   * Returns whether there was anything to paste.
   */
  paste(data: string | Uint8Array, { allowUnsafe = false }: PasteOptions = {}): boolean {
    checkFlag(allowUnsafe, "allowUnsafe");
    const bytes = typeof data === "string" ? encode(data) : data;
    if (!(bytes instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "paste takes a string or a Uint8Array");
    const copy = new Uint8Array(bytes), { ptr: at, len, SIZE } = c.String; // By its real length, whatever its `length` says.
    // A GhosttyString and then its text, in memory that never moves. A callback may paste elsewhere, so it is not shared.
    const input = new Uint8Array(new ArrayBuffer(Math.ceil((SIZE + copy.length + 1) / 8) * 8)), string = new BigUint64Array(input.buffer, 0, SIZE / 8);
    input.set(copy, SIZE);
    string[at / 8] = BigInt(ptr(input, SIZE));
    string[len / 8] = BigInt(copy.length);
    const handle = this.#changeable();
    if (this.#callbacks.ptyWrite === null) throw new GhosttyError("InvalidValue", "paste sends its bytes through onPtyWrite, which is not set");
    const pasted = new Uint32Array(new ArrayBuffer(4)), call = this.#enter(input);
    let result;
    try {
      result = native().paste(handle, string, allowUnsafe, pasted);
    } finally {
      this.#leave(call);
    }
    rethrow(call);
    if (result === c.Result.REJECTED) throw new GhosttyError("Rejected", "this text could run a command by itself. Ask first, and then paste it with { allowUnsafe: true }");
    check(result, "paste");
    return pasted[0] !== 0;
  }

  /** One cell, history included. For a whole screen, `RenderState` is far quicker. */
  gridRef(point: Point): GridRef {
    const at = readPoint(point);
    return new GridRef(this, locate(this.#open(), at));
  }

  /** The same, but it follows its cell when the terminal changes. Close it when done. */
  trackGridRef(point: Point): TrackedGridRef {
    return new TrackedGridRef(this, point);
  }

  /** Where a cell is in one of the spaces, or `null` if it is not in that one. */
  pointFromGridRef(ref: GridRef, space: Point["space"]): Coordinate | null {
    return pointFromGridRef(this, ref, space);
  }

  /** The cells from `start` to `end`, both included, as running text or as a block. This and the next five only make a `Selection`. To show it, set `selection`. */
  select(start: GridRef, end: GridRef, rectangle = false): Selection { return selecting.select(this, start, end, rectangle); }

  /** Everything, history included, without the empty rows and spaces around it. `null` if there is nothing. */
  selectAll(): Selection | null {
    return selecting.readSelection(this, "selectAll", (handle, out) => native().symbols.ghostty_terminal_select_all(handle, out));
  }

  /** The line this cell is in, with all of its rows if it was too long for one. `null` if it is empty. */
  selectLine(ref: GridRef, options: SelectLineOptions = {}): Selection | null { return selecting.selectLine(this, ref, options); }

  /** The output of the command that this cell is in, in a shell that marks it (OSC 133). `null` anywhere else. */
  selectOutput(ref: GridRef): Selection | null { return selecting.selectOutput(this, ref); }

  /** The word this cell is in, or the run of characters between words. `null` for an empty cell. */
  selectWord(ref: GridRef, options: SelectWordOptions = {}): Selection | null { return selecting.selectWord(this, ref, options); }

  /** What `selectWord` gives for the first cell from `start` towards `end` that is not empty. `null` if all are. */
  selectWordBetween(start: GridRef, end: GridRef, options: SelectWordOptions = {}): Selection | null { return selecting.selectWordBetween(this, start, end, options); }

  /**
   * What is selected. The rows of a snapshot show it. The terminal moves it along when it scrolls, so read it again when
   * you need it. A reset drops it, and so does a switch of screens.
   *
   * **It stays when the text under it changes, or leaves the history, and then covers other text.** To copy what the
   * person selected, take its `text()` at the time, or set this to `null` when output changes it.
   */
  get selection(): Selection | null {
    return selecting.readSelection(this, "selection", (handle, out) => native().symbols.ghostty_terminal_get(handle, c.TerminalData.SELECTION, out));
  }
  /** This is a change, so it makes earlier references and selections stale, the one you give included. */
  set selection(selection: Selection | null) {
    const bytes = selection === null ? null : selecting.selectionBytes(selection, this);
    values.set(this.#changeable(), "SELECTION", bytes);
  }

  /** The text on screen now, scrolled or not. One line for each row, without the spaces and empty rows at the end. */
  text(): string {
    return formatScreen(this.#open(), "viewport", this, { emit: "plain", unwrap: false, trim: true, extras: Extras.NONE });
  }

  /**
   * Escape sequences that draw this screen in another terminal, for example after a reconnect. Write them to a new or
   * reset terminal of the same size.
   *
   * For all of a terminal, history included, use `encodeSnapshot()` if the other side has this library too.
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
    let screen = formatScreen(handle, "active", this, {
      emit: "vt",
      unwrap: this.#wrapsAgain(),
      trim: false,
      extras: Extras.ALL & ~Extras.PALETTE, // All 256 colors would replace the other terminal's own.
    });
    const written = new Set(this.#writtenModes);
    if (this.#isLoaded) {
      for (const mode of Object.values(Mode)) {
        const on = values.getMode(handle, mode);
        // Only what the library left out. Twice is not the same as once: with `Mode.ENABLE_MODE3` on, a second `Mode._132_COLUMN` changes the size.
        if (on !== modesAtFirst().has(mode) && !(SCREEN_MODES as readonly Mode[]).includes(mode) && !screen.includes(modeSequence(mode, on))) written.add(mode);
      }
    }
    // This one goes last. Before the library's own modes, it would let `Mode._132_COLUMN` among them change the size.
    const last = written.delete(Mode.ENABLE_MODE3) ? modeSequence(Mode.ENABLE_MODE3, values.getMode(handle, Mode.ENABLE_MODE3)) : "";
    for (const mode of written) modes += modeSequence(mode, values.getMode(handle, mode));
    // The other terminal switches screens when it reads one of these modes. But here they can disagree with the screen in
    // use: after `setMode`, or when a program enters with one and leaves with another. Then the screen counts.
    const on = SCREEN_MODES.filter((mode) => values.getMode(handle, mode));
    if (this.activeScreen === "primary") for (const mode of on) screen = screen.replace(modeSequence(mode, true), ""); // Modes come first, so this is never text.
    else if (on.length === 0) modes += modeSequence(Mode.ALT_SCREEN_SAVE, true);
    return changedColors(handle) + modes + screen + last;
  }

  /**
   * Saves the whole terminal as bytes: both screens, the history, modes, colors, limits, title, and even a sequence that the
   * output so far ends in the middle of. A `snapshot.Decoder` loads them, in this library or any other build of the same version.
   *
   * They leave out the callbacks, how far it is scrolled, what is selected, `continuationMaxBytes`, `clipboardWriteMaxBytes`, and
   * `resizePullScrollback`. Set those again. `defaultCursorStyle` and `defaultCursorBlink` do come along, but both say `null`
   * in the loaded terminal, because the library does not give them back.
   *
   * It throws a `GhosttyError` with the code `"MidSequence"` if that is not possible right now, because the output so far
   * ends in the middle of a sequence that was not kept. Try again once `isVtGround` is true, or see `continuationMaxBytes`.
   *
   * **Experimental.** The bytes may look different in any version of the library, so do not keep them for a later one.
   * They hold everything that was printed, passwords included.
   */
  encodeSnapshot(): Uint8Array<ArrayBuffer> {
    return encodeSnapshot(exclusiveHandle(this));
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
  /** The pointer the program wants to see (OSC 22). `"text"` at first. */
  get mouseShape(): Shape { return SHAPES.name(values.getU32(this.#open(), "MOUSE_SHAPE"), "default"); }
  /** Bits of `key.KittyKeyFlags`. A `key.Encoder` takes them over by itself. */
  get kittyKeyboardFlags(): number { return values.getU8(this.#open(), "KITTY_KEYBOARD_FLAGS"); }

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
  /**
   * Whether a taller window shows rows from the history again, as it does at first. If not, it gets empty rows at the
   * bottom. Set this to `false` if the program's own terminal has no history, such as the console of Windows. The two would
   * show different things after a resize.
   */
  get resizePullScrollback(): boolean {
    this.#open();
    return this.#resizePullScrollback;
  }
  set resizePullScrollback(pull: boolean) {
    const packed = values.packInt(Number(checkFlag(pull, "resizePullScrollback")));
    values.set(this.#changeable(), "RESIZE_PULL_SCROLLBACK", packed);
    this.#resizePullScrollback = pull;
  }
  get scrollbar(): Scrollbar {
    const [total, offset, len] = values.getSizes(this.#open(), "SCROLLBAR", 3) as [number, number, number];
    return { total, offset, len };
  }
  /** Not scrolled: the screen shows what the program draws on. */
  get viewportActive(): boolean { return values.getFlag(this.#open(), "VIEWPORT_ACTIVE"); }

  /** The output so far does not end in the middle of a character or an escape sequence. */
  get isVtGround(): boolean { return values.getFlag(this.#open(), "VT_GROUND"); }
  /**
   * How much of an unfinished character or escape sequence to keep, in bytes. 0, the start value, keeps nothing.
   *
   * `encodeSnapshot()` needs that part when the output so far ends in the middle of one, and throws without it. So set
   * this before the first output. 1 MB is enough for all but large images and clipboards.
   */
  get continuationMaxBytes(): number { return values.getSize(this.#open(), "CONTINUATION_MAX_BYTES") ?? 0; }
  set continuationMaxBytes(limit: number) {
    const packed = values.packLimit(checkInteger(limit, 0, Number.MAX_SAFE_INTEGER, "continuationMaxBytes"), "continuationMaxBytes");
    values.set(this.#changeable(), "CONTINUATION_MAX_BYTES", packed);
  }
  /**
   * How much a program may write to the clipboard at a time with the Kitty protocol (OSC 5522), in bytes. 64 MiB at first,
   * and `null` is no limit. More than that is refused without a call to `onClipboardWrite`. A write that has begun keeps the limit it began with.
   *
   * It does not apply to the older sequences (OSC 52 and OSC 1337). For those the library stops at 8 MiB of base64, or 6 MB.
   */
  get clipboardWriteMaxBytes(): number | null {
    const limit = values.getSize(this.#open(), "CLIPBOARD_WRITE_MAX_BYTES");
    return limit !== null && limit <= Number.MAX_SAFE_INTEGER ? limit : null; // The library says "no limit" with its largest number.
  }
  set clipboardWriteMaxBytes(limit: number | null) {
    const packed = values.packLimit(limit, "clipboardWriteMaxBytes");
    values.set(this.#changeable(), "CLIPBOARD_WRITE_MAX_BYTES", packed);
  }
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

  /** The cursor that a program gets when it asks for yours. `null`, the start value, is the library's own, a block. */
  get defaultCursorStyle(): Exclude<CursorStyle, "blockHollow"> | null {
    this.#open();
    return this.#cursorStyle;
  }
  set defaultCursorStyle(style: Exclude<CursorStyle, "blockHollow"> | null) {
    const number = style === null ? -1 : CURSOR_STYLES.indexOf(style);
    if (style !== null && (number < 0 || (style as CursorStyle) === "blockHollow")) throw new GhosttyError("InvalidValue", `defaultCursorStyle must be "bar", "block", "underline", or null, not ${String(style)}`);
    values.set(this.#changeable(), "DEFAULT_CURSOR_STYLE", style === null ? null : values.packInt(number));
    this.#cursorStyle = style;
  }
  /** Whether that cursor blinks. `null`, the start value, is the library's own, which does not. */
  get defaultCursorBlink(): boolean | null {
    this.#open();
    return this.#cursorBlink;
  }
  set defaultCursorBlink(blink: boolean | null) {
    const packed = blink === null ? null : values.packInt(Number(checkFlag(blink, "defaultCursorBlink")));
    values.set(this.#changeable(), "DEFAULT_CURSOR_BLINK", packed);
    this.#cursorBlink = blink;
  }

  /** Frees the terminal. Closing twice does nothing. */
  close(): void {
    if (this.#box.handle === null) return;
    this.#changeable();
    Object.assign(this.#callbacks, NO_CALLBACKS);
    forgotten.unregister(this.#life);
    freeTerminal(this.#box);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    const { handle } = this.#box;
    if (handle === null) throw new GhosttyError("Closed", "this Terminal is closed");
    return handle;
  }

  #changeable(): Pointer {
    const handle = this.#open();
    checkOutside(this);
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
    return (current = { terminal: this, input, outer: current, errors: null, late: null });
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
