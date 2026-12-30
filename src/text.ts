// Text in and out of the library, as UTF-8.
import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { GhosttyError } from "./error.ts";
import { String as NativeString } from "./generated.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true }); // Which keeps a byte order mark, as any other character.

const KEPT = 1024 * 1024;
let buffer = new Uint8Array(new ArrayBuffer(4096));

/** Text of any length. `fill` writes it into the array and returns its length, or the length it needs when that is more than there is. */
export const readText = (fill: (into: Uint8Array) => number): string => String(decoder.decode(readShared(fill)));

/** The same for bytes, as a copy. */
export const readBytes = (fill: (into: Uint8Array) => number): Uint8Array<ArrayBuffer> => new Uint8Array(readShared(fill));

/** What `fill` wrote, which is good until the next call. */
function readShared(fill: (into: Uint8Array) => number): Uint8Array {
  let into = buffer;
  for (;;) {
    const length = fill(into);
    if (length <= into.length) return into.subarray(0, length);
    into = new Uint8Array(new ArrayBuffer(length));
    if (length <= KEPT) buffer = into; // Larger ones are for this call only.
  }
}

/** A copy of bytes the library owns. */
export function copyBytes(address: Pointer, length: number): Uint8Array<ArrayBuffer> {
  return length === 0 ? new Uint8Array(0) : new Uint8Array(toArrayBuffer(address, 0, length)).slice();
}

export const decode = (bytes: Uint8Array): string => String(decoder.decode(bytes));
export const encode = (text: string): Uint8Array => encoder.encode(text);

/** A copy of what a GhosttyString in a struct refers to. */
export const readBytesAt = (view: DataView, at: number): Uint8Array<ArrayBuffer> =>
  copyBytes(Number(view.getBigUint64(at + NativeString.ptr, true)) as Pointer, Number(view.getBigUint64(at + NativeString.len, true)));
export const readStringAt = (view: DataView, at: number): string => decode(readBytesAt(view, at));

const string = new BigUint64Array(new ArrayBuffer(16));
let held: Uint8Array; // Kept here so that it cannot be collected while only its address is in use.

/** `text` as a GhosttyString, which is good until the next call. Bytes are copied. */
export function nativeString(text: string | Uint8Array): BigUint64Array {
  const bytes = typeof text === "string" ? encode(text) : text;
  held = new Uint8Array(new ArrayBuffer(Math.max(1, bytes.length))); // Small arrays may move, but this kind never does.
  held.set(bytes);
  string[0] = BigInt(ptr(held));
  string[1] = BigInt(bytes.length);
  return string;
}

/** Code points for the library to read by address. Hold on to this until it has. */
export interface Codepoints {
  readonly address: Pointer;
  readonly length: number;
  readonly memory: Uint32Array;
}

export function codepoints(text: string, what: string): Codepoints {
  if (typeof text !== "string") throw new GhosttyError("InvalidValue", `${what} must be a string`);
  const points = Array.from(text, (character) => character.codePointAt(0)!);
  const memory = new Uint32Array(new ArrayBuffer(Math.max(1, points.length) * 4)); // Never empty, so that it has an address.
  memory.set(points);
  return { address: ptr(memory), length: points.length, memory };
}
