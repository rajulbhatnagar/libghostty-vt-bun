// Reads PNG images, with nothing but the zlib in Bun. For `sys.setPngDecoder()`.
import { inflateSync } from "node:zlib";
import { GhosttyError } from "./error.ts";

/** An image as red, green, blue, and alpha, one byte each, row by row from the top. */
export interface DecodedImage {
  readonly width: number;
  readonly height: number;
  /** `width * height * 4` bytes. */
  readonly data: Uint8Array | Uint8ClampedArray;
}

/** What a PNG says about itself at the start. */
export interface PngHeader {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly color: number;
  readonly interlaced: boolean;
}

/** The library takes no image that is larger, either way. */
export const MAX_SIDE = 10_000;

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const GRAY = 0, RGB = 2, PALETTE = 3, GRAY_ALPHA = 4, RGBA = 6;
/** Which numbers of bits each kind of color can have, and how many samples a pixel has. */
const KINDS: Readonly<Record<number, { readonly depths: readonly number[]; readonly samples: number }>> = {
  [GRAY]: { depths: [1, 2, 4, 8, 16], samples: 1 },
  [RGB]: { depths: [8, 16], samples: 3 },
  [PALETTE]: { depths: [1, 2, 4, 8], samples: 1 },
  [GRAY_ALPHA]: { depths: [8, 16], samples: 2 },
  [RGBA]: { depths: [8, 16], samples: 4 },
};
/** Where each pass of an interlaced image starts, and its steps: x, y, across, down. */
const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;

const bad = (what: string): GhosttyError => new GhosttyError("InvalidValue", `this is not a PNG that can be read: ${what}`);
const view = (data: Uint8Array): DataView => new DataView(data.buffer, data.byteOffset, data.byteLength);

/** Reads only the start. Throws if there is no PNG, or one that is too large in either direction. */
export function readPngHeader(data: Uint8Array): PngHeader {
  if (data.length < 33 || SIGNATURE.some((byte, i) => data[i] !== byte)) throw bad("it does not start like one");
  const at = view(data);
  if (at.getUint32(8) !== 13 || at.getUint32(12) !== 0x49484452) throw bad("it does not start with its size");
  const width = at.getUint32(16), height = at.getUint32(20), depth = data[24]!, color = data[25]!;
  if (at.getUint32(29) !== Bun.hash.crc32(data.subarray(12, 29))) throw bad("its size is damaged");
  if (width === 0 || height === 0 || width > MAX_SIDE || height > MAX_SIDE) throw bad(`it says it is ${width} by ${height}`);
  if (!(KINDS[color]?.depths.includes(depth) ?? false) || data[26] !== 0 || data[27] !== 0 || data[28]! > 1) throw bad("no such kind");
  return { width, height, depth, color, interlaced: data[28] === 1 };
}

/**
 * Reads a PNG of any kind, into 8 bits for each color. Color profiles and gamma are left as they are, and of an animation
 * only the first picture is read. Throws a `GhosttyError` for one that is damaged or cut off.
 *
 * It answers at once, so nothing else runs meanwhile. A decoder of your own can be quicker for large images.
 */
