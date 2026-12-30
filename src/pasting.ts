// What `terminal.paste()` takes, and how the library reads it.
import { ptr, type Pointer } from "bun:ffi";
import type { ClipboardLocation } from "./clipboard.ts";
import { checkFlag, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { encode } from "./text.ts";

/** A clipboard with one or more kinds of data. */
export interface PasteContents {
  /** Every kind there is, such as `"text/plain"` or `"image/png"`, the best first. */
  readonly mimes: readonly string[];
  /** Gives the data of one of them. Called at most once, for text, while `paste` runs. A program that gets a paste event asks through `onClipboardRead` instead. */
  read(mime: string): string | Uint8Array;
}

export interface PasteOptions {
  /** Pastes even what could run a command. `false` if left out. */
  readonly allowUnsafe?: boolean;
  /** Which clipboard it is from, for a program that gets a paste event. `"standard"` if left out. */
  readonly location?: ClipboardLocation;
  /**
   * `"clipboard"` lets a program that turned on `Mode.PASTE_EVENTS` get an event in place of the text, if `onClipboardRead`
   * is set. `"text"` always sends the text, for something typed or dropped. If left out, a string and bytes are `"text"`, and
   * `PasteContents` are `"clipboard"`.
   */
  readonly source?: PasteSource;
}
export type PasteSource = NameOf<typeof c.PasteSource>;

const SOURCES = names<PasteSource>(c.PasteSource), LOCATIONS = names<ClipboardLocation>(c.ClipboardLocation);

/** A paste, ready for the library. */
export interface PackedPaste {
  /** A GhosttyPaste and all it points to, in one piece of memory that never moves. */
  readonly memory: Uint8Array;
  readonly read: (mime: string) => Uint8Array;
}

/** `reader` is the callback that `helper_read_mime` calls. */
export function packPaste(data: string | Uint8Array | PasteContents, options: PasteOptions, reader: Pointer): PackedPaste {
  if (typeof options !== "object" || options === null) throw new GhosttyError("InvalidValue", "the options of a paste are an object");
  const { allowUnsafe = false, location = "standard", source } = options;
  checkFlag(allowUnsafe, "allowUnsafe");
  const { mimes, read, from } = contentsOf(data);
  const number = SOURCES.number(source ?? from, "source"), place = LOCATIONS.number(location, "location");

  // The struct, a GhosttyString for each kind, the address of the callback, and then the characters.
  const at = c.Paste, texts = mimes.map(encode), userdata = at.SIZE + texts.length * c.String.SIZE;
  const memory = new Uint8Array(new ArrayBuffer(texts.reduce((sum, { length }) => sum + length, userdata + 8))), view = new DataView(memory.buffer);
  const put = (field: number, value: number): void => view.setBigUint64(field, BigInt(value), true);
  put(at.size, at.SIZE);
  view.setInt32(at.location, place, true);
  view.setInt32(at.source, number, true);
  put(at.mimes, ptr(memory, at.SIZE));
  put(at.mimes_len, texts.length);
  put(at.reader + c.MimeReader.read, native().readMime);
  put(at.reader + c.MimeReader.userdata, ptr(memory, userdata));
  view.setUint8(at.allow_unsafe, Number(allowUnsafe));
  put(userdata, reader);
  let next = userdata + 8;
  texts.forEach((text, i) => {
    const string = at.SIZE + i * c.String.SIZE;
    memory.set(text, next);
    put(string + c.String.ptr, ptr(memory) + next);
    put(string + c.String.len, text.length);
    next += text.length;
  });
  return { memory, read };
}

function contentsOf(data: string | Uint8Array | PasteContents): { mimes: string[]; read: PackedPaste["read"]; from: PasteSource } {
  if (typeof data === "string" || data instanceof Uint8Array) {
    const bytes = bytesOf(data);
    return { mimes: ["text/plain"], read: () => bytes, from: "text" };
  }
  const wrong = (): never => { throw new GhosttyError("InvalidValue", "paste takes a string, a Uint8Array, or { mimes, read }, where mimes is an array of strings and read is a function"); };
  if (typeof data !== "object" || data === null) wrong();
  const { mimes: given } = data, mimes: string[] = [];
  if (!Array.isArray(given) || typeof data.read !== "function") wrong();
  // One by one, and up to the first gap: an array that is only gaps can be too long to copy.
  for (let i = 0, { length } = given; i < length; i++) mimes.push(typeof given[i] === "string" ? given[i]! : wrong());
  return {
    mimes,
    read: (mime) => {
      const found: unknown = data.read(mime);
      if (typeof found !== "string" && !(found instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "read must return a string or a Uint8Array");
      return bytesOf(found);
    },
    from: "clipboard",
  };
}

/** A copy, by the array's real length, whatever its `length` says. */
const bytesOf = (data: string | Uint8Array): Uint8Array => (typeof data === "string" ? encode(data) : new Uint8Array(data));
