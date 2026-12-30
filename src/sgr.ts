// The colors and styles in an SGR sequence, such as ESC[1;31m, without a terminal.
import type { Rgb, Underline } from "./cell.ts";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";
import { names, type NameOf } from "./names.ts";

type Kind = NameOf<typeof c.SgrAttributeTag>;
type ColorKind = "directColorFg" | "directColorBg" | "underlineColor";
type IndexKind = "fg8" | "bg8" | "brightFg8" | "brightBg8" | "fg256" | "bg256" | "underlineColor256";

/** One thing that a sequence changes. */
export type Attribute =
  | { readonly kind: Exclude<Kind, ColorKind | IndexKind | "underline" | "unknown"> }
  | { readonly kind: "underline"; readonly underline: Underline }
  | { readonly kind: ColorKind; readonly color: Rgb }
  /** A color of the palette. 0 to 7 for `fg8` and `bg8`, 8 to 15 for the bright ones. */
  | { readonly kind: IndexKind; readonly index: number }
  /** `full` is every parameter, and `partial` the part that could not be read, with all that follows it unless colons end it. */
  | { readonly kind: "unknown"; readonly full: Uint16Array; readonly partial: Uint16Array };

const KINDS = names<Kind>(c.SgrAttributeTag), UNDERLINES = names<Underline>(c.SgrUnderline);
const written = new Uint8Array(new ArrayBuffer(c.SgrAttribute.SIZE)), attribute = new DataView(written.buffer), value = c.SgrAttribute.value;
const HAS_COLOR: ReadonlySet<Kind> = new Set<Kind>(["directColorFg", "directColorBg", "underlineColor"]);
const HAS_INDEX: ReadonlySet<Kind> = new Set<Kind>(["fg8", "bg8", "brightFg8", "brightBg8", "fg256", "bg256", "underlineColor256"]);

/** How many parameters a sequence can have. A terminal ignores one with a separator after the last of these, even if nothing follows. */
const MAX_PARAMS = 24;

/** Splits `1;4:3` as a terminal does: nothing is 0, and what is too large is 65,535. */
function split(text: string): { params: number[]; separators: string } {
  if (!/^(?!:)[\d;:]*$/.test(text)) throw new GhosttyError("InvalidValue", "setParams takes what is between ESC[ and m: digits, semicolons, and colons, without a colon at the start");
  const separators = text.replace(/\d+/g, "");
  if (separators.length >= MAX_PARAMS) throw new GhosttyError("InvalidValue", `a sequence can have ${MAX_PARAMS} parameters, without a separator after the last of them`);
  const params = text.split(/[;:]/).map((part) => Math.min(Number(part), 0xffff));
  if (/(^|[;:])$/.test(text)) params.pop(); // Nothing follows the last separator, and nothing is in an empty sequence.
  return { params, separators: separators.padEnd(params.length, ";") };
}

/** Reads the attribute that the library just wrote. `params` is a copy of what it was given. */
function readAttribute(params: Uint16Array): Attribute {
  const kind = KINDS.name(attribute.getInt32(c.SgrAttribute.tag, true), "unknown");
  if (HAS_COLOR.has(kind)) {
    const { r, g, b } = c.ColorRgb;
    return { kind: kind as ColorKind, color: { r: attribute.getUint8(value + r), g: attribute.getUint8(value + g), b: attribute.getUint8(value + b) } };
  }
  if (HAS_INDEX.has(kind)) return { kind: kind as IndexKind, index: attribute.getUint8(value) };
  if (kind === "underline") return { kind, underline: UNDERLINES.name(attribute.getInt32(value, true), "single") };
  if (kind === "unknown") {
    const at = c.SgrUnknown, long = (field: number): number => Number(attribute.getBigUint64(value + field, true));
    const start = (long(at.partial_ptr) - long(at.full_ptr)) / 2;
    return { kind, full: params, partial: params.subarray(start, start + long(at.partial_len)) };
  }
  return { kind: kind as Exclude<Kind, ColorKind | IndexKind | "underline" | "unknown"> };
}

/**
 * Reads the attributes of an SGR sequence, one after another:
 *
 *     const parser = new sgr.Parser();
 *     for (const attribute of parser.setParams("1;38;2;255;128;0")) apply(attribute);
 *
 * There is nothing to close.
 */
export class Parser {
  #attributes: readonly Attribute[] = [{ kind: "unset" }]; // What a sequence without parameters means.
  #next = 0;

  /**
   * Takes the parameters: the text between `ESC[` and `m`, or numbers up to 65,535. For numbers, `separators` has the `;`
   * or `:` that comes after each one, so it is as long as `params`. Without it all are `;`. Only sequences of up to 24
   * parameters can have separators, as in a terminal, and text always does. What a terminal ignores throws: longer ones,
   * text with a separator after the 24th, and text that starts with a colon.
   */
  setParams(params: string | ArrayLike<number>, separators?: string): this {
    if (typeof params === "string") {
      if (separators !== undefined) throw new GhosttyError("InvalidValue", "text has its separators in it");
      ({ params, separators } = split(params));
    } else if (typeof params !== "object" || params === null) throw new GhosttyError("InvalidValue", "setParams takes a string or a list of numbers");
    // Two copies: one to keep, and one that is never empty, so that it has an address.
    const kept = Uint16Array.from(Array.from(params, (param) => checkInteger(param, 0, 0xffff, "a parameter")));
    const given = new Uint16Array(new ArrayBuffer(Math.max(1, kept.length) * 2));
    given.set(kept);
    let after: Uint8Array | null = null;
    if (separators !== undefined) {
      if (typeof separators !== "string" || separators.length !== kept.length || /[^;:]/.test(separators)) {
        throw new GhosttyError("InvalidValue", `separators must be a string with one ; or : for each parameter, so ${kept.length} of them`);
      }
      after = new Uint8Array(new ArrayBuffer(Math.max(1, kept.length)));
      new TextEncoder().encodeInto(separators, after);
    }

    const { symbols } = native(), found: Attribute[] = [];
    check(symbols.ghostty_sgr_new(null, slot), "setParams");
    const parser = takeHandle();
    try {
      check(symbols.ghostty_sgr_set_params(parser, given, after, kept.length), "setParams");
      while (symbols.ghostty_sgr_next(parser, written)) found.push(readAttribute(kept));
    } finally {
      symbols.ghostty_sgr_free(parser);
    }
    this.#attributes = found;
    this.#next = 0;
    return this;
  }

  /** The next attribute, or `null` after the last one. */
  next(): Attribute | null {
    return this.#attributes[this.#next] === undefined ? null : this.#attributes[this.#next++]!;
  }

  /** Goes back to the first attribute. */
  reset(): void {
    this.#next = 0;
  }

  /** The attributes from the next one on. */
  *[Symbol.iterator](): Generator<Attribute, void, undefined> {
    for (let found = this.next(); found !== null; found = this.next()) yield found;
  }
}
