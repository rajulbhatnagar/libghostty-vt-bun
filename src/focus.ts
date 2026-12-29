// Telling a program that its terminal gained or lost the focus.
import { check } from "./error.ts";
import { FocusEvent, Result } from "./generated.ts";
import { native } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { readBytes } from "./text.ts";

export type Event = NameOf<typeof FocusEvent>;

const EVENTS = names<Event>(FocusEvent);
const length = new BigUint64Array(new ArrayBuffer(8));

/** The bytes for it. Send them only while `terminal.mode(Mode.FOCUS_EVENT)` is true. Other programs take them for keys. */
export function encode(event: Event): Uint8Array<ArrayBuffer> {
  const number = EVENTS.number(event, "event");
  return readBytes((into) => {
    const result = native().symbols.ghostty_focus_encode(number, into, into.length, length);
    if (result !== Result.OUT_OF_SPACE) check(result, "encode");
    return Number(length[0]);
  });
}
