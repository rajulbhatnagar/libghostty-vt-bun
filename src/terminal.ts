import { JSCallback, toArrayBuffer, type Pointer } from "bun:ffi";
import { isAbsolute } from "node:path";
import { styleNow, type Rgb, type Style } from "./cell.ts";
import { LateAnswer, readClipboardRead, readClipboardWrite, replyToRead, replyToWrite, type ClipboardRead, type ClipboardReadReply, type ClipboardWrite } from "./clipboard.ts";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import { CURSOR_STYLES, type CursorStyle } from "./cursor.ts";
import { encodeSnapshot } from "./decoder.ts";
import { writeDeviceAttributes, type DeviceAttributes } from "./device.ts";
import * as effects from "./effects.ts";
import type { ProgramStatus, ProgressReport, ResizeWindow, SemanticPromptEvent, UnknownSequence } from "./effects.ts";
import { Extras, formatScreen } from "./formatter.ts";
import * as c from "./generated.ts";
import { GridRef, locate, pointFromGridRef, readPoint, TrackedGridRef, type Coordinate, type GridCell, type Point } from "./grid.ts";
import { native, slot, takeHandle } from "./library.ts";
import * as memory from "./memory.ts";
import type { CompressionMode, CompressionResult, MemoryUsage } from "./memory.ts";
import { Mode } from "./mode.ts";
import { SHAPES, type Shape } from "./mouse.ts";
import { packPaste, type PackedPaste, type PasteContents, type PasteOptions } from "./pasting.ts";
import { packSize } from "./report.ts";
import * as selecting from "./selection.ts";
import type { Selection, SelectLineOptions, SelectWordOptions } from "./selection.ts";
import { Graphics } from "./kitty.ts";
import { copyBytes, encode, readBytes, readStringAt } from "./text.ts";
import * as values from "./values.ts";
import { checkBoundaries, writeUntil, type WriteStop } from "./write-until.ts";

