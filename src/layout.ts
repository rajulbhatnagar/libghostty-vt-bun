import { GhosttyError } from "./error.ts";

/**
 * Where a few bits sit in a value of up to 64 bits, held as two 32-bit words, `low` and `high`.
 * Read as `(((word === 0 ? low : high) >>> shift) & mask) | ((high & highMask) << highShift)`.
 */
export interface BitField {
  readonly word: number;
  readonly shift: number;
  readonly mask: number;
  /** The part that spills from the first word into the second. The mask is 0 when nothing does. */
  readonly highMask: number;
  readonly highShift: number;
}

/** The packed layouts, which the library may move in any release and so describes itself. */
export interface Layout {
  readonly cell: Readonly<Record<"tag" | "codepoint" | "paletteIndex" | "red" | "green" | "blue" | "styleId" | "wide" | "protected" | "semanticContent", BitField>>;
  /** In the order of the style bits of `Row.data`: bit 0 is the first. */
  readonly styleFlags: readonly BitField[];
  readonly underline: BitField;
}

export const STYLE_FLAGS = ["bold", "italic", "faint", "blink", "inverse", "invisible", "strikethrough", "overline"] as const;

interface Bits {
  readonly lsb: number;
  readonly width: number;
  readonly arms?: Readonly<Record<string, { readonly bits: Readonly<Record<string, Bits>> }>>;
}

interface Description {
  readonly types: Readonly<Record<string, { readonly bits?: Readonly<Record<string, Bits>> }>>;
}

function field(bits: Bits | undefined, base: number, name: string): BitField {
  const lsb = Number(base) + Number(bits?.lsb);
  const width = Number(bits?.width);
  if (!(lsb >= 0 && width > 0 && width <= 24 && lsb + width <= 64)) {
    throw new GhosttyError("Library", `the library does not describe ${name} in a way these bindings can read`);
  }
  const shift = lsb % 32;
  const low = Math.min(width, 32 - shift);
  return { word: lsb >>> 5, shift, mask: (1 << low) - 1, highMask: (1 << (width - low)) - 1, highShift: low };
}

/** Takes the bit positions out of the JSON from `ghostty_type_json`. */
export function parseLayout(json: string): Layout {
  const types = (JSON.parse(json) as Description).types;
  const cell = types["GhosttyCell"]?.bits ?? {};
  const style = types["GhosttyStyleFlags"]?.bits ?? {};
  const content = (arm: string, name: string): BitField =>
    field(cell["content"]?.arms?.[arm]?.bits[name], Number(cell["content"]?.lsb), `GhosttyCell ${arm}.${name}`);
  return {
    cell: {
      tag: field(cell["content_tag"], 0, "GhosttyCell content_tag"),
      codepoint: content("CODEPOINT", "codepoint"),
      paletteIndex: content("BG_COLOR_PALETTE", "index"),
      red: content("BG_COLOR_RGB", "r"),
      green: content("BG_COLOR_RGB", "g"),
      blue: content("BG_COLOR_RGB", "b"),
      styleId: field(cell["style_id"], 0, "GhosttyCell style_id"),
      wide: field(cell["wide"], 0, "GhosttyCell wide"),
      protected: field(cell["protected"], 0, "GhosttyCell protected"),
      semanticContent: field(cell["semantic_content"], 0, "GhosttyCell semantic_content"),
    },
    styleFlags: STYLE_FLAGS.map((name) => field(style[name], 0, `GhosttyStyleFlags ${name}`)),
    underline: field(style["underline"], 0, "GhosttyStyleFlags underline"),
  };
}
