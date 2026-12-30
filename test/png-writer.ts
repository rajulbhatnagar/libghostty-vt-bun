// Writes PNG images of every kind, by the book and with nothing of the package, so that a mistake in its reader shows.
import { deflateSync } from "node:zlib";

export function chunk(type: string, data: Uint8Array): Buffer {
  const all = Buffer.alloc(12 + data.length);
  all.writeUInt32BE(data.length, 0);
  all.write(type, 4, "latin1");
  all.set(data, 8);
  all.writeUInt32BE(Bun.hash.crc32(all.subarray(4, 8 + data.length)), 8 + data.length);
  return all;
}

export const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function header(width: number, height: number, depth: number, color: number, interlaced = false): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data.set([depth, color, 0, 0, interlaced ? 1 : 0], 8);
  return chunk("IHDR", data);
}

export interface PngOptions {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly color: number;
  readonly interlaced?: boolean;
  /** Chunks before the pixels, such as the palette. */
  readonly before?: readonly Buffer[];
  /** One sample, as large as `depth` allows. */
  readonly sample: (x: number, y: number, channel: number) => number;
  /** From 0 to 4, or a new one for each row. */
  readonly filter?: number;
}

export function writePng({ width, height, depth, color, interlaced = false, before = [], sample, filter }: PngOptions): Buffer {
  const channels = [1, 0, 3, 1, 2, 0, 4][color]!, step = Math.max(1, (channels * depth) >> 3);
  const lines: Buffer[] = [];
  const passes = interlaced ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  for (const [left, top, across, down] of passes as [number, number, number, number][]) {
    let above: Buffer | null = null;
    for (let y = top; y < height; y += down) {
      let text = "";
      for (let x = left; x < width; x += across) for (let channel = 0; channel < channels; channel++) text += sample(x, y, channel).toString(2).padStart(depth, "0");
      if (text === "") break;
      const plain = Buffer.from((text.padEnd(Math.ceil(text.length / 8) * 8, "0").match(/.{8}/g) ?? []).map((bits) => parseInt(bits, 2)));
      const type = filter ?? lines.length % 5, line = Buffer.alloc(plain.length + 1);
      line[0] = type;
      plain.forEach((byte, i) => {
        const a = i < step ? 0 : plain[i - step]!, b = above?.[i] ?? 0, c = i < step ? 0 : above?.[i - step] ?? 0;
        const p = a + b - c, near = [a, b, c].reduce((best, next) => (Math.abs(p - next) < Math.abs(p - best) ? next : best));
        line[i + 1] = byte - [0, a, b, (a + b) >> 1, near][type]!;
      });
      lines.push(line);
      above = plain;
    }
  }
  const packed = deflateSync(Buffer.concat(lines)), half = packed.length >> 1;
  return Buffer.concat([SIGNATURE, header(width, height, depth, color, interlaced), ...before, chunk("IDAT", packed.subarray(0, half)), chunk("IDAT", packed.subarray(half)), chunk("IEND", Buffer.alloc(0))]);
}