export function decodePng(data: Uint8Array): DecodedImage {
  if (!(data instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "a PNG is a Uint8Array");
  const header = readPngHeader(data), { width, height, depth, color, interlaced } = header, at = view(data);
  const parts: Uint8Array[] = [];
  let palette: Uint8Array | null = null, transparency: Uint8Array | null = null, ended = false;
  for (let start = 33; !ended;) {
    if (start + 12 > data.length) throw bad("it is cut off");
    const length = at.getUint32(start), type = at.getUint32(start + 4), end = start + 8 + length;
    if (end + 4 > data.length) throw bad("it is cut off");
    const content = data.subarray(start + 8, end);
    const known = type === 0x504c5445 || type === 0x74524e53 || type === 0x49444154 || type === 0x49454e44; // PLTE, tRNS, IDAT, IEND.
    if (known && at.getUint32(end) !== Bun.hash.crc32(data.subarray(start + 4, end))) throw bad("part of it is damaged");
    if (type === 0x504c5445) palette = content;
    else if (type === 0x74524e53) transparency = content;
    else if (type === 0x49444154) parts.push(content);
    else if (type === 0x49454e44) ended = true;
    else if ((type & 0x20000000) === 0) throw bad("it has a part that must be understood, and is not"); // An upper case first letter.
    start = end + 4;
  }
  if (color === PALETTE && (palette === null || palette.length === 0 || palette.length % 3 !== 0)) throw bad("its colors are missing");

  const bits = KINDS[color]!.samples * depth, rowBytes = (pixels: number): number => Math.ceil((pixels * bits) / 8);
  const passes = (interlaced ? PASSES : [[0, 0, 1, 1]] as const).map(([x, y, across, down]) => ({ x, y, across, down, cols: Math.ceil((width - x) / across), rows: Math.ceil((height - y) / down) }))
    .filter(({ cols, rows }) => cols > 0 && rows > 0);
  const size = passes.reduce((sum, { cols, rows }) => sum + rows * (1 + rowBytes(cols)), 0);
  let raw: Uint8Array;
  try {
    raw = inflateSync(parts.length === 1 ? parts[0]! : Buffer.concat(parts), { maxOutputLength: size }); // Whatever it claims, it gets no more room than this.
  } catch (cause) {
    throw new GhosttyError("InvalidValue", "this is not a PNG that can be read: its pixels are damaged, cut off, or too many", { cause });
  }
  if (raw.length !== size) throw bad("it has too few pixels");

  const into = new Uint32Array(new ArrayBuffer(width * height * 4)), toPixels = pixelReader(header, palette, transparency);
  let from = 0;
  for (const { x, y, across, down, cols, rows } of passes) {
    const length = rowBytes(cols);
    for (let row = 0; row < rows; row++, from += 1 + length) {
      unfilter(raw, from + 1, length, Math.max(1, bits >> 3), row === 0);
      toPixels(raw, from + 1, cols, into, (y + row * down) * width + x, across);
    }
  }
  return { width, height, data: new Uint8Array(into.buffer) };
}

/** Undoes what was done to a row to make it shorter: each byte was stored as the difference to its neighbors. */
function unfilter(raw: Uint8Array, start: number, length: number, step: number, first: boolean): void {
  const filter = raw[start - 1]!, end = start + length, above = start - 1 - length;
  if (filter > 4) throw bad("a row is damaged");
  if (filter === 0 || (filter === 2 && first)) return;
  if (filter === 1 || (filter === 4 && first)) { // With nothing above, the fourth is the same as the first.
    for (let i = start + step; i < end; i++) raw[i] = raw[i]! + raw[i - step]!;
  } else if (filter === 2) {
    for (let i = start, up = above; i < end; i++, up++) raw[i] = raw[i]! + raw[up]!;
  } else if (filter === 3) {
    for (let i = start, up = above; i < end; i++, up++) raw[i] = raw[i]! + (((i < start + step ? 0 : raw[i - step]!) + (first ? 0 : raw[up]!)) >> 1);
  } else {
    for (let i = start, up = above; i < start + step && i < end; i++, up++) raw[i] = raw[i]! + raw[up]!;
    for (let i = start + step, up = above + step; i < end; i++, up++) {
      const a = raw[i - step]!, b = raw[up]!, c = raw[up - step]!;
      const toA = Math.abs(b - c), toB = Math.abs(a - c), toC = Math.abs(a + b - 2 * c);
      raw[i] = raw[i]! + (toA <= toB && toA <= toC ? a : toB <= toC ? b : c);
    }
  }
}

/** Turns `cols` pixels from `at` into numbers with red in the lowest byte, and puts one in every `step`th place from `to`. */
type PixelReader = (raw: Uint8Array, at: number, cols: number, into: Uint32Array, to: number, step: number) => void;

function pixelReader({ depth, color }: PngHeader, palette: Uint8Array | null, transparency: Uint8Array | null): PixelReader {
  const wide = depth === 16, size = wide ? 2 : 1; // Of 16 bits, the first 8 are kept.
  if (color === RGBA) return (raw, at, cols, into, to, step) => {
    for (let i = 0; i < cols; i++, at += 4 * size, to += step) into[to] = raw[at]! | (raw[at + size]! << 8) | (raw[at + 2 * size]! << 16) | (raw[at + 3 * size]! << 24);
  };
  if (color === GRAY_ALPHA) return (raw, at, cols, into, to, step) => {
    for (let i = 0; i < cols; i++, at += 2 * size, to += step) into[to] = (raw[at]! * 0x010101) | (raw[at + size]! << 24);
  };
  /** The one color that is transparent, by its samples of 16 bits. */
  const clear = color !== PALETTE && transparency !== null && transparency.length >= (color === RGB ? 6 : 2) ? view(transparency) : null;
  if (color === RGB) {
    const [r, g, b] = clear === null ? [-1, -1, -1] : [clear.getUint16(0), clear.getUint16(2), clear.getUint16(4)];
    const sample = (raw: Uint8Array, at: number): number => (wide ? (raw[at]! << 8) | raw[at + 1]! : raw[at]!);
    return (raw, at, cols, into, to, step) => {
      for (let i = 0; i < cols; i++, at += 3 * size, to += step) {
        const isClear = clear !== null && sample(raw, at) === r && sample(raw, at + size) === g && sample(raw, at + 2 * size) === b;
        into[to] = raw[at]! | (raw[at + size]! << 8) | (raw[at + 2 * size]! << 16) | (isClear ? 0 : 0xff000000);
      }
    };
  }
  const clearGray = clear?.getUint16(0) ?? -1;
  if (wide) return (raw, at, cols, into, to, step) => {
    for (let i = 0; i < cols; i++, at += 2, to += step) into[to] = (raw[at]! * 0x010101) | (((raw[at]! << 8) | raw[at + 1]!) === clearGray ? 0 : 0xff000000);
  };
  // The rest have at most 256 different pixels, so they are looked up. A number without a color is black.
  const table = new Uint32Array(256).fill(0xff000000), most = (1 << depth) - 1;
  if (palette === null || color === GRAY) for (let i = 0; i <= most; i++) table[i] = (Math.round((i * 255) / most) * 0x010101) | (i === clearGray ? 0 : 0xff000000);
  else for (let i = 0; i * 3 < palette.length && i < 256; i++) table[i] = palette[i * 3]! | (palette[i * 3 + 1]! << 8) | (palette[i * 3 + 2]! << 16) | ((transparency?.[i] ?? 255) << 24);
  if (depth === 8) return (raw, at, cols, into, to, step) => {
    for (let i = 0; i < cols; i++, at++, to += step) into[to] = table[raw[at]!]!;
  };
  return (raw, at, cols, into, to, step) => {
    for (let i = 0, bit = 0; i < cols; i++, bit += depth, to += step) into[to] = table[(raw[at + (bit >> 3)]! >> (8 - depth - (bit & 7))) & most]!;
  };
}
