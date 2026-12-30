// What a program asks of the clipboard, and what it is told.
import { CFunction, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { Terminal } from "./terminal.ts";
import { decode, encode, readBytesAt, readStringAt } from "./text.ts";

/** Which clipboard. `"primary"` and `"selection"` are for what was last selected, on systems that have that. */
export type ClipboardLocation = "standard" | "selection" | "primary";
const LOCATIONS: Readonly<Record<number, ClipboardLocation>> = {
  [c.ClipboardLocation.STANDARD]: "standard", [c.ClipboardLocation.SELECTION]: "selection", [c.ClipboardLocation.PRIMARY]: "primary",
};

/** The clipboard's content in one form. */
export interface ClipboardContent {
  /** What kind of data it is, such as `"text/plain"`. */
  readonly mime: string;
  readonly data: Uint8Array;
}

/** What a program wants to put on the clipboard. */
export interface ClipboardWrite {
  readonly location: ClipboardLocation;
  /** The same content in one or more forms, which belong together. Empty to clear the clipboard. Yours to keep. */
  readonly contents: readonly ClipboardContent[];
  /** What the program calls itself, or empty. It can claim any name, also one with line ends and escape sequences in it. Take those out before you show it. */
  readonly name: string;
}

/** What a program wants to know of the clipboard. */
export interface ClipboardRead {
  readonly location: ClipboardLocation;
  /** The kinds of data it can use, the best first. Most ask for `"text/plain"` only. Empty if it wants just the `list`. */
  readonly mimes: readonly string[];
  /** It also wants to know which kinds there are. */
  readonly list: boolean;
  /** What the program calls itself, or empty. It can claim any name, also one with line ends and escape sequences in it. Take those out before you show it. */
  readonly name: string;
  /** This follows a paste event, so the person has just pasted into this program. Answer without asking them again. */
  readonly granted: boolean;
}

/** One form of the clipboard's content, for a program. */
export interface ClipboardReplyContent {
  /** One of the `mimes` that the program asked for. Others are not sent. */
  readonly mime: string;
  readonly data: string | Uint8Array;
}

/** What the program may know. */
export interface ClipboardReadReply {
  readonly contents: readonly ClipboardReplyContent[];
  /** Every kind of data that there is. Sent only if the program asked for the `list`. */
  readonly available?: readonly string[];
}

const viewAt = (address: Pointer, size: number): DataView => new DataView(toArrayBuffer(address, 0, size));

function readArray<T>(view: DataView, at: number, lengthAt: number, size: number, read: (view: DataView, at: number) => T): T[] {
  const length = Number(view.getBigUint64(lengthAt, true));
  if (length === 0) return [];
  const entries = viewAt(Number(view.getBigUint64(at, true)) as Pointer, length * size);
  return Array.from({ length }, (_, i) => read(entries, i * size));
}

export function readClipboardWrite(request: Pointer): ClipboardWrite {
  const at = c.ClipboardWrite, view = viewAt(request, at.SIZE), { mime, data, SIZE } = c.ClipboardContent;
  return {
    location: LOCATIONS[view.getInt32(at.location, true)] ?? "standard",
    contents: readArray(view, at.contents, at.contents_len, SIZE, (content, i) => ({ mime: readStringAt(content, i + mime), data: readBytesAt(content, i + data) })),
    name: readStringAt(view, at.name),
  };
}

export function readClipboardRead(request: Pointer): ClipboardRead {
  const at = c.ClipboardRead, view = viewAt(request, at.SIZE);
  return {
    location: LOCATIONS[view.getInt32(at.location, true)] ?? "standard",
    mimes: readArray(view, at.mimes, at.mimes_len, c.String.SIZE, readStringAt),
    list: view.getUint8(at.list) !== 0,
    name: readStringAt(view, at.name),
    granted: view.getUint8(at.granted) !== 0,
  };
}

const REPLY = "onClipboardRead must return null or { contents: [{ mime, data }] }, where data is a string or a Uint8Array, or a promise for one of them";

/** A GhosttyClipboardReadReply and all it points to, in one piece of memory that never moves. */
function packReply(reply: ClipboardReadReply): Uint8Array {
  // Never say what was wrong with a value: it can be what is on the clipboard.
  const wrong = (): never => { throw new GhosttyError("InvalidValue", REPLY); };
  const bytes = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? encode(value) : value instanceof Uint8Array ? new Uint8Array(value) : wrong());
  const text = (value: string): Uint8Array => (typeof value === "string" ? encode(value) : wrong());
  if (typeof reply !== "object") wrong();
  const { contents: given, available: kinds = [] } = reply;
  if (!Array.isArray(given) || !Array.isArray(kinds)) wrong();
  // Copies, so that the lengths below are right: a getter can change the arrays, and `flatMap` skips what is missing in one.
  // They end at the first gap, because an array that is only gaps can be too long to copy.
  const copy = <T>(list: readonly T[]): T[] => {
    const items: T[] = [];
    for (let i = 0, { length } = list; i < length; i++) items.push(list[i] ?? wrong());
    return items;
  };
  const contents = copy(given), available = copy(kinds);
  const strings = [
    ...contents.flatMap((content: ClipboardReplyContent | null) => (typeof content === "object" && content !== null ? [text(content.mime), bytes(content.data)] : wrong())),
    ...available.map(text),
  ];
  const at = c.ClipboardReadReply, first = at.SIZE + strings.length * c.String.SIZE;
  const packed = new Uint8Array(new ArrayBuffer(strings.reduce((sum, { length }) => sum + length, first + 1))), view = new DataView(packed.buffer);
  const put = (field: number, value: number): void => view.setBigUint64(field, BigInt(value), true);
  put(at.size, at.SIZE);
  view.setInt32(at.result, c.ClipboardReadResult.SUCCESS, true);
  put(at.contents, ptr(packed, at.SIZE)); // Two strings each: the kind, then the data.
  put(at.contents_len, contents.length);
  put(at.available, ptr(packed, at.SIZE + contents.length * c.ClipboardContent.SIZE));
  put(at.available_len, available.length);
  let next = first;
  strings.forEach((string, i) => {
    packed.set(string, next);
    put(at.SIZE + i * c.String.SIZE + c.String.ptr, ptr(packed, next));
    put(at.SIZE + i * c.String.SIZE + c.String.len, string.length);
    next += string.length;
  });
  return packed;
}

