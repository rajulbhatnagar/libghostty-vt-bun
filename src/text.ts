// Text in and out of the library, as UTF-8.
import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true }); // Which keeps a byte order mark, as any other character.

const KEPT = 1024 * 1024;
let buffer = new Uint8Array(new ArrayBuffer(4096));

/** Text of any length. `fill` writes it into the array and returns its length, or the length it needs when that is more than there is. */
export function readText(fill: (into: Uint8Array) => number): string {
  let into = buffer;
  for (;;) {
    const length = fill(into);
    if (length <= into.length) return String(decoder.decode(into.subarray(0, length)));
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

const string = new BigUint64Array(new ArrayBuffer(16));
let held: Uint8Array; // Kept here so that it cannot be collected while only its address is in use.

/** `text` as a GhosttyString, which is good until the next call. */
export function nativeString(text: string): BigUint64Array {
  const bytes = encode(text);
  held = new Uint8Array(new ArrayBuffer(Math.max(1, bytes.length))); // Small arrays may move, but this kind never does.
  held.set(bytes);
  string[0] = BigInt(ptr(held));
  string[1] = BigInt(bytes.length);
  return string;
}
