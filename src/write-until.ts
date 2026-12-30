// Writing to a terminal up to a point in the output, such as the end of a sequence.
import type { Pointer } from "bun:ffi";
import { check, checkInteger, GhosttyError } from "./error.ts";
import { Result, TerminalBoundary, TerminalStringEnd, TerminalStringIntroducer, TerminalStringKind, TerminalWriteStop } from "./generated.ts";
import { native } from "./library.ts";
import { names, type NameOf } from "./names.ts";

/**
 * Where `terminal.vtWriteUntil()` can stop. Put several together with `|`.
 *
 * An APC, a DCS, or an OSC is a sequence with text in it, such as an image, a question to the terminal, or a title.
 */
export const Boundary = {
  /** Outside of any sequence or unfinished character, where other output can go in between. If it is there already, nothing is written. */
  GROUND: TerminalBoundary.GROUND,
  /** SOS and PM strings count as APC too. `byte` tells which it is. */
  APC_START: TerminalBoundary.APC_START,
  APC_END: TerminalBoundary.APC_END,
  DCS_START: TerminalBoundary.DCS_START,
  DCS_END: TerminalBoundary.DCS_END,
  OSC_START: TerminalBoundary.OSC_START,
  OSC_END: TerminalBoundary.OSC_END,
} as const;

const ALL = Object.values(Boundary).reduce<number>((all, flag) => all | flag, 0);
const STARTS = Boundary.APC_START | Boundary.DCS_START | Boundary.OSC_START, ENDS = Boundary.APC_END | Boundary.DCS_END | Boundary.OSC_END;

/** Where `terminal.vtWriteUntil()` stopped. */
export interface WriteStop {
  /** How many bytes were written, with the one it stopped at. Go on from here. */
  readonly consumed: number;
  /** Which of the boundaries this is, as bits of `Boundary`. One byte can be two of them, such as the end of a sequence and the ground after it. */
  readonly reached: number;
  /** Which kind of sequence starts or ends here. If one ends and another starts, the one that ends. `null` for the ground alone. */
  readonly kind: NameOf<typeof TerminalStringKind> | null;
  /** How it starts: with ESC and a character, or with one byte. `null` if none does. */
  readonly introducer: NameOf<typeof TerminalStringIntroducer> | null;
  /**
   * How it ends, or `null` if none does. `"stEsc"` is at the ESC of `ESC \`, so the `\` is still to come. After
   * `"cancelled"` and `"aborted"`, the terminal ignores the sequence.
   */
  readonly end: NameOf<typeof TerminalStringEnd> | null;
  /** The byte it stopped at. `null` for the ground alone. */
  readonly byte: number | null;
}

const KINDS = names<NonNullable<WriteStop["kind"]>>(TerminalStringKind), INTRODUCERS = names<NonNullable<WriteStop["introducer"]>>(TerminalStringIntroducer);
const END_NAMES = names<NonNullable<WriteStop["end"]>>(TerminalStringEnd);

// Read right after the library wrote it. A callback may use it for another terminal before that, which does no harm.
const longs = new BigUint64Array(new ArrayBuffer(TerminalWriteStop.SIZE)), ints = new Uint32Array(longs.buffer), bytes = new Uint8Array(longs.buffer);

/** The input goes to the library in pieces, so that a stop near the start of a long one costs little. The first is this long. */
const FIRST_PIECE = 4096;

export const checkBoundaries = (boundaries: number): number => checkInteger(boundaries, 1, ALL, "boundaries");

/** Writes `data` by way of `buffer`, which is memory that never moves. Returns `null` once all of it is written without a stop. */
export function writeUntil(terminal: Pointer, data: Uint8Array, length: number, boundaries: number, buffer: Uint8Array): WriteStop | null {
  let written = 0;
  for (let room = FIRST_PIECE; ; room = buffer.length) {
    const size = Math.min(room, buffer.length, length - written);
    // A callback can have taken the array apart since the last piece.
    if (data.length < length) throw new GhosttyError("InvalidValue", "vtWriteUntil: a callback changed the length of the data");
    buffer.set(data.subarray(written, written + size));
    longs[TerminalWriteStop.size / 8] = BigInt(TerminalWriteStop.SIZE);
    const result = native().symbols.ghostty_terminal_vt_write_until(terminal, buffer, size, boundaries, longs);
    written += Number(longs[TerminalWriteStop.consumed / 8]);
    if (result !== Result.NO_VALUE) {
      check(result, "vtWriteUntil");
      return readStop(written);
    }
    if (written >= length) return null;
  }
}

function readStop(consumed: number): WriteStop {
  const at = TerminalWriteStop, reached = ints[at.reached / 4]!, starts = (reached & STARTS) !== 0, ends = (reached & ENDS) !== 0;
  return {
    consumed,
    reached,
    kind: starts || ends ? KINDS.name(ints[at.kind / 4]!, "apc") : null,
    introducer: starts ? INTRODUCERS.name(ints[at.introducer / 4]!, "esc") : null,
    end: ends ? END_NAMES.name(ints[at.end / 4]!, "aborted") : null,
    byte: starts || ends ? bytes[at.byte]! : null,
  };
}