/** The library's functions that take a reply, by address. There is one for each kind of request. */
const replyFunctions = new Map<number, (request: Pointer, reply: Uint8Array) => void>();

function send(request: Pointer, address: number, reply: Uint8Array): void {
  let run = replyFunctions.get(address);
  if (run === undefined) {
    run = CFunction({ ptr: address as Pointer, ...c.CALLBACKS.ClipboardReadReplyFn }) as unknown as (request: Pointer, reply: Uint8Array) => void;
    replyFunctions.set(address, run);
  }
  run(request, reply);
}

// Only while the library's callback runs: what the request points to is gone after that, and a late reply would end the
// process. Without a reply the library refuses by itself, so a refusal needs none.

export function replyToRead(request: Pointer, reply: ClipboardReadReply | null | undefined): void {
  if (reply === null || reply === undefined) return;
  const packed = packReply(reply), { reply: at, SIZE } = c.ClipboardRead;
  send(request, Number(viewAt(request, SIZE).getBigUint64(at, true)), packed);
}

export function replyToWrite(request: Pointer, done: boolean): void {
  if (done !== true) return;
  const { size, result, SIZE } = c.ClipboardWriteReply, packed = new Uint8Array(new ArrayBuffer(SIZE)), view = new DataView(packed.buffer);
  view.setBigUint64(size, BigInt(SIZE), true);
  view.setInt32(result, c.ClipboardWriteResult.SUCCESS, true);
  send(request, Number(viewAt(request, c.ClipboardWrite.SIZE).getBigUint64(c.ClipboardWrite.reply, true)), packed);
}

/** How the library refuses. It repeats the program's own name for the request, and ends as the request did. */
const REFUSAL = /^\x1b\](?:52;(?<which>[cps]);|5522;type=(?<kind>read|write):status=EPERM(?<id>(?::id=[^:;\x07\x1b]+)?))(?<end>\x07|\x1b\\)$/;
const REFUSAL_MAX = 1024; // The program's name for a request has up to 512 characters.

/**
 * A request that is answered later. The library refuses it as soon as the callback returns, so that refusal is held back
 * here until the answer is known. It is also what tells the form that the answer must have.
 */
export class LateAnswer {
  /** `null` for a write. */
  readonly #read: ClipboardRead | null;
  #refusal: string | null = null;
  /** What the program asked, for the library to read again. */
  #question = "";

  constructor(read: ClipboardRead | null) { this.#read = read; }

  /** Whether `data`, which is on its way to the program, is the refusal of this request. If so, it must not be sent now. */
  hold(data: Uint8Array): boolean {
    const refusal = data.length <= REFUSAL_MAX ? decode(data) : "", read = this.#read;
    const { which, kind = "read", id = "", end } = REFUSAL.exec(refusal)?.groups ?? {};
    if (end === undefined || kind !== (read === null ? "write" : "read")) return false;
    this.#refusal = refusal;
    if (which !== undefined) this.#question = `\x1b]52;${which};?${end}`;
    else if (read !== null) {
      const mimes = [...read.mimes, ...(read.list ? ["."] : [])].join(" ");
      this.#question = `\x1b]5522;type=read${id}${read.location === "primary" ? ":loc=primary" : ""};${Buffer.from(mimes).toString("base64")}${end}`;
    }
    return true;
  }

  /** What to send to the program now. `null` if it does not wait for anything, as after most writes. Never throws. */
  bytes(answer: ClipboardReadReply | boolean | null | undefined): Uint8Array | null {
    const refusal = this.#refusal;
    if (refusal === null) return null;
    try {
      if (this.#read === null) return encode(answer === true ? refusal.replace("EPERM", "DONE") : refusal);
      if (answer !== null && answer !== undefined) return ask(this.#question, answer as ClipboardReadReply);
    } catch {
      // A wrong answer. It counts as a refusal, and nobody waits for the error.
    }
    return encode(refusal);
  }
}

/** The library's own answer to `question`, from a terminal that is there only for this. */
function ask(question: string, reply: ClipboardReadReply): Uint8Array {
  using terminal = new Terminal(1, 1);
  let answer: Uint8Array | undefined;
  terminal.onPtyWrite((_, data) => { answer = data; });
  terminal.onClipboardRead(() => reply);
  terminal.vtWrite(question);
  return answer!;
}
