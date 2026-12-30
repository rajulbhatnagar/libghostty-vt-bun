// How many cells text takes up, by the same tables and rules that a terminal prints with.
import { checkInteger, GhosttyError } from "./error.ts";
import { native } from "./library.ts";

/** What a terminal puts in one place: a letter with its accents, or an emoji made of several. */
export interface Grapheme {
  readonly text: string;
  /** In cells: 0, 1, or 2. */
  readonly width: number;
}

const width = new Uint8Array(new ArrayBuffer(8));
let points = new Uint32Array(new ArrayBuffer(4 * 64));
const KEPT = 1024;

/** A printable character of ASCII. It takes one cell, and one after another they never join. */
const isPlain = (unit: number): boolean => unit >= 0x20 && unit < 0x7f;

/**
 * How many cells one code point takes up by itself: 0, 1, or 2. In a terminal where `Mode.GRAPHEME_CLUSTER` is off, the
 * width of text is the sum of these. Where it is on, use `graphemes`.
 */
export function codepointWidth(codepoint: number): number {
  checkInteger(codepoint, 0, 0x10ffff, "codepoint");
  return isPlain(codepoint) ? 1 : native().symbols.ghostty_unicode_codepoint_width(codepoint);
}

/**
 * Measures what a terminal puts in one place, in text from `start` on: how much of the text it is, and how many cells it
 * takes up. `length` counts as strings do, so the next one starts at `start + length`. It is 0 only at the end.
 *
 * If more text may follow, wait for it when this comes to the end: an accent could still join.
 */
export function graphemeWidth(text: string, start = 0): { readonly length: number; readonly width: number } {
  if (typeof text !== "string") throw new GhosttyError("InvalidValue", "text must be a string");
  checkInteger(start, 0, text.length, "start");
  if (start === text.length) return { length: 0, width: 0 };
  if (isPlain(text.charCodeAt(start)) && (start + 1 === text.length || isPlain(text.charCodeAt(start + 1)))) return { length: 1, width: 1 };
  // The library is given a few code points, and more only if it took all of them. So a long text is not read again for each.
  let into = points;
  for (let count = 0, wanted = 4, at = start; ; wanted *= 2) {
    if (wanted > into.length) {
      const larger = new Uint32Array(new ArrayBuffer(4 * wanted));
      larger.set(into);
      into = larger;
      if (wanted <= KEPT) points = into;
    }
    for (; count < wanted && at < text.length; count++) {
      const point = text.codePointAt(at)!;
      into[count] = point;
      at += point > 0xffff ? 2 : 1;
    }
    const taken = Number(native().symbols.ghostty_unicode_grapheme_width(into, count, width));
    if (taken === count && at < text.length) continue;
    let length = 0;
    for (let i = 0; i < taken; i++) length += into[i]! > 0xffff ? 2 : 1;
    return { length, width: width[0]! };
  }
}

/**
 * Text piece by piece, as a terminal with `Mode.GRAPHEME_CLUSTER` lays it out. For text that is not in the terminal, such
 * as what an input method is composing:
 *
 *     let x = cursor.x;
 *     for (const { text, width } of unicode.graphemes(composing)) {
 *       draw(x, cursor.y, text);
 *       x += width;
 *     }
 *
 * A piece of width 0 is a sign that means nothing where it is, such as half a syllable. A terminal drops it.
 */
export function* graphemes(text: string): Generator<Grapheme, void, undefined> {
  for (let at = 0; ;) {
    const { length, width } = graphemeWidth(text, at);
    if (length === 0) return;
    yield { text: text.slice(at, at + length), width };
    at += length;
  }
}
