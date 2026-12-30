// Several values in one call into the library, with its get_multi functions.
import { ptr } from "bun:ffi";

/**
 * Room for the values of some keys, and what the library needs to fill it. Safe to share, because no get_multi runs a
 * callback. A value stays only until the next call.
 */
export class Values<K extends string> {
  readonly count: number;
  readonly keys: Int32Array;
  /** Where the library writes each value. */
  readonly addresses: BigUint64Array;
  readonly u64: BigUint64Array;
  /** Where each value is in `u64`. Twice that in `u32` and `i32`, which hold the first half of it. */
  readonly at: Readonly<Record<K, number>>;
  readonly #u32: Uint32Array;
  readonly #i32: Int32Array;

  /** `table` is the generated one for the keys. The library stops at the first that has no value. */
  constructor(table: Readonly<Record<K, number>>, names: readonly K[]) {
    this.count = names.length;
    this.keys = new Int32Array(new ArrayBuffer(names.length * 4));
    this.keys.set(names.map((name) => table[name]));
    this.u64 = new BigUint64Array(new ArrayBuffer(names.length * 8));
    this.#u32 = new Uint32Array(this.u64.buffer);
    this.#i32 = new Int32Array(this.u64.buffer);
    this.addresses = new BigUint64Array(new ArrayBuffer(names.length * 8));
    for (let i = 0; i < names.length; i++) this.addresses[i] = BigInt(ptr(this.u64, i * 8));
    this.at = Object.fromEntries(names.map((name, i) => [name, i])) as Record<K, number>;
  }

  /** A number of 32 bits, an enum, or a bool. */
  unsigned(at: number): number { return this.#u32[at * 2]!; }
  signed(at: number): number { return this.#i32[at * 2]!; }
}