/** One call into the library that may run callbacks. Calls nest when a callback feeds another terminal. */
interface Call {
  readonly terminal: Terminal;
  /** Held here so that the memory the library is reading cannot be collected. */
  readonly input: Uint8Array | null;
  readonly outer: Call | null;
  errors: unknown[] | null;
  /** A question that was just left for later. The next thing the library writes is its refusal. */
  late: LateAnswer | null;
  /** The latest answer that the library reads after its callback returned. */
  answer: Uint8Array | null;
  /** Gives the data for a paste. */
  paste: PackedPaste["read"] | null;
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
  progressReport: ((terminal: Terminal, report: ProgressReport) => void) | null;
  programStatus: ((terminal: Terminal, status: ProgramStatus) => void) | null;
  semanticPrompt: ((terminal: Terminal, event: SemanticPromptEvent) => void) | null;
  resizeWindow: ((terminal: Terminal, request: ResizeWindow) => void) | null;
  unknownSequence: ((terminal: Terminal, sequence: UnknownSequence) => void) | null;
  enquiry: ((terminal: Terminal) => string | Uint8Array | null) | null;
  xtversion: ((terminal: Terminal) => string | null) | null;
}
const NO_CALLBACKS: Readonly<Callbacks> = {
  bell: null, ptyWrite: null, titleChanged: null, size: null, pwdChanged: null, colorScheme: null, deviceAttributes: null, renderHold: null, reset: null,
  desktopNotification: null, clipboardWrite: null, clipboardRead: null, progressReport: null, programStatus: null, semanticPrompt: null, resizeWindow: null,
  unknownSequence: null, enquiry: null, xtversion: null,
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

/**
 * For a hook that serves the whole process: runs the user's part of it for the terminal that is at work, if one is. That one
 * cannot be changed in there, and what is read of it ends there, as in its own callbacks.
 */
export function forCurrent<T>(run: (terminal: Terminal | null) => T): T {
  const terminal = current?.terminal ?? null;
  try {
    return run(terminal);
  } finally {
    if (terminal !== null) countChange(terminal);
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

/** A native callback that gives one of the user's what `read` makes of the struct from the library. */
function tell<K extends "progressReport" | "programStatus" | "semanticPrompt" | "resizeWindow" | "unknownSequence">(
  name: K, read: (from: Pointer) => Parameters<NonNullable<Callbacks[K]>>[1] | null, type: typeof c.CALLBACKS.TerminalProgressReportFn): JSCallback {
  return new JSCallback((_terminal: Pointer, _userdata: Pointer, from: Pointer) => answer(undefined, (terminal, callbacks) => {
    const told = read(from), callback = callbacks[name] as ((terminal: Terminal, told: unknown) => void) | null;
    if (told !== null) callback?.(terminal, told);
  }), type);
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
  progressReport: () => tell("progressReport", effects.readProgressReport, c.CALLBACKS.TerminalProgressReportFn),
  programStatus: () => tell("programStatus", effects.readProgramStatus, c.CALLBACKS.TerminalProgramStatusFn),
  semanticPrompt: () => tell("semanticPrompt", effects.readSemanticPrompt, c.CALLBACKS.TerminalSemanticPromptFn),
  resizeWindow: () => tell("resizeWindow", effects.readResizeWindow, c.CALLBACKS.TerminalResizeWindowFn),
  unknownSequence: () => tell("unknownSequence", effects.readUnknownSequence, c.CALLBACKS.TerminalUnknownSequenceFn),
  // These two return a struct by value, which Bun cannot make. So `native/helper.c` has what the library calls, and calls these.
  enquiry: () => new JSCallback((_terminal: Pointer, out: Pointer) =>
    answer(undefined, (terminal, { enquiry }) => { current!.answer = effects.writeString(out, effects.enquiryAnswer(enquiry?.(terminal) ?? null)); }), { args: ["ptr", "ptr"], returns: "void" }),
  xtversion: () => new JSCallback((_terminal: Pointer, out: Pointer) =>
    answer(undefined, (terminal, { xtversion }) => { current!.answer = effects.writeString(out, effects.xtversionAnswer(xtversion?.(terminal) ?? null)); }), { args: ["ptr", "ptr"], returns: "void" }),
};
const OPTIONS = {
  bell: "BELL", ptyWrite: "WRITE_PTY", titleChanged: "TITLE_CHANGED", size: "SIZE", pwdChanged: "PWD_CHANGED",
  colorScheme: "COLOR_SCHEME", deviceAttributes: "DEVICE_ATTRIBUTES", renderHold: "RENDER_HOLD", reset: "RESET",
  desktopNotification: "DESKTOP_NOTIFICATION", clipboardWrite: "CLIPBOARD_WRITE", clipboardRead: "CLIPBOARD_READ",
  progressReport: "PROGRESS_REPORT", programStatus: "PROGRAM_STATUS", semanticPrompt: "SEMANTIC_PROMPT", resizeWindow: "RESIZE_WINDOW",
  unknownSequence: "UNKNOWN_SEQUENCE", enquiry: "ENQUIRY", xtversion: "XTVERSION",
} as const;
const natives: Partial<Record<keyof Callbacks, JSCallback>> = {};
/** The callbacks for an enquiry and for the version, by address, where the helper finds them: every terminal with one of the two has this as its userdata. */
const questions = new BigUint64Array(new ArrayBuffer(16));

/** The native callback for this one, made on its first use. */
function nativeCallback(name: keyof Callbacks, terminal: Pointer): Pointer {
  const { ptr } = natives[name] ??= makeNative[name]();
  if (name !== "enquiry" && name !== "xtversion") return ptr!;
  questions[name === "enquiry" ? 0 : 1] = BigInt(ptr!);
  values.set(terminal, "USERDATA", questions);
  return name === "enquiry" ? native().onEnquiry : native().onXtversion;
}

/** Reads the data for a paste. The helper calls it. */
let pasteReader: JSCallback | undefined;
const makePasteReader = (): JSCallback => new JSCallback((mime: Pointer, out: Pointer) => answer(false, () => {
  const kind = readStringAt(new DataView(toArrayBuffer(mime, 0, c.String.SIZE)), 0);
  current!.answer = effects.writeString(out, current!.paste!(kind));
  return true;
}), { args: ["ptr", "ptr"], returns: "bool" });

function checkTitle(title: string): void {
  if (/[\x00-\x1f\x7f-\x9f]/.test(title)) throw new GhosttyError("InvalidValue", "with titleReport, title must not have control characters in it");
}

function writeSize(out: Pointer, size: SizeReportSize | null): boolean {
  if (size === null) return false;
  const packed = packSize(size, "onSize must return a size or null");
  new Uint8Array(toArrayBuffer(out, 0, packed.length)).set(packed);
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
  #titleReport = false;
  #terminfoName = "";
  #unknownMaxBytes = 0;
  #apcMaxBytes: number | null = null;
  #xtChecksumReport = false;
  #xtChecksumExtension = 0;
  #kittyApcMaxBytes: number | null = null;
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

  /**
   * The same, but it stops after the first byte that reaches one of the `boundaries`, which are bits of `Boundary`. It
   * returns where that is, or `null` if all of `data` was written without one. Go on with `data.subarray(stop.consumed)`.
   *
   * With this you can send something of your own between two sequences, or find where each image or title begins and ends.
   * It takes bytes only, because they are what `consumed` counts. Do not change `data` in a callback. If a callback throws,
   * so does this, once it has stopped, and then you do not learn where. So catch what you want to go on after.
   */
  vtWriteUntil(data: Uint8Array, boundaries: number): WriteStop | null {
    if (!(data instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "vtWriteUntil takes a Uint8Array");
    checkBoundaries(boundaries);
    const length = checkInteger(data.length, 0, Number.MAX_SAFE_INTEGER, "length");
    const input = current === null ? shared : new Uint8Array(new ArrayBuffer(Math.min(length, shared.length) + 1));
    const handle = this.#changeable();
    const call = this.#enter(input);
    let stop;
    try {
      stop = writeUntil(handle, data, length, boundaries, input);
    } finally {
      this.#leave(call);
    }
    rethrow(call);
    return stop;
  }

  /**
   * The character or escape sequence that the output so far ends in the middle of, for another terminal to go on with.
   * Empty while `isVtGround` is true. It throws a `GhosttyError` with the code `"MidSequence"` if it was not kept: see
   * `continuationMaxBytes`.
   */
  continuation(): Uint8Array<ArrayBuffer> {
    const handle = exclusiveHandle(this);
    if (values.getFlag(handle, "VT_GROUND")) return new Uint8Array(0);
    return readBytes((into) => {
      const result = native().symbols.ghostty_terminal_continuation_buf(handle, into, into.length, slot);
      if (result === c.Result.INVALID_VALUE) throw new GhosttyError("MidSequence", "continuation: this part of the output was not kept. Set continuationMaxBytes, large enough, before the output");
      if (result !== c.Result.OUT_OF_SPACE) check(result, "continuation");
      return Number(slot[0]);
    });
  }

  /** Changes the size. Text on the main screen is wrapped again. The pixel sizes are what a program sees when it asks, and images need them. */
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

  /** Sets what happens when a program says how far it is (OSC 9;4). A program can end without taking its bar away, so do that when it ends. */
  onProgressReport(callback: ((terminal: Terminal, report: ProgressReport) => void) | null): void { this.#on("progressReport", callback); }

  /** Sets what happens when a program says what it is doing, or that it waits for the person (OSC 7501). */
  onProgramStatus(callback: ((terminal: Terminal, status: ProgramStatus) => void) | null): void { this.#on("programStatus", callback); }

  /** Sets what happens at each step of a command, in a shell that marks them (OSC 133): where the prompt, the input, and the output begin, and how it ended. */
  onSemanticPrompt(callback: ((terminal: Terminal, event: SemanticPromptEvent) => void) | null): void { this.#on("semanticPrompt", callback); }

  /**
   * Sets what happens when a program asks for a window of another size. The terminal keeps its own until you call `resize`,
   * and not in here. Any program can ask, so it is best left to the person whether to allow it.
   */
  onResizeWindow(callback: ((terminal: Terminal, request: ResizeWindow) => void) | null): void { this.#on("resizeWindow", callback); }

  /** Sets what happens with an APC or OSC sequence that the library does not know. **Set `unknownMaxBytes` too. While it is 0, there are no calls.** */
  onUnknownSequence(callback: ((terminal: Terminal, sequence: UnknownSequence) => void) | null): void { this.#on("unknownSequence", callback); }

  /** Sets the answer to an enquiry, the control character ENQ. At most 255 bytes, and `null` for none, as happens without this. */
  onEnquiry(callback: ((terminal: Terminal) => string | Uint8Array | null) | null): void { this.#on("enquiry", callback); }

  /**
   * Sets the answer to a program that asks for the name and version of this terminal (XTVERSION), such as `"myterm 1.0"`. At
   * most 281 bytes. `null` or an empty one is `"libghostty"`, as happens without this. Some programs choose what they do by it.
   */
  onXtversion(callback: ((terminal: Terminal) => string | null) | null): void { this.#on("xtversion", callback); }

  /**
   * Types text into the program as a paste, in the form it asked for. The bytes go out through `onPtyWrite`, so set that first.
   *
   * **Text that could run a command by itself throws a `GhosttyError` with the code `"Rejected"`**, and nothing is sent. That is
   * a line end, unless the program turned on `Mode.BRACKETED_PASTE`, and always the end marker of such a paste. Ask the
   * person, and then use `allowUnsafe`. Control characters are sent as spaces either way.
   *
   * To paste from a clipboard that can also hold images and more, give `{ mimes, read }`. Then a program that turned on
   * `Mode.PASTE_EVENTS` hears which kinds there are, if `onClipboardRead` is set. It asks there for what it wants, with
   * `granted`. Any other program gets the text.
   *
   * Returns whether there was anything to paste.
   */
  paste(data: string | Uint8Array | PasteContents, options: PasteOptions = {}): boolean {
    const packed = packPaste(data, options, (pasteReader ??= makePasteReader()).ptr!);
    const handle = this.#changeable();
    if (this.#callbacks.ptyWrite === null) throw new GhosttyError("InvalidValue", "paste sends its bytes through onPtyWrite, which is not set");
    const pasted = new Uint32Array(new ArrayBuffer(4)), call = this.#enter(packed.memory);
    call.paste = packed.read;
    let result;
    try {
      result = native().symbols.ghostty_terminal_paste(handle, packed.memory, pasted);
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
   * They leave out the callbacks, how far it is scrolled, what is selected, `continuationMaxBytes`, `clipboardWriteMaxBytes`,
   * `resizePullScrollback`, `titleReport`, `terminfoName`, `unknownMaxBytes`, `apcMaxBytes`, `xtChecksumReport`,
   * `xtChecksumExtension`, and the settings for images. Set those again, and the limit for images on the `Decoder`.
   * `defaultCursorStyle` and `defaultCursorBlink` do come along, but both say `null`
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
  /** How the program's next character will look: its colors, and whether it is bold and so on. For the cursor's own shape, use `cursor` of a snapshot. */
  get cursorSgrStyle(): Style {
    const handle = this.#open();
    return styleNow(native().layout, (style) => values.read(handle, "CURSOR_SGR_STYLE", style));
  }
  /** Full-screen programs use the `alternate` one, which has no history. */
  get activeScreen(): "primary" | "alternate" {
    return values.getU32(this.#open(), "ACTIVE_SCREEN") === c.TerminalScreen.ALTERNATE ? "alternate" : "primary";
  }
  /** The program wants to hear about the mouse. */
  get isMouseTracking(): boolean { return values.getFlag(this.#open(), "MOUSE_TRACKING"); }
  /**
   * Whether the program wants the mouse even while Shift is held (XTSHIFTESCAPE). If not, or if it is `null` because the
   * program did not say, let Shift select text although `isMouseTracking` is true.
   */
  get mouseShiftCapture(): boolean | null {
    const handle = this.#open();
    return values.hasValue(handle, "MOUSE_SHIFT_CAPTURE") ? values.getFlag(handle, "MOUSE_SHIFT_CAPTURE") : null;
  }
  /** The pointer the program wants to see (OSC 22). `"text"` at first. */
  get mouseShape(): Shape { return SHAPES.name(values.getU32(this.#open(), "MOUSE_SHAPE"), "default"); }
  /** Bits of `key.KittyKeyFlags`. A `key.Encoder` takes them over by itself. */
  get kittyKeyboardFlags(): number { return values.getU8(this.#open(), "KITTY_KEYBOARD_FLAGS"); }

  /**
   * Empty if the program set none. Setting it here does not call `onTitleChanged`.
   *
   * While `titleReport` is on, setting one with control characters in it throws. A program gets it as it is, so they could
   * end the answer early and have the rest typed.
   */
  get title(): string { return values.getString(this.#open(), "TITLE"); }
  set title(title: string) {
    const packed = values.packString(title, "title");
    if (this.#titleReport) checkTitle(title);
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
  /**
   * Whether a program that asks for `title` gets it, as if the person had typed it. `false` at first, because a program
   * can set a title that is a command and so have it typed. Turning it on throws if `title` has control characters in it now.
   */
  get titleReport(): boolean { return this.#kept(this.#titleReport); }
  set titleReport(on: boolean) {
    if (on === true) checkTitle(this.title);
    this.#titleReport = this.#setFlag("TITLE_REPORT", on, "titleReport");
  }
  /** The value of `TERM` that you start programs with, for one that asks (XTGETTCAP). Empty at first, and then it gets no answer. At most 128 bytes. */
  get terminfoName(): string { return this.#kept(this.#terminfoName); }
  set terminfoName(name: string) {
    const packed = values.packString(name, "terminfoName");
    values.set(this.#changeable(), "TERMINFO_NAME", packed);
    this.#terminfoName = name;
  }
  /** How much of a sequence that the library does not know `onUnknownSequence` gets, in bytes. 0 at first, which means that it is not called. */
  get unknownMaxBytes(): number { return this.#kept(this.#unknownMaxBytes); }
  set unknownMaxBytes(limit: number) {
    const packed = values.packLimit(checkInteger(limit, 0, Number.MAX_SAFE_INTEGER, "unknownMaxBytes"), "unknownMaxBytes");
    values.set(this.#changeable(), "UNKNOWN_MAX_BYTES", packed);
    this.#unknownMaxBytes = limit;
  }
  /** How much of one APC sequence the terminal takes in, in bytes, so that a program cannot fill the memory. `null`, the start value, is the library's own limit for each kind. Setting this sets `kittyApcMaxBytes` too. */
  get apcMaxBytes(): number | null { return this.#kept(this.#apcMaxBytes); }
  set apcMaxBytes(limit: number | null) {
    const packed = limit === null ? null : values.packLimit(limit, "apcMaxBytes");
    values.set(this.#changeable(), "APC_MAX_BYTES", packed);
    this.#apcMaxBytes = limit;
    this.#kittyApcMaxBytes = limit; // The library sets every kind with this.
  }
  /** Whether a program gets a checksum of a part of the screen when it asks (DECRQCRA), as test programs do. `false` at first, because it can read everything on the screen that way, one cell at a time. */
  get xtChecksumReport(): boolean { return this.#kept(this.#xtChecksumReport); }
  set xtChecksumReport(on: boolean) { this.#xtChecksumReport = this.#setFlag("XT_CHECKSUM_REPORT", on, "xtChecksumReport"); }
  /** How that checksum is made, as bits of `XtChecksumExtension`, now and after a reset. 0 at first, which is how a real terminal did it. A program can change it. */
  get xtChecksumExtension(): number { return this.#kept(this.#xtChecksumExtension); }
  set xtChecksumExtension(bits: number) {
    const packed = values.packInt(checkInteger(bits, 0, 31, "xtChecksumExtension"));
    values.set(this.#changeable(), "XT_CHECKSUM_EXTENSION", packed);
    this.#xtChecksumExtension = bits;
  }

  /** How much memory this terminal takes. The library looks at every page of the history for it, so do not ask after every write. */
  get memoryUsage(): MemoryUsage { return memory.memoryUsage(this.#open()); }
  /** Changes whenever there may be something to compress again. Compare it only with an earlier one. */
  get compressionActivity(): bigint { return memory.compressionActivity(this.#open()); }
  /**
   * Makes the history take less memory. What is in it stays the same, and it comes back by itself when something reads it.
   *
   * Wait until the terminal has been quiet for a while. Then call this with `"incremental"`, a step at a time, for as long
   * as it returns `"pending"`. After `"complete"`, start again once `compressionActivity` has changed. `"full"` does it all in one call, which
   * can take long. This counts as a change, so it makes references, selections, and the matches of a `Search` stale.
   */
  compress(mode: CompressionMode): CompressionResult {
    const number = memory.compressionMode(mode);
    return memory.compress(this.#changeable(), number);
  }
  /** The images that programs sent (the Kitty graphics protocol), for their pixels and animations. `snapshot.imagePlacements` says where to draw them. */
  get kittyGraphics(): Graphics {
    this.#open();
    return new Graphics(this);
  }
  /**
   * How much memory the images of each of the two screens may take, in bytes. 10,000,000 at first. Older images make room for
   * new ones, and one that is larger than this is refused. 0 removes all of them and turns images off.
   */
  get kittyImageStorageLimit(): number { return values.getSize(this.#open(), "KITTY_IMAGE_STORAGE_LIMIT") ?? 0; }
  set kittyImageStorageLimit(limit: number) {
    const packed = values.packLimit(checkInteger(limit, 0, Number.MAX_SAFE_INTEGER, "kittyImageStorageLimit"), "kittyImageStorageLimit");
    values.set(this.#changeable(), "KITTY_IMAGE_STORAGE_LIMIT", packed);
  }
  /**
   * The longest sequence of the Kitty graphics protocol to accept, in bytes. `null`, the start value, is the library's own limit, 65 MiB.
   * Programs send large images in many short sequences, so this is not a limit on images. Set it after `apcMaxBytes`, which changes it too.
   */
  get kittyApcMaxBytes(): number | null { return this.#kept(this.#kittyApcMaxBytes); }
  set kittyApcMaxBytes(limit: number | null) {
    const packed = limit === null ? null : values.packLimit(checkInteger(limit, 0, Number.MAX_SAFE_INTEGER, "kittyApcMaxBytes"), "kittyApcMaxBytes");
    values.set(this.#changeable(), "APC_MAX_BYTES_KITTY", packed);
    this.#kittyApcMaxBytes = limit;
  }
  /**
   * Whether a program may name a file for the terminal to read an image from. `false` at first.
   *
   * **The terminal then opens any path that a program names, with your rights.** Any program can, also one on another computer,
   * and it learns whether the file could be read. If the path is a named pipe that nothing writes to, `vtWrite` never returns.
   * So allow it only for programs that you trust.
   */
  get isKittyImageFromFileAllowed(): boolean { return values.getFlag(this.#open(), "KITTY_IMAGE_MEDIUM_FILE"); }
  set isKittyImageFromFileAllowed(allowed: boolean) { this.#setFlag("KITTY_IMAGE_MEDIUM_FILE", allowed, "isKittyImageFromFileAllowed"); }
  /**
   * The folder that a program may leave an image in for the terminal to read, **and then delete.** `null`, the start value,
   * allows none. It must be a full path.
   *
   * **The library also takes files from `/tmp` and `/dev/shm` once this is set, whatever it is set to.** Only those with
   * `tty-graphics-protocol` in their path, which is how programs mark them.
   *
   * **It also opens any other path that a program names, with your rights, before it looks at where that is.** It then refuses the
   * file, but the program can tell from the answer whether it could be opened, and a named pipe that nothing writes to keeps
   * `vtWrite` from ever returning. So set this only for programs that you trust.
   */
  get kittyImageTempFileDir(): string | null { return values.getString(this.#open(), "KITTY_IMAGE_MEDIUM_TEMP_FILE") || null; }
  set kittyImageTempFileDir(folder: string | null) {
    const packed = folder === null ? null : values.packString(folder, "kittyImageTempFileDir");
    if (folder !== null && (!isAbsolute(folder) || folder.includes("\0"))) throw new GhosttyError("InvalidValue", "kittyImageTempFileDir must be a full path, or null");
    values.set(this.#changeable(), "KITTY_IMAGE_MEDIUM_TEMP_FILE", packed);
  }
  /** Whether a program may name shared memory for the terminal to read an image from, **and then remove.** `false` at first. Only for programs that you trust. */
  get isKittyImageFromSharedMemAllowed(): boolean { return values.getFlag(this.#open(), "KITTY_IMAGE_MEDIUM_SHARED_MEM"); }
  set isKittyImageFromSharedMemAllowed(allowed: boolean) { this.#setFlag("KITTY_IMAGE_MEDIUM_SHARED_MEM", allowed, "isKittyImageFromSharedMemAllowed"); }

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
    values.set(handle, OPTIONS[name], callback === null ? null : nativeCallback(name, handle));
    this.#callbacks[name] = callback;
  }

  /** A setting that the library does not give back. */
  #kept<T>(value: T): T {
    this.#open();
    return value;
  }

  #setFlag(name: values.OptionName, on: boolean, property: string): boolean {
    const packed = values.packInt(Number(checkFlag(on, property)));
    values.set(this.#changeable(), name, packed);
    return on;
  }

  #setColor(name: "COLOR_FOREGROUND" | "COLOR_BACKGROUND" | "COLOR_CURSOR", color: Rgb | null, property: string): void {
    const packed = color === null ? null : values.packColors([color], property);
    values.set(this.#changeable(), name, packed);
  }

  #enter(input: Uint8Array | null): Call {
    this.#inCall = true;
    return (current = { terminal: this, input, outer: current, errors: null, late: null, answer: null, paste: null });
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
