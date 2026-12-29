import { JSCallback, type Pointer } from "bun:ffi";
import { check, checkInteger, GhosttyError } from "./error.ts";
import { CALLBACKS, TerminalOption } from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";

/** One call into the library that may run callbacks. Calls nest when a callback feeds another terminal. */
interface Call {
  readonly terminal: Terminal;
  /** Held here so that the memory the library is reading cannot be collected. */
  readonly input: Uint8Array | null;
  readonly outer: Call | null;
  errors: unknown[] | null;
}

let current: Call | null = null;
const encoder = new TextEncoder();
const shared = new Uint8Array(new ArrayBuffer(64 * 1024));

// The library only calls back during a call we made, so one callback serves every terminal and `current`
// says which one rang. Nothing outside JavaScript ever refers to a Terminal, so a forgotten one is collected.
let bell: JSCallback | undefined;
function bellPointer(): Pointer {
  bell ??= new JSCallback(() => {
    const call = current!;
    try {
      ring(call.terminal);
    } catch (error) {
      (call.errors ??= []).push(error);
    }
  }, CALLBACKS.TerminalBellFn);
  return bell.ptr!;
}

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_terminal_free(handle));

let ring: (terminal: Terminal) => void;
/** The native handle, for the rest of this package. Throws for anything but an open Terminal. */
export let terminalHandle: (terminal: Terminal) => Pointer;
/** Makes `reader` the last to read this terminal's changes. Returns whether it already was. */
export let claimReader: (terminal: Terminal, reader: object) => boolean;

/** A terminal: it takes the bytes a program prints and keeps the screen they produce. */
export class Terminal {
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  #inCall = false;
  #reader: object | null = null;
  #onBell: ((terminal: Terminal) => void) | null = null;

  static {
    ring = (terminal) => terminal.#onBell?.(terminal);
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
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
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
   * Sets what happens when a program rings the bell, replacing any earlier callback. `null` removes it.
   *
   * The callback runs in the middle of `vtWrite`. It may read this terminal, but not change or close it.
   */
  onBell(callback: ((terminal: Terminal) => void) | null): void {
    const handle = this.#changeable();
    if (callback !== null && typeof callback !== "function") throw new GhosttyError("InvalidValue", "onBell takes a function or null");
    check(native().symbols.ghostty_terminal_set(handle, TerminalOption.BELL, callback === null ? null : bellPointer()), "onBell");
    this.#onBell = callback;
  }

  /** Frees the terminal. Closing twice does nothing. */
  close(): void {
    if (this.#handle === null) return;
    const handle = this.#changeable();
    this.#handle = null;
    this.#onBell = null;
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
    return handle;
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
