import { expect, test } from "bun:test";
import { parseLayout } from "../src/layout.ts";

/** A made-up library whose bits all sit somewhere else. */
function describeBits(styleLsb: number): string {
  const bit = (lsb: number, width: number) => ({ lsb, width });
  const flags = ["underline", "overline", "strikethrough", "invisible", "inverse", "blink", "faint", "italic", "bold"];
  return JSON.stringify({
    types: {
      GhosttyCell: {
        bits: {
          wide: bit(0, 2),
          content: {
            ...bit(2, 24),
            arms: {
              CODEPOINT: { bits: { codepoint: bit(3, 21) } },
              BG_COLOR_PALETTE: { bits: { index: bit(1, 8) } },
              BG_COLOR_RGB: { bits: { r: bit(16, 8), g: bit(8, 8), b: bit(0, 8) } },
            },
          },
          style_id: bit(styleLsb, 16),
          content_tag: bit(62, 2),
          protected: bit(60, 1),
          semantic_content: bit(58, 2),
        },
      },
      GhosttyStyleFlags: { bits: Object.fromEntries(flags.map((name, i) => [name, bit(i === 0 ? 0 : i + 2, i === 0 ? 3 : 1)])) },
    },
  });
}

test("fields are found wherever the library says they are", () => {
  for (const lsb of [26, 16, 31, 32, 40]) {
    const f = parseLayout(describeBits(lsb)).cell.styleId;
    const value = 0xa5c3n << BigInt(lsb);
    const low = Number(value & 0xffffffffn), high = Number(value >> 32n);
    const got = (((f.word === 0 ? low : high) >>> f.shift) & f.mask) | ((high & f.highMask) << f.highShift);
    expect([lsb, got]).toEqual([lsb, 0xa5c3]);
  }
  const { cell, styleFlags } = parseLayout(describeBits(26));
  expect(cell.codepoint).toMatchObject({ word: 0, shift: 5 });
  expect(cell.tag).toMatchObject({ word: 1, shift: 30, mask: 3 });
  expect(styleFlags.map((flag) => flag.shift)).toEqual([10, 9, 8, 7, 6, 5, 4, 3]);
});

test("a description that lacks a field, or has one too wide, is refused", () => {
  expect(() => parseLayout('{"types":{}}')).toThrow("does not describe GhosttyCell");
  expect(() => parseLayout(describeBits(60))).toThrow("GhosttyCell style_id");
});
