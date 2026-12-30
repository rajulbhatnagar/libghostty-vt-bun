// Saving a terminal to bytes, and loading it again.
import type { Pointer } from "bun:ffi";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";
import { memoryUsage } from "./memory.ts";
import { adoptTerminal, exclusiveHandle, type Terminal } from "./terminal.ts";
import { getFlag } from "./values.ts";

/** What one `next()` loaded: some history, or the pixels of an image. */
export type ProgressKind =
  | {
    readonly kind: "page";
    /** How many rows it added. 0 if they no longer fit the terminal, for example after a resize. Then the rest of that screen's history is left out too. */
    readonly rows: number;
    /** How many pages of this screen's history are still to come. */
    readonly remaining: number;
  }
  | {
    readonly kind: "image";
    readonly id: number;
    /** 1 is the image itself. An animation has more. */
    readonly frame: number;
    /** 0 if the image is no longer there. */
    readonly bytes: number;
  };

export type Progress = { readonly screen: "primary" | "alternate" } & ProgressKind;

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const value = new Uint32Array(new ArrayBuffer(8));
const size = new BigUint64Array(value.buffer);

/** Room for a snapshot of this terminal, roughly. Asking the library for the exact size takes as long as making the snapshot. */
function estimate(terminal: Pointer): number {
  const { primary, alternate } = memoryUsage(terminal);
  return 64 * 1024 + primary.virtualBytes + primary.imageBytes + alternate.virtualBytes + alternate.imageBytes;
}

/** `terminal.encodeSnapshot()`. */
export function encodeSnapshot(terminal: Pointer): Uint8Array<ArrayBuffer> {
  // What is not written to never takes up memory, so too much room costs little.
  for (let room = estimate(terminal); ;) {
    const into = new Uint8Array(new ArrayBuffer(room));
    const result = native().symbols.ghostty_snapshot_encode_buf(terminal, into, room, size);
    const length = Number(size[0]);
    if (result === c.Result.OUT_OF_SPACE && length > room) {
      room = length;
      continue;
    }
    if (result === c.Result.INVALID_VALUE && !getFlag(terminal, "VT_GROUND")) {
      throw new GhosttyError("MidSequence", "encodeSnapshot: not possible right now, because the output so far ends in the middle of a character or an escape sequence, and that part was not kept. Try again once isVtGround is true, or set continuationMaxBytes, large enough, before the output");
    }
    check(result, "encodeSnapshot");
    return into.slice(0, length);
  }
}

/** Throws for a snapshot that the library refused. */
function checkDecoded(result: number, what: string): void {
  if (result === c.Result.INVALID_VALUE) throw new GhosttyError("InvalidValue", `${what}: this is not a snapshot that this version can load, or it is damaged or cut off`);
  if (result === c.Result.LIMIT_EXCEEDED) throw new GhosttyError("LimitExceeded", `${what}: the unfinished sequence in this snapshot is longer than maxContinuationBytes`);
  check(result, what);
}

const free = (handle: Pointer): void => native().symbols.ghostty_snapshot_decoder_free(handle);
const forgotten = new FinalizationRegistry<Pointer>(free);

/** Reads a number or a bool. `null` if there is none. */
function get(handle: Pointer, name: Exclude<keyof typeof c.SnapshotDecoderData, "INVALID">): number | null {
  size[0] = 0n; // They are 1, 4, and 8 bytes long.
  const result = native().symbols.ghostty_snapshot_decoder_get(handle, c.SnapshotDecoderData[name], size);
  if (result === c.Result.NO_VALUE) return null;
  check(result, name);
  return Number(size[0]);
}

/**
 * Loads a snapshot, which `terminal.encodeSnapshot()` makes. Either all at once with `decode()`, or in pieces with
 * `ready()`: first the screen, so that it can be shown and used, and then the history.
 *
 * It takes a copy of the bytes. One decoder loads one terminal, and is closed by that.
 *
 * **Experimental.** The bytes may look different in any version of the library, so do not keep them for a later one.
 */
export class Decoder {
  #handle: Pointer | null;
  /** The library reads from here until the end, so this has to live as long as the handle. */
  readonly #bytes: Uint8Array;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};

