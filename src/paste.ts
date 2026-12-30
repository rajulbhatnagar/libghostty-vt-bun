// Pasting without a terminal. With one, `terminal.paste()` does all of this by itself.
import { check, checkFlag, GhosttyError } from "./error.ts";
import { Result } from "./generated.ts";
import { native } from "./library.ts";
import { encode as utf8, readBytes } from "./text.ts";

const length = new BigUint64Array(new ArrayBuffer(8));

/** A copy in memory that never moves, which the library may write to. */
function copy(data: string | Uint8Array): Uint8Array {
  const bytes = typeof data === "string" ? utf8(data) : data;
  if (!(bytes instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "expected a string or a Uint8Array");
  const copied = new Uint8Array(bytes); // By its real length, whatever its `length` says.
  const fixed = new Uint8Array(new ArrayBuffer(Math.max(1, copied.length)));
  fixed.set(copied);
  return fixed.subarray(0, copied.length);
}

/**
 * Whether this has no line end and no end marker of a bracketed paste, either of which can run a command. This does not
 * look at any terminal, so it is stricter than `terminal.paste()`, where line ends are fine if the program asked for
 * bracketed paste.
 */
export function isSafe(data: string | Uint8Array): boolean {
  const bytes = copy(data);
  return native().symbols.ghostty_paste_is_safe(bytes, bytes.length);
}

/**
 * The bytes to send for a paste. Control characters become spaces. With `bracketed` it goes between markers, for a
 * program that turned on `Mode.BRACKETED_PASTE`. Without, line ends become Enter, **so each line can run as a command.**
 * This does not check, so ask `isSafe` first.
 */
export function encode(data: string | Uint8Array, bracketed: boolean): Uint8Array<ArrayBuffer> {
  checkFlag(bracketed, "bracketed");
  const bytes = copy(data);
  return readBytes((into) => {
    const result = native().symbols.ghostty_paste_encode(bytes, bytes.length, bracketed, into, into.length, length);
    if (result !== Result.OUT_OF_SPACE) check(result, "encode");
    return Number(length[0]);
  });
}
