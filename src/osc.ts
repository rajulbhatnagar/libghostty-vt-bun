// OSC sequences, such as ESC]2;title BEL, without a terminal.
import type { Pointer } from "bun:ffi";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";
import { camel, names, type NameOf } from "./names.ts";
import { decode, encode, readBytesAt } from "./text.ts";

/** How a sequence ended: `"st"` is `ESC \`. End an answer to it in the same way, because some programs know only that one. */
export type Terminator = NameOf<typeof c.OscTerminator>;

type Kind = Exclude<NameOf<typeof c.OscCommandType>, "conemuGuimacro"> | "conemuGuiMacro";

/** What a sequence asks for. The library tells only the kind of most, and gives what is in them to a terminal alone. */
export type Command =
  /** `"invalid"` is one that is damaged, was cancelled, or has a number that the library does not know. */
  | { readonly kind: Exclude<Kind, "changeWindowTitle" | "unknown"> }
  | { readonly kind: "changeWindowTitle"; readonly title: string }
  /** One whose number the library does not know. Only with `unknownMaxBytes`. */
  | {
    readonly kind: "unknown";
    /** All of it, with its number. */
    readonly content: Uint8Array<ArrayBuffer>;
    /** It was longer than `unknownMaxBytes`, so `content` is only its start. */
    readonly truncated: boolean;
    readonly terminator: Terminator;
  };

const KINDS = names<Kind>(c.OscCommandType, (name) => (name === "CONEMU_GUIMACRO" ? "conemuGuiMacro" : camel(name)));
const TERMINATORS = names<Terminator>(c.OscTerminator);

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const written = new Uint8Array(new ArrayBuffer(c.String.SIZE)), data = new DataView(written.buffer);
const size = new BigUint64Array(new ArrayBuffer(8));

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_osc_free(handle));

/**
 * Reads OSC sequences: the bytes between `ESC ]` and what ends it, in as many pieces as they arrive in.
 *
 *     using parser = new osc.Parser();
 *     parser.nextBytes("2;hello");
 *     parser.end(0x07); // { kind: "changeWindowTitle", title: "hello" }
 */
export class Parser {
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  #unknownMaxBytes = 0;

  constructor() {
    check(native().symbols.ghostty_osc_new(null, slot), "new Parser");
    this.#handle = takeHandle();
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /**
   * How much to keep of a sequence whose number the library does not know, to read it yourself. With 0, as at the start,
   * those are `"invalid"`. Set it before a sequence starts.
   */
  get unknownMaxBytes(): number {
    this.#open();
    return this.#unknownMaxBytes;
  }
  set unknownMaxBytes(bytes: number) {
    size[0] = BigInt(checkInteger(bytes, 0, Number.MAX_SAFE_INTEGER, "unknownMaxBytes"));
    check(native().symbols.ghostty_osc_set(this.#open(), c.OscOption.UNKNOWN_MAX_BYTES, size), "unknownMaxBytes");
    this.#unknownMaxBytes = bytes;
  }

  /** Takes the next byte. */
  nextByte(byte: number): void {
    checkInteger(byte, 0, 0xff, "byte");
    native().symbols.ghostty_osc_next(this.#open(), byte);
  }

  /** Takes the next piece of a sequence, of any length. */
  nextBytes(bytes: string | Uint8Array): void {
    if (typeof bytes !== "string" && !(bytes instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "nextBytes takes a string or a Uint8Array");
    const all = typeof bytes === "string" ? encode(bytes) : new Uint8Array(bytes); // A copy, so that nothing of the caller's runs below.
    const { symbols } = native(), handle = this.#open();
    for (const byte of all) symbols.ghostty_osc_next(handle, byte);
  }

  /**
   * Ends the sequence, and says what it was. `terminator` is the byte that ended it: 0x07 (BEL), or 0x5c for `ESC \`. A
   * program can also cancel a sequence, with 0x18 or 0x1a, and then it is `"invalid"`. The next sequence can follow at once.
   */
  end(terminator: number): Command {
    checkInteger(terminator, 0, 0xff, "terminator");
    const handle = this.#open(), { symbols } = native();
    const command = Number(symbols.ghostty_osc_end(handle, terminator)) as Pointer; // 0 for one that is not valid.
    try {
      return command === 0 ? { kind: "invalid" } : readCommand(command);
    } finally {
      symbols.ghostty_osc_reset(handle); // Frees what it kept, and nothing refers to that any more.
    }
  }

  /** Forgets the sequence so far. There is no need for it after `end()`. */
  reset(): void {
    native().symbols.ghostty_osc_reset(this.#open());
  }

  /** Frees the parser. Closing twice does nothing. */
  close(): void {
    if (this.#handle === null) return;
    const handle = this.#handle;
    this.#handle = null;
    forgotten.unregister(this.#life);
    native().symbols.ghostty_osc_free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this Parser is closed");
    return this.#handle;
  }
}

/** Copies the command out. Its memory is the parser's, and good only until the next call. */
function readCommand(command: Pointer): Command {
  const { symbols } = native();
  const get = (key: Exclude<keyof typeof c.OscCommandData, "INVALID">): DataView => {
    check(symbols.ghostty_osc_command_data(command, c.OscCommandData[key], written), "end");
    return data;
  };
  const kind = KINDS.name(symbols.ghostty_osc_command_type(command), "invalid");
  if (kind === "changeWindowTitle") return { kind, title: decode(readBytesAt(get("CHANGE_WINDOW_TITLE_STR"), 0)) };
  if (kind !== "unknown") return { kind };
  const truncated = get("UNKNOWN_TRUNCATED").getUint8(0) !== 0;
  const terminator = TERMINATORS.name(get("UNKNOWN_TERMINATOR").getInt32(0, true), "st");
  return { kind, content: readBytesAt(get("UNKNOWN_CONTENT"), 0), truncated, terminator };
}