  constructor(bytes: Uint8Array) {
    if (!(bytes instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "a snapshot is a Uint8Array");
    let copy: Uint8Array;
    try {
      copy = new Uint8Array(new Uint8Array(bytes).buffer); // With a buffer of its own from the start, so that it stays in one place.
    } catch {
      throw new GhosttyError("InvalidValue", "this array was given away, or its buffer became too small for it");
    }
    // An empty array has no address. The library then finds nothing in it, as for any other that is too short.
    check(native().symbols.ghostty_snapshot_decoder_new_buf(null, slot, copy.length === 0 ? null : copy, copy.length), "new Decoder");
    this.#bytes = copy;
    this.#handle = takeHandle();
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /** The longest unfinished sequence to accept, in bytes. Starts at 65 MiB. 0 takes only snapshots made while `isVtGround` was true. */
  get maxContinuationBytes(): number { return get(this.#open(), "MAX_CONTINUATION_BYTES")!; }
  set maxContinuationBytes(limit: number) {
    size[0] = BigInt(checkInteger(limit, 0, Number.MAX_SAFE_INTEGER, "maxContinuationBytes"));
    this.#set("MAX_CONTINUATION_BYTES");
  }

  /** Sets `continuationMaxBytes` of the new terminal to `maxContinuationBytes`, so that it can be saved again at once. Starts as `false`. */
  get retainContinuation(): boolean { return get(this.#open(), "RETAIN_CONTINUATION") !== 0; }
  set retainContinuation(retain: boolean) {
    size[0] = BigInt(checkFlag(retain, "retainContinuation"));
    this.#set("RETAIN_CONTINUATION");
  }

  /** Compresses the history while it loads. That takes less memory and more time. Starts as `false`. */
  get compressHistory(): boolean { return get(this.#open(), "COMPRESS_HISTORY") !== 0; }
  set compressHistory(compress: boolean) {
    size[0] = BigInt(checkFlag(compress, "compressHistory"));
    this.#set("COMPRESS_HISTORY");
  }

  /**
   * How much memory the images of each screen may take: `kittyImageStorageLimit` of the new terminal, because a snapshot does not
   * have it. Starts at what a new terminal has. The newest images are kept. 0 leaves out all.
   */
  get kittyImageStorageLimit(): number { return get(this.#open(), "KITTY_IMAGE_STORAGE_LIMIT")!; }
  set kittyImageStorageLimit(limit: number) {
    size[0] = BigInt(checkInteger(limit, 0, Number.MAX_SAFE_INTEGER, "kittyImageStorageLimit"));
    this.#set("KITTY_IMAGE_STORAGE_LIMIT");
  }

  /** Loads everything. The terminal is yours to close. Throws if any part is damaged or missing. What follows the end is ignored. */
  decode(): Terminal {
    const handle = this.#open();
    try {
      checkDecoded(native().symbols.ghostty_snapshot_decoder_decode(handle, slot), "decode");
      return adoptTerminal(takeHandle());
    } finally {
      this.close();
    }
  }

  /** Loads the screen, and leaves the history to `next()` of what this returns. It needs only the first part of the bytes: see `readyLength()`. */
  ready(): IncrementalDecoder {
    const handle = this.#open();
    try {
      checkDecoded(native().symbols.ghostty_snapshot_decoder_ready(handle, slot), "ready");
    } catch (error) {
      this.close();
      throw error;
    }
    const terminal = adoptTerminal(takeHandle());
    this.#handle = null;
    forgotten.unregister(this.#life);
    return new IncrementalDecoder(handle, this.#bytes, terminal);
  }

  /** Frees the decoder. Closing twice does nothing. */
  close(): void {
    if (this.#handle === null) return;
    const handle = this.#handle;
    this.#handle = null;
    forgotten.unregister(this.#life);
    free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this Decoder is closed, or has loaded its terminal");
    return this.#handle;
  }

  /** Sets an option to what is in the scratch space. */
  #set(option: Exclude<keyof typeof c.SnapshotDecoderOption, "INVALID">): void {
    check(native().symbols.ghostty_snapshot_decoder_set(this.#open(), c.SnapshotDecoderOption[option], size), option);
  }
}

/**
 * A terminal whose history is still loading. Call `next()` until it returns `null`, for example a few times in every
 * turn of a timer. The terminal can be shown, written to, and resized in the meantime.
 */
export class IncrementalDecoder {
  /** Yours to close, and only after the last `next()`. It stays good when this is closed or `next()` throws, with the history loaded so far. */
  readonly terminal: Terminal;
  /** How many rows of history the snapshot has. `terminal.scrollbackRows` gets there if all of them fit. */
  readonly historyRowsPrimary: number;
  /** The same for the screen of full-screen programs. `null` if there is none. */
  readonly historyRowsAlternate: number | null;
  /** How many images there are. They can be placed and asked about at once, but their pixels come with `next()`. */
  readonly kittyImagesPrimary: number;
  /** The same for the other screen. `null` if there is none. */
  readonly kittyImagesAlternate: number | null;
  /** How many bytes of pixels are still to come at first. What `next()` says of each image adds up to this, or to less if some were dropped. */
  readonly kittyPendingBytesPrimary: number;
  readonly kittyPendingBytesAlternate: number | null;
  #handle: Pointer | null;
  #bytes: Uint8Array | null;
  readonly #life = {};
  #state: "loading" | "complete" | "failed" = "loading";
  #sourceOffset: number;

  constructor(handle: Pointer, bytes: Uint8Array, terminal: Terminal) {
    this.#handle = handle;
    this.#bytes = bytes;
    this.terminal = terminal;
    forgotten.register(this.#life, handle, this.#life);
    this.historyRowsPrimary = get(handle, "HISTORY_ROWS_PRIMARY") ?? 0;
    this.historyRowsAlternate = get(handle, "HISTORY_ROWS_ALTERNATE");
    this.kittyImagesPrimary = get(handle, "KITTY_IMAGES_PRIMARY") ?? 0;
    this.kittyImagesAlternate = get(handle, "KITTY_IMAGES_ALTERNATE");
    this.kittyPendingBytesPrimary = get(handle, "KITTY_PENDING_BYTES_PRIMARY") ?? 0;
    this.kittyPendingBytesAlternate = get(handle, "KITTY_PENDING_BYTES_ALTERNATE");
    this.#sourceOffset = get(handle, "SOURCE_OFFSET")!;
  }

  /**
   * Loads one more piece. The history comes from the newest to the oldest. Returns `null` once everything has arrived
   * undamaged. This is a change of the terminal, so it makes references and selections stale.
   */
  next(): Progress | null {
    const handle = this.#open();
    exclusiveHandle(this.terminal, this.#state === "loading"); // Throws if it is closed. The library would write to freed memory.
    if (this.#state === "complete") return null;
    if (this.#state === "failed") throw new GhosttyError("InvalidValue", "next: an earlier call found that this snapshot is damaged or cut off");
    const result = native().symbols.ghostty_snapshot_decoder_next(handle);
    if (result !== c.Result.SUCCESS && result !== c.Result.NO_VALUE) {
      this.#state = "failed";
      this.#bytes = null;
      checkDecoded(result, "next");
    }
    this.#sourceOffset = get(handle, "SOURCE_OFFSET")!;
    if (result === c.Result.NO_VALUE) {
      this.#state = "complete";
      this.#bytes = null; // Nothing reads them from here on.
      return null;
    }
    const number = (name: Parameters<typeof get>[1]): number => get(handle, name) ?? 0;
    const screen = number("PROGRESS_SCREEN") === c.TerminalScreen.ALTERNATE ? "alternate" : "primary";
    return number("PROGRESS_KIND") === c.SnapshotDecoderProgressKind.IMAGE
      ? { screen, kind: "image", id: number("PROGRESS_IMAGE_ID"), frame: number("PROGRESS_IMAGE_FRAME"), bytes: number("PROGRESS_IMAGE_BYTES") }
      : { screen, kind: "page", rows: number("PROGRESS_ROWS"), remaining: number("PROGRESS_REMAINING") };
  }

  /**
   * How many bytes were read so far. At first that is where the usable part ends, and once `next()` returned `null`
   * where the whole snapshot does. In between, it can be a few bytes ahead of what was loaded.
   */
  get sourceOffset(): number {
    this.#open();
    return this.#sourceOffset;
  }

  /** Stops loading, and leaves the terminal as it is. Closing twice does nothing, and closing after the terminal is fine. */
  close(): void {
    if (this.#handle === null) return;
    const handle = this.#handle;
    this.#handle = null;
    this.#bytes = null;
    forgotten.unregister(this.#life);
    free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this IncrementalDecoder is closed");
    return this.#handle;
  }
}

/**
 * How many bytes of a snapshot are enough for `ready()`. Send these first, and the other side can show the screen
 * before the rest arrives. It throws if the bytes are damaged up to there, or cut off before.
 */
export function readyLength(bytes: Uint8Array): number {
  if (!(bytes instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "a snapshot is a Uint8Array");
  // No unfinished sequence is longer than the whole, so its length is never what stops this.
  const most = checkInteger(bytes.length, 0, Number.MAX_SAFE_INTEGER, "length");
  // Only the library knows, and it wants a copy. The part is nearly always short, however long the history is.
  for (let length = 256 * 1024; ; length *= 8) {
    const all = length >= bytes.length;
    try {
      using decoder = new Decoder(all ? bytes : bytes.subarray(0, length));
      decoder.maxContinuationBytes = most;
      using loading = decoder.ready();
      loading.terminal.close();
      return loading.sourceOffset;
    } catch (error) {
      if (!all) continue;
      // Longer than all the bytes there are: the end is missing. No limit of the caller's is in the way.
      if (error instanceof GhosttyError && error.code === "LimitExceeded") checkDecoded(c.Result.INVALID_VALUE, "readyLength");
      throw error;
    }
  }
}
