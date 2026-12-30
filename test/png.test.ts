import { expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { GhosttyError, sys } from "../src/index.ts";
import { chunk, header, SIGNATURE, writePng } from "./png-writer.ts";

const KINDS = [[0, 1], [0, 2], [0, 4], [0, 8], [0, 16], [2, 8], [2, 16], [3, 1], [3, 2], [3, 4], [3, 8], [4, 8], [4, 16], [6, 8], [6, 16]] as const;
const colors = Buffer.from(Array.from({ length: 768 }, (_, i) => (i * 37 + 11) & 255)), alphas = Buffer.from([0, 128, 7]);

test.each(KINDS)("color type %i with %i bits, in every size, order, and filter", (color, depth) => {
  let checked = 0;
  for (const interlaced of [false, true]) for (const [width, height] of [[1, 1], [2, 3], [5, 5], [8, 8], [9, 17], [33, 7]] as const) for (const filter of [0, 1, 2, 3, 4, undefined]) for (const clear of [false, true]) {
    const most = 2 ** depth - 1, sample = (x: number, y: number, channel: number): number => (x * 7919 + y * 104729 + channel * 31 + ((x * y) << 5)) % (most + 1);
    const key = [0, 1, 2].map((channel) => sample(0, 0, channel)), sixteen = (values: number[]): Buffer => Buffer.from(values.flatMap((value) => [value >> 8, value & 255]));
    const before = color === 3 ? [chunk("PLTE", colors.subarray(0, 3 * (most + 1)))] : [];
    if (clear && color === 3) before.push(chunk("tRNS", alphas.subarray(0, Math.min(3, most + 1))));
    if (clear && (color === 0 || color === 2)) before.push(chunk("tRNS", sixteen(color === 0 ? key.slice(0, 1) : key)));
    const image = sys.decodePng(writePng({ width, height, depth, color, interlaced, before, sample, ...(filter === undefined ? {} : { filter }) }));
    const eight = (value: number): number => (depth === 16 ? value >> 8 : Math.round((value * 255) / most));
    const wanted: number[] = [];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const [a, b, c, d] = [0, 1, 2, 3].map((channel) => sample(x, y, channel)) as [number, number, number, number];
      if (color === 3) wanted.push(...colors.subarray(a * 3, a * 3 + 3), clear ? alphas[a] ?? 255 : 255);
      else if (color === 0) wanted.push(eight(a), eight(a), eight(a), clear && a === key[0] ? 0 : 255);
      else if (color === 2) wanted.push(eight(a), eight(b), eight(c), clear && a === key[0] && b === key[1] && c === key[2] ? 0 : 255);
      else if (color === 4) wanted.push(eight(a), eight(a), eight(a), eight(b));
      else wanted.push(eight(a), eight(b), eight(c), eight(d));
    }
    expect({ width: image.width, height: image.height, data: Buffer.from(image.data).toString("hex") }).toEqual({ width, height, data: Buffer.from(wanted).toString("hex") });
    checked++;
  }
  expect(checked).toBe(144);
});

const refused = (data: Uint8Array): string => {
  try {
    sys.decodePng(data);
    return "read";
  } catch (error) {
    return error instanceof GhosttyError ? error.code : `unexpected ${String(error)}`;
  }
};
const good = writePng({ width: 9, height: 6, depth: 8, color: 6, sample: (x, y, channel) => (x * y * 9 + channel) & 255 });
const end = chunk("IEND", Buffer.alloc(0)), pixels = (bytes: number): Buffer => chunk("IDAT", deflateSync(Buffer.alloc(bytes)));

test("a PNG that is cut off anywhere is refused", () => {
  for (let length = 0; length < good.length; length++) expect(refused(good.subarray(0, length))).toBe("InvalidValue");
  expect(refused(good)).toBe("read");
});

test("a PNG with any bit changed is refused, or read all the same", () => {
  let read = 0;
  for (let i = 0; i < good.length * 8; i++) {
    const damaged = Buffer.from(good);
    damaged[i >> 3]! ^= 1 << (i & 7);
    const result = refused(damaged);
    if (result === "read") read++;
    else expect(result).toBe("InvalidValue");
  }
  expect(read).toBe(0);
});

test.each([
  ["nothing", Buffer.alloc(0)],
  ["another kind of file", Buffer.from("GIF89a".padEnd(100, "."))],
  ["no size", Buffer.concat([SIGNATURE, end, end, end])],
  ["a width of 0", Buffer.concat([SIGNATURE, header(0, 5, 8, 6), pixels(5), end])],
  ["a size of two billion", Buffer.concat([SIGNATURE, header(0x7fffffff, 0x7fffffff, 8, 6), pixels(5), end])],
  ["a kind that does not exist", Buffer.concat([SIGNATURE, header(1, 1, 3, 6), pixels(5), end])],
  ["no palette", Buffer.concat([SIGNATURE, header(1, 1, 8, 3), pixels(2), end])],
  ["no pixels", Buffer.concat([SIGNATURE, header(1, 1, 8, 6), end])],
  ["too few pixels", Buffer.concat([SIGNATURE, header(9, 9, 8, 6), pixels(5), end])],
  ["one byte too many", Buffer.concat([SIGNATURE, header(1, 1, 8, 6), pixels(6), end])],
  ["a filter that does not exist", Buffer.concat([SIGNATURE, header(1, 1, 8, 6), chunk("IDAT", deflateSync(Buffer.from([9, 1, 2, 3, 4]))), end])],
  ["a chunk longer than the file", Buffer.concat([SIGNATURE, header(1, 1, 8, 6), Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0])])],
  ["an unknown part that matters", Buffer.concat([SIGNATURE, header(1, 1, 8, 6), chunk("ABCD", Buffer.alloc(3)), pixels(5), end])],
])("a PNG with %s is refused", (_, data) => {
  expect(refused(data)).toBe("InvalidValue");
});

test("a tiny PNG that unpacks to 300 MB takes no memory", () => {
  const bomb = Buffer.concat([SIGNATURE, header(100, 100, 8, 6), chunk("IDAT", deflateSync(Buffer.alloc(300_000_000))), end]);
  Bun.gc(true);
  const before = process.memoryUsage.rss();
  expect(refused(bomb)).toBe("InvalidValue");
  expect(process.memoryUsage.rss() - before).toBeLessThan(50_000_000);
});

test("parts that do not matter are skipped", () => {
  const at = SIGNATURE.length + 25, extra = Buffer.concat([good.subarray(0, at), chunk("tEXt", Buffer.from("a\0b")), good.subarray(at), Buffer.from("more after the end")]);
  expect(sys.decodePng(extra)).toEqual(sys.decodePng(good));
});
