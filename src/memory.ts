// How much memory a terminal takes, and making that less.
import type { Pointer } from "bun:ffi";
import { check } from "./error.ts";
import * as c from "./generated.ts";
import { native } from "./library.ts";
import { names, type NameOf } from "./names.ts";

/** What one of the two screens takes, in bytes. A page is a block of rows. */
export interface ScreenMemoryUsage {
  readonly pages: number;
  /** Set aside, whether or not it is used. The next one is the number to look at. */
  readonly virtualBytes: number;
  /** In use, with compressed pages at their compressed size. */
  readonly residentBytes: number;
  readonly compressedPages: number;
  /** Part of `residentBytes`. */
  readonly compressedBytes: number;
  /** The images of the Kitty graphics protocol. Not part of `residentBytes`. */
  readonly imageBytes: number;
}

export interface MemoryUsage {
  /** Whether `compress` can do anything on this system. */
  readonly compressionSupported: boolean;
  readonly primary: ScreenMemoryUsage;
  /** The screen of full-screen programs. All 0 until the first one runs. */
  readonly alternate: ScreenMemoryUsage;
}

/** `"incremental"` does a small part, for a moment when nothing else happens. `"full"` does all of it at once. */
export type CompressionMode = NameOf<typeof c.TerminalCompressionMode>;
/** `"pending"`: there is more to do. `"complete"`: nothing, until `compressionActivity` changes. `"unsupported"`: not on this system. */
export type CompressionResult = NameOf<typeof c.TerminalCompressionResult>;

const MODES = names<CompressionMode>(c.TerminalCompressionMode), RESULTS = names<CompressionResult>(c.TerminalCompressionResult);

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const usage = new BigUint64Array(new ArrayBuffer(c.TerminalMemoryUsage.SIZE));
const bytes = new Uint8Array(usage.buffer), ints = new Int32Array(usage.buffer);

export function memoryUsage(terminal: Pointer): MemoryUsage {
  const at = c.TerminalMemoryUsage;
  usage[at.size / 8] = BigInt(at.SIZE);
  check(native().symbols.ghostty_terminal_get(terminal, c.TerminalData.MEMORY_USAGE, usage), "memoryUsage");
  const number = (field: number): number => Number(usage[field / 8]);
  return {
    compressionSupported: bytes[at.compression_supported] !== 0,
    primary: {
      pages: number(at.primary_pages),
      virtualBytes: number(at.primary_virtual_bytes),
      residentBytes: number(at.primary_resident_bytes),
      compressedPages: number(at.primary_compressed_pages),
      compressedBytes: number(at.primary_compressed_bytes),
      imageBytes: number(at.primary_image_bytes),
    },
    alternate: {
      pages: number(at.alternate_pages),
      virtualBytes: number(at.alternate_virtual_bytes),
      residentBytes: number(at.alternate_resident_bytes),
      compressedPages: number(at.alternate_compressed_pages),
      compressedBytes: number(at.alternate_compressed_bytes),
      imageBytes: number(at.alternate_image_bytes),
    },
  };
}

export const compressionMode = (mode: CompressionMode): number => MODES.number(mode, "mode");

export function compress(terminal: Pointer, mode: number): CompressionResult {
  check(native().symbols.ghostty_terminal_compress(terminal, mode, ints), "compress");
  return RESULTS.name(ints[0]!, "complete");
}

export function compressionActivity(terminal: Pointer): bigint {
  check(native().symbols.ghostty_terminal_compression_activity(terminal, usage), "compressionActivity");
  return usage[0]!;
}
