import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { Boundary, GhosttyError, RenderState, snapshot, sys, Terminal, type ImagePlacement } from "../src/index.ts";
import { toRgba } from "../src/pixels.ts";
import { chunk, header, SIGNATURE, writePng } from "./png-writer.ts";
import * as c from "../src/generated.ts";
import { comparable, packageImages, PlainTerminal } from "./plain-images.ts";
import { WasmTerminal } from "./wasm.ts";

const base64 = (data: Uint8Array | string): string => Buffer.from(data).toString("base64");
/** One command of the Kitty graphics protocol. */
const kitty = (keys: string, data: Uint8Array | string = ""): string => `\x1b_G${keys}${data.length === 0 ? "" : `;${base64(data)}`}\x1b\\`;
const ramp = (length: number, from = 0): Uint8Array => Uint8Array.from({ length }, (_, i) => (from + i * 7) & 255);
const png = (width: number, height: number, from = 0): Buffer => writePng({ width, height, depth: 8, color: 6, sample: (x, y, channel) => (from + x * 5 + y * 11 + channel * 50) & 255 });
/** A character that shows part of a virtual placement: the image is in the text color, row and column in the marks. */
const PLACEHOLDER = "\u{10EEEE}", MARKS = ["\u0305", "\u030D", "\u030E", "\u0310", "\u0312"];

function open(cols = 20, rows = 6): Terminal {
  const terminal = new Terminal(cols, rows);
  terminal.resize(cols, rows, 10, 20);
  return terminal;
}
const code = (run: () => unknown): string => {
  try {
    run();
    return "no error";
  } catch (error) {
    return error instanceof GhosttyError ? error.code : `unexpected ${String(error)}`;
  }
};
const answersOf = (terminal: Terminal): string[] => {
  const answers: string[] = [];
  terminal.onPtyWrite((_, data) => { answers.push(new TextDecoder().decode(data).replaceAll("\x1b", "^")); });
  return answers;
};

afterEach(() => {
  sys.setPngDecoder(null);
  sys.setLogger(null);
});

// The lines that a terminal app of its own would write, which draws on a graphics card.
test("a frame of a native app", () => {
  sys.setPngDecoder(sys.decodePng);
  using terminal = open();
  using renderState = new RenderState();
  const textures = new Map<bigint, { width: number; height: number; rgba: Uint8Array }>();
  let uploads = 0, drawnLists = 0, seen = -1n;
  const drawn: string[] = [];
  const frame = (now: number): number | null => {
    const next = terminal.kittyGraphics.tickAnimation(now);
    const snapshot = renderState.update(terminal);
    drawn.length = 0;
    for (const placement of snapshot.imagePlacements) {
      if (!textures.has(placement.imageGeneration)) {
        const image = terminal.kittyGraphics.image(placement.imageId)!;
        textures.set(image.generation, { width: image.width, height: image.height, rgba: image.rgba()! });
        uploads++;
      }
      drawn.push(`${placement.imageId} at ${placement.viewportCol * 10 + placement.cellOffsetX},${placement.viewportRow * 20 + placement.cellOffsetY} from ${textures.get(placement.imageGeneration)!.rgba[0]}`);
    }
    if (snapshot.imagePlacementsGeneration !== seen) {
      seen = snapshot.imagePlacementsGeneration;
      drawnLists++;
      const used = new Set(snapshot.imagePlacements.map(({ imageGeneration }) => imageGeneration));
      for (const generation of textures.keys()) if (!used.has(generation)) textures.delete(generation);
    }
    snapshot.clean();
    return next;
  };
  expect(frame(0)).toBeNull();
  terminal.vtWrite(`text${kitty("a=T,f=100,i=1,X=3", png(12, 60, 90))}`);
  frame(1.5);
  frame(2.5);
  expect({ drawn, uploads, drawnLists }).toEqual({ drawn: ["1 at 43,0 from 90"], uploads: 1, drawnLists: 2 });
  terminal.vtWrite("\x1b[6;1H\n\n"); // Scrolls by two of its three rows: the same picture, elsewhere.
  frame(3);
  expect({ drawn, uploads }).toEqual({ drawn: ["1 at 43,-40 from 90"], uploads: 1 });
  terminal.vtWrite(`\x1b[H${kitty("a=T,f=32,s=1,v=1,i=1", ramp(4, 5))}${kitty("a=f,f=32,s=1,v=1,i=1,z=40", ramp(4, 77))}${kitty("a=a,i=1,s=3,v=1,r=1,z=40")}`);
  expect(frame(100)).toBe(140);
  expect(drawn).toEqual(["1 at 0,0 from 5"]);
  expect(frame(141)).toBe(181);
  expect({ drawn, uploads, textures: textures.size }).toEqual({ drawn: ["1 at 0,0 from 77"], uploads: 3, textures: 1 });
});

/** Made-up output about images, the same for both libraries. */
function madeUp(seed: number): { next: () => string; below: (most: number) => number } {
  const below = (most: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * most);
  };
  const maybe = (key: string, most: number, from = 0): string => (below(3) === 0 ? `,${key}=${from + below(most)}` : "");
  const id = (): number => 1 + below(5);
  const place = (): string => `${maybe("c", 6)}${maybe("r", 4)}${maybe("x", 6)}${maybe("y", 6)}${maybe("w", 8)}${maybe("h", 8)}${maybe("X", 12)}${maybe("Y", 25)}${maybe("p", 3, 1)}${below(3) === 0 ? `,z=${[-1073741825, -1, -5, 3, 1][below(5)]}` : ""}${maybe("C", 2)}`;
  const send = (action: string, extra = ""): string => {
    const width = 1 + below(14), height = 1 + below(30), kind = below(4), from = below(256);
    if (kind === 0) return kitty(`a=${action},f=100,${extra}`, png(width, height, from));
    const depth = kind === 1 ? 3 : 4, pixels = ramp(width * height * depth - (below(12) === 0 ? 1 : 0), from), keys = `a=${action},f=${depth * 8},s=${width},v=${height},${extra}`;
    if (kind === 2) return kitty(`${keys},o=z`, deflateSync(pixels));
    const half = Math.ceil(pixels.length / 6) * 3; // In two pieces, each of whole groups of base64.
    return `${kitty(`${keys},m=1`, pixels.subarray(0, half))}${kitty("m=0", pixels.subarray(half))}`;
  };
  const makers: (() => string)[] = [
    () => send("T", `i=${id()}${place()}`), () => send("T", `i=${id()}${place()}`), () => send("t", `i=${id()}`), () => send("T", `I=${id()}${place()}`),
    () => send("t", "").replace(",;", ";"), () => kitty(`a=p,i=${id()}${place()}`), () => kitty(`a=p,i=${id()}${place()}`),
    () => kitty(`a=p,U=1,i=${id()},c=${1 + below(5)},r=${1 + below(3)}`),
    () => { const image = id(), row = below(3); return `\x1b[38;5;${image}m${Array.from({ length: 1 + below(5) }, (_, x) => PLACEHOLDER + MARKS[row]! + MARKS[x]!).join("")}\x1b[39m`; },
    () => kitty(`a=p,i=${id()},p=9,P=${id()},Q=${1 + below(3)},H=${below(5) - 2},V=${below(5) - 2}`),
    () => kitty(`a=d,d=${"aAiIcCpPxXyYzZnN"[below(16)]},i=${id()},x=${1 + below(20)},y=${1 + below(6)}`),
    () => send("f", `i=${id()},z=${10 + below(90)}`), () => kitty(`a=a,i=${id()},s=${1 + below(3)},v=${1 + below(3)},r=1,z=${20 + below(50)}`), () => kitty(`a=a,i=${id()},c=${1 + below(3)}`),
    () => { const image = id(), frame = (): string => kitty(`a=f,f=32,s=1,v=1,i=${image},x=${below(3)},z=${20 + below(60)}`, ramp(4, below(256))); return `${send("T", `i=${image}${place()}`)}${frame()}${frame()}${kitty(`a=a,i=${image},s=3,v=1,r=1,z=30`)}`; },
    () => kitty(`a=c,i=${id()},r=${1 + below(2)},c=${1 + below(2)}`), () => send("q", `i=${id()}`),
    () => `\x1b[${1 + below(6)};${1 + below(20)}H`, () => `\x1b[${1 + below(6)};${1 + below(20)}H`, () => "line\r\n".repeat(1 + below(5)), () => "\x1b[2J", () => "\x1b[3J", () => `\x1b[${below(4)}L`, () => `\x1b[${below(4)}M`,
    () => (below(2) === 0 ? "\x1b[?1049h" : "\x1b[?1049l"), () => `\x1b[${1 + below(3)};${4 + below(3)}r`, () => (below(8) === 0 ? "\x1bc" : "x"), () => `\x1b_G${"abc=;,1".repeat(below(4))}\x1b\\`,
  ];
  return { below, next: () => makers[below(makers.length)]!() };
}

test("made-up images are what the library says one value at a time, after every step", () => {
  sys.setPngDecoder(sys.decodePng);
  const ids = [1, 2, 3, 4, 5, 2147483647, 2147483648];
  let drawn = 0, stored = 0, images = 0, ticks = 0, unchanged = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const ours = open(), theirs = new PlainTerminal(), state = new RenderState(), { next, below } = madeUp(seed), seen = [new Map<unknown, number>(), new Map<unknown, number>()] as const;
    theirs.resize(20, 6, 10, 20);
    let last = state.update(ours).imagePlacements, lastGeneration = 0n, now = 1000;
    for (let step = 0; step < 90; step++) {
      const what = below(12), output = next();
      if (what === 0) {
        const size = [15 + below(10), 4 + below(5), below(6) === 0 ? 0 : 7 + below(5), 14 + below(9)] as const;
        ours.resize(...size);
        theirs.resize(...size);
      } else {
        ours.vtWrite(output);
        theirs.vtWrite(output);
      }
      now += below(60);
      const tick = ours.kittyGraphics.tickAnimation(now);
      expect(tick).toBe(theirs.tickAnimation(now));
      const snapshot = state.update(ours), mine = packageImages(ours, snapshot.imagePlacements, ids);
      const [a, b] = [comparable(mine, seen[0]), comparable(theirs.images(ids), seen[1])];
      if (!Bun.deepEquals(a, b, true)) expect({ seed, step, output, ...a }).toEqual({ seed, step, output, ...b });
      // The list is the same one exactly when the number is, and then nothing in it changed.
      expect(snapshot.imagePlacements === last).toBe(snapshot.imagePlacementsGeneration === lastGeneration);
      if (snapshot.imagePlacements === last) unchanged++;
      last = snapshot.imagePlacements;
      lastGeneration = snapshot.imagePlacementsGeneration;
      drawn += a.drawn.length;
      stored += a.stored.length;
      images += a.images.length;
      if (tick !== null) ticks++;
    }
    state.close();
    ours.close();
    theirs.close();
  }
  console.log(`${100 * 90} steps: ${drawn} placements on screen, ${stored} stored, ${images} images, ${ticks} steps with an animation playing, no difference. The list was unchanged ${unchanged} times`);
  for (const count of [drawn, stored, images, ticks, unchanged]) expect(count).toBeGreaterThan(300);
}, 60_000);

test("the official WebAssembly file has no images, or this would compare with it", () => {
  const wasm = new WasmTerminal(20, 6);
  expect(() => wasm.number("KITTY_GRAPHICS")).toThrow(`the WebAssembly library said ${c.Result.UNSUPPORTED}`);
  wasm.close();
});

test("images are in the order to draw them", () => {
  using terminal = open();
  using state = new RenderState();
  for (const [id, z] of [[1, 5], [2, -1], [3, 0], [4, -1073741825], [5, -7], [6, 0]] as const) terminal.vtWrite(`\x1b[H${kitty(`a=T,f=32,s=1,v=1,i=${id},z=${z}`, ramp(4))}`);
  const { imagePlacements } = state.update(terminal);
  expect(imagePlacements.map(({ imageId, layer, z }) => [imageId, layer, z])).toEqual([
    [4, "belowBackground", -1073741825], [5, "belowText", -7], [2, "belowText", -1], [3, "aboveText", 0], [6, "aboveText", 0], [1, "aboveText", 5],
  ]);
  const layers = (...of: ImagePlacement["layer"][]): number[] => terminal.kittyGraphics.placements(of).map(({ imageId }) => imageId).sort();
  expect([layers("belowBackground"), layers("belowText"), layers("aboveText", "belowBackground"), layers(), terminal.kittyGraphics.placements().length]).toEqual([[4], [2, 5], [1, 3, 4, 6], [], 6]);
});

test("an image placed many times without a number keeps its order", () => {
  using terminal = open();
  using state = new RenderState();
  terminal.vtWrite(kitty("a=t,f=32,s=1,v=1,i=1", ramp(4)));
  const placed: string[] = [];
  for (let n = 0; n < 40; n++) {
    const row = n % 4, col = Math.floor(n / 4);
    terminal.vtWrite(`\x1b[${row + 1};${col + 1}H${kitty("a=p,i=1,c=5,r=3,C=1")}`);
    placed.push(`${row},${String(col).padStart(2, "0")}`);
    expect(state.update(terminal).imagePlacements.map(({ viewportRow, viewportCol }) => `${viewportRow},${String(viewportCol).padStart(2, "0")}`)).toEqual([...placed].sort());
  }
});

test("the pixels are a copy, and turn into red, green, blue, and alpha", () => {
  using terminal = open();
  terminal.vtWrite(kitty("a=t,f=24,s=2,v=1,i=1,I=0", ramp(6, 1)) + kitty("a=t,f=32,s=1,v=2,i=2", ramp(8, 1)));
  const rgb = terminal.kittyGraphics.image(1)!, rgba = terminal.kittyGraphics.image(2)!;
  expect([rgb.format, rgb.expectedLen, [...rgb.data()!], [...rgb.rgba()!]]).toEqual(["rgb", 6, [1, 8, 15, 22, 29, 36], [1, 8, 15, 255, 22, 29, 36, 255]]);
  expect([rgba.format, [...rgba.rgba()!]]).toEqual(["rgba", [...ramp(8, 1)]]);
  const mine = rgba.data()!;
  mine.fill(0);
  expect([...rgba.data()!]).toEqual([...ramp(8, 1)]);
  terminal.vtWrite("\x1bc".repeat(3));
  expect([...rgb.id.toString(), mine.length]).toEqual(["1", 8]);
  const into = new Uint32Array(2), from = Uint8Array.from([200, 3, 255, 128]); // No program can send these two, but the library has them.
  toRgba.grayAlpha(from, into);
  expect([...new Uint8Array(into.buffer)]).toEqual([200, 200, 200, 3, 255, 255, 255, 128]);
  toRgba.gray(from.subarray(1, 3), into);
  expect([...new Uint8Array(into.buffer)]).toEqual([3, 3, 3, 255, 255, 255, 255, 255]);
});

test("an image that was replaced, removed, or belongs to the other screen gives no pixels", () => {
  using terminal = open();
  const send = kitty("a=T,f=32,s=1,v=1,i=1", ramp(4)), { kittyGraphics } = terminal;
  const after = (output: string): string => {
    terminal.vtWrite(`\x1bc${send}`);
    const image = kittyGraphics.image(1)!;
    expect(image.data()!.length).toBe(4);
    terminal.vtWrite(output);
    return code(() => image.data());
  };
  expect([after("text\r\n".repeat(50)), after("\x1b[1;1Hx"), after(send), after(kitty("a=d,d=I,i=1")), after("\x1bc"), after("\x1b[?1049h"), after("\x1b[?1049h\x1b[?1049l")])
    .toEqual(["no error", "no error", "Stale", "Stale", "Stale", "Stale", "no error"]);
  const kept = kittyGraphics.image(1)!;
  terminal.kittyImageStorageLimit = 0;
  expect([code(() => kept.rgba()), kittyGraphics.image(1), kittyGraphics.placements().length]).toEqual(["Stale", null, 0]);
  terminal.close();
  expect([code(() => kept.data()), code(() => kittyGraphics.image(1)), code(() => kittyGraphics.generation), code(() => kittyGraphics.placements()), code(() => kittyGraphics.tickAnimation(0)), code(() => terminal.kittyGraphics), kept.width]).toEqual([...Array(6).fill("Closed"), 1]);
});

test("references and selections stay good when an animation moves on", () => {
  using terminal = open();
  terminal.vtWrite(`\x1b[2;3H${kitty("a=T,f=32,s=30,v=30,i=1,z=-1", ramp(3600))}${kitty("a=f,f=32,s=1,v=1,i=1,z=40", ramp(4, 9))}${kitty("a=a,i=1,s=3,r=1,z=40")}`);
  const { rect } = terminal.kittyGraphics.placements()[0]!, before = terminal.kittyGraphics.image(1)!;
  terminal.kittyGraphics.tickAnimation(0);
  terminal.kittyGraphics.tickAnimation(50);
  expect([rect!.contains({ space: "active", x: 4, y: 2 }), rect!.contains({ space: "active", x: 5, y: 2 }), rect!.rectangle, code(() => before.data())]).toEqual([true, false, true, "Stale"]);
  terminal.vtWrite("x");
  expect(code(() => rect!.start)).toBe("Stale");
});

test("a cell size is needed to draw", () => {
  using terminal = new Terminal(20, 6);
  using state = new RenderState();
  terminal.vtWrite(kitty("a=T,f=32,s=1,v=1,i=1", ramp(4)));
  expect(state.update(terminal).imagePlacements).toEqual([]);
  terminal.resize(20, 6, 10, 20);
  expect(state.update(terminal).imagePlacements.length).toBe(1);
});

test("images in the rows above and below the screen come with those rows", () => {
  using terminal = open();
  using state = new RenderState();
  terminal.scrollbackMaxBytes = 1_000_000;
  terminal.vtWrite(kitty("a=T,f=32,s=1,v=1,i=1", ramp(4)) + "\r\n".repeat(8) + kitty("a=T,f=32,s=1,v=1,i=2", ramp(4)));
  const seen = (): (number | undefined)[][] => {
    const { imagePlacements, rows } = state.update(terminal);
    return imagePlacements.map(({ imageId, viewportRow }) => [imageId, viewportRow, rows.find(({ y }) => y === viewportRow)?.y]);
  };
  expect(seen()).toEqual([[2, 5, 5]]);
  state.overscan = { above: 3, below: 1 };
  expect(seen()).toEqual([[1, -3, -3], [2, 5, 5]]);
  terminal.scrollViewport("top");
  state.overscan = { above: 0, below: 3 };
  expect(seen()).toEqual([[1, 0, 0], [2, 8, 8]]);
});

test("images stay in their rows when overscan moves from one side to the other", () => {
  for (const [before, after] of [[{ above: 1, below: 0 }, { above: 0, below: 1 }], [{ above: 0, below: 1 }, { above: 1, below: 0 }], [{ above: 2, below: 1 }, { above: 1, below: 2 }]] as const) {
    using terminal = open();
    using state = new RenderState();
    const cell = `\x1b[38;5;1m${PLACEHOLDER}${MARKS[0]}${MARKS[0]}\x1b[39m`;
    terminal.vtWrite(`${kitty("a=T,U=1,f=32,s=1,v=1,i=1,c=1,r=1", ramp(4))}\r\n${cell}`);
    state.overscan = before;
    state.update(terminal).clean();
    state.overscan = after;
    state.update(terminal).clean();
    terminal.vtWrite(`\x1b[H${cell}`);
    expect(state.update(terminal).imagePlacements.map(({ viewportRow }) => viewportRow)).toEqual([0, 1]);
  }
});

test("the limit for every kind of APC sequence sets the one for images too", () => {
  using terminal = open();
  const sent = (): boolean => { terminal.vtWrite(`\x1b_Ga=d\x1b\\${kitty("a=T,f=32,s=1,v=1,i=1", ramp(4))}`); return terminal.kittyGraphics.image(1) !== null; };
  terminal.kittyApcMaxBytes = 1_000_000;
  terminal.apcMaxBytes = 5;
  expect([terminal.apcMaxBytes, terminal.kittyApcMaxBytes, sent()]).toEqual([5, 5, false]);
  terminal.kittyApcMaxBytes = null;
  expect([terminal.apcMaxBytes, terminal.kittyApcMaxBytes, sent()]).toEqual([5, null, true]);
  terminal.kittyApcMaxBytes = 5;
  terminal.apcMaxBytes = null;
  expect([terminal.apcMaxBytes, terminal.kittyApcMaxBytes]).toEqual([null, null]);
});

test("a PNG is read while writing up to a boundary, and compressing keeps images", () => {
  using terminal = open();
  sys.setPngDecoder((data) => { expect(code(() => terminal.vtWrite("x"))).toBe("InCallback"); return sys.decodePng(data); });
  const output = Buffer.from(`${kitty("a=T,f=100,i=1", png(3, 2))}after`);
  expect(terminal.vtWriteUntil(output, Boundary.APC_END)?.consumed).toBe(output.length - "\\after".length); // It ends with ESC.
  const image = terminal.kittyGraphics.image(1)!, before = image.rgba();
  terminal.compress("full");
  expect([image.width, image.rgba()]).toEqual([3, before]);
  expect(terminal.memoryUsage.primary.imageBytes).toBeGreaterThanOrEqual(24);
});

test("a row says whether it has placeholders", () => {
  using terminal = open();
  terminal.vtWrite(`plain\r\n${PLACEHOLDER}${MARKS[0]}${MARKS[0]}`);
  expect([0, 1].map((y) => terminal.gridRef({ space: "active", x: 0, y }).row.hasKittyVirtualPlaceholder)).toEqual([false, true]);
});

test("the number of a list is never the number of another", () => {
  using one = open();
  using two = open();
  using state = new RenderState();
  using other = new RenderState();
  one.vtWrite(kitty("a=T,f=32,s=1,v=1,i=1", ramp(4)));
  two.vtWrite(kitty("a=T,f=32,s=1,v=1,i=2", ramp(4)));
  const lists = new Map<bigint, string>();
  for (let i = 0; i < 40; i++) {
    const { imagePlacements, imagePlacementsGeneration } = (i % 3 === 0 ? other : state).update(i % 2 === 0 ? one : two), list = JSON.stringify(imagePlacements.map(({ imageId, viewportCol }) => [imageId, viewportCol]));
    expect(imagePlacements.length).toBe(1);
    expect(imagePlacements[0]!.imageId).toBe(i % 2 === 0 ? 1 : 2);
    expect(lists.get(imagePlacementsGeneration) ?? list).toBe(list);
    lists.set(imagePlacementsGeneration, list);
    if (i % 5 === 0) one.vtWrite(`\x1b[1;${i + 1}H${kitty("a=T,f=32,s=1,v=1,i=1", ramp(4))}`);
  }
});

test("the settings start safe, and can be read back", () => {
  using terminal = open();
  const all = () => [terminal.kittyImageStorageLimit, terminal.kittyApcMaxBytes, terminal.isKittyImageFromFileAllowed, terminal.kittyImageTempFileDir, terminal.isKittyImageFromSharedMemAllowed];
  expect(all()).toEqual([10_000_000, null, false, null, false]);
  terminal.kittyImageStorageLimit = 50;
  terminal.kittyApcMaxBytes = 100;
  terminal.isKittyImageFromFileAllowed = true;
  terminal.kittyImageTempFileDir = tmpdir();
  terminal.isKittyImageFromSharedMemAllowed = true;
  const changed = [50, 100, true, tmpdir(), true];
  expect(all()).toEqual(changed);
  terminal.vtWrite("\x1b[?1049h"); // The other screen has them too.
  expect(all()).toEqual(changed);
  terminal.reset();
  expect(all()).toEqual(changed);
  terminal.vtWrite(kitty("a=t,f=32,s=3,v=4,i=1", ramp(48)) + kitty("a=t,f=32,s=3,v=5,i=2", ramp(60)) + kitty("a=t,f=32,s=1,v=1,i=3", ramp(4)));
  expect([1, 2, 3].map((id) => terminal.kittyGraphics.image(id) !== null)).toEqual([false, false, true]); // The third made the first leave, and the second never fitted.
  terminal.isKittyImageFromFileAllowed = false;
  terminal.kittyImageTempFileDir = null;
  terminal.isKittyImageFromSharedMemAllowed = false;
  terminal.kittyApcMaxBytes = null;
  expect(all()).toEqual([50, null, false, null, false]);
  terminal.vtWrite("\x1b[?1049l");
  terminal.kittyApcMaxBytes = 5;
  terminal.vtWrite(kitty("a=t,f=32,s=1,v=1,i=5", ramp(4)));
  expect(terminal.kittyGraphics.image(5)).toBeNull();
});

test("a file is read only when that is allowed", () => {
  const folder = mkdtempSync(join(tmpdir(), "libghostty-vt-bun-images-")), file = join(folder, "picture"), temporary = join(folder, "tty-graphics-protocol-1"), unmarked = join(folder, "other");
  try {
    for (const path of [file, temporary, unmarked]) writeFileSync(path, ramp(4, 9));
    mkdirSync(join(folder, "folder"));
    using terminal = open();
    const answers = answersOf(terminal);
    const ask = (medium: string, path: string): string => {
      answers.length = 0;
      terminal.vtWrite(kitty(`a=t,f=32,s=1,v=1,i=1,t=${medium}`, path));
      return answers.join().replace(/^.*;|\^\\$/g, "");
    };
    expect([ask("f", file), ask("t", temporary), ask("s", "nothing")]).toEqual(Array(3).fill("EINVAL: unsupported medium"));
    expect(existsSync(temporary)).toBe(true);
    terminal.isKittyImageFromFileAllowed = true;
    expect([ask("f", file), [...terminal.kittyGraphics.image(1)!.data()!]]).toEqual(["OK", [...ramp(4, 9)]]);
    expect([ask("f", join(folder, "missing")), ask("f", join(folder, "folder")), ask("t", temporary)]).toEqual(["EINVAL: invalid data", "EINVAL: invalid data", "EINVAL: unsupported medium"]);
    terminal.kittyImageTempFileDir = folder;
    expect([ask("t", temporary), existsSync(temporary), ask("t", unmarked), existsSync(unmarked)]).toEqual(["OK", false, "EINVAL: temporary file not named correctly", true]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a snapshot brings the images, their number, and their size", () => {
  using terminal = open();
  terminal.vtWrite(kitty("a=T,f=32,s=2,v=2,i=1", ramp(16)) + kitty("a=T,f=24,s=2,v=1,i=2", ramp(6)) + kitty("a=T,f=32,s=1,v=1,i=3", ramp(4)));
  const bytes = terminal.encodeSnapshot(), pixels = (from: Terminal) => [1, 2, 3].map((id) => { const data = from.kittyGraphics.image(id)?.data(); return data == null ? data : [...data]; });
  using loading = new snapshot.Decoder(bytes).ready();
  using loaded = loading.terminal;
  using state = new RenderState();
  expect([loading.kittyImagesPrimary, loading.kittyImagesAlternate, loading.kittyPendingBytesPrimary, loading.kittyPendingBytesAlternate]).toEqual([3, null, 26, null]);
  const early = loaded.kittyGraphics.image(1)!;
  expect([early.expectedLen, early.data(), early.rgba(), state.update(loaded).imagePlacements.length]).toEqual([16, null, null, 0]);
  let arrived = 0;
  for (let progress; (progress = loading.next()) !== null;) if (progress.kind === "image") arrived += progress.bytes;
  expect([arrived, [...early.data()!], pixels(loaded), state.update(loaded).imagePlacements.length]).toEqual([26, [...ramp(16)], pixels(terminal), 3]);

  const decoder = new snapshot.Decoder(bytes);
  expect(decoder.kittyImageStorageLimit).toBe(10_000_000);
  decoder.kittyImageStorageLimit = 10;
  using small = decoder.decode();
  expect([small.kittyImageStorageLimit, pixels(small)]).toEqual([10, [undefined, [...ramp(6)], [...ramp(4)]]]);
  terminal.vtWrite("\x1b[?1049h" + kitty("a=T,f=32,s=1,v=1,i=1", ramp(4)));
  using other = new snapshot.Decoder(terminal.encodeSnapshot()).ready();
  expect([other.kittyImagesAlternate, other.kittyPendingBytesAlternate]).toEqual([1, 4]);
  other.terminal.close();
});

test("a PNG is read by the decoder that is set, for every terminal", () => {
  using terminal = open();
  using second = open();
  const answers = answersOf(terminal), send = kitty("a=T,f=100,i=1", png(3, 2, 40)), asked: Uint8Array[] = [];
  const give = (decoder: unknown): string => {
    answers.length = 0;
    sys.setPngDecoder(decoder as sys.PngDecoder);
    terminal.vtWrite(send);
    return answers[0]!.replace(/^.*;|\^\\$/g, "");
  };
  terminal.vtWrite(send);
  expect(answers).toEqual([expect.stringMatching(/^\^_Gi=1;EINVAL/)]);
  expect(give(sys.decodePng)).toBe("OK");
  second.vtWrite(send);
  expect(second.kittyGraphics.image(1)!.data()).toEqual(sys.decodePng(png(3, 2, 40)).data as Uint8Array<ArrayBuffer>);
  expect(give((data: Uint8Array) => { asked.push(data); return { width: 1, height: 2, data: new Uint8ClampedArray(8).fill(7) }; })).toBe("OK"); // Smaller, and that is its choice.
  expect([asked.length, Buffer.from(asked[0]!).equals(png(3, 2, 40)), terminal.kittyGraphics.image(1)!.height, [...terminal.kittyGraphics.image(1)!.data()!]]).toEqual([1, true, 2, Array(8).fill(7)]);
  const four = new Uint8Array(4);
  const wrong: unknown[] = [
    () => null, () => undefined, () => 5, () => ({}), () => { throw new Error("no"); }, () => { throw null; }, async () => ({ width: 1, height: 1, data: four }), async () => { throw new Error("no"); },
    () => ({ width: 1, height: 1, data: new Uint8Array(3) }), () => ({ width: 1, height: 1, data: new Uint8Array(5) }), () => ({ width: 0, height: 0, data: new Uint8Array(0) }), () => ({ width: 1, height: 1, data: [1, 2, 3, 4] }),
    () => ({ width: 0.5, height: 2, data: four }), () => ({ width: 2 ** 33, height: 1, data: four }), () => ({ width: "1", height: 1, data: four }), () => ({ width: -1, height: -1, data: four }),
    () => ({ width: 1, height: 1, data: Object.defineProperty(new Uint8Array(3), "length", { value: 4 }) }), () => ({ width: 10_001, height: 1, data: new Uint8Array(40_004) }),
    () => { const data = new Uint8Array(4); structuredClone(data, { transfer: [data.buffer] }); return { width: 1, height: 1, data }; },
    () => ({ get width() { throw new Error("no"); } }), () => { throw Object.defineProperty(new Error("no"), "message", { value: Symbol("no") }); },
  ];
  for (const decoder of wrong) expect([String(decoder), give(decoder)]).toEqual([String(decoder), expect.stringMatching(/^EINVAL/)]);
  expect(give(sys.decodePng)).toBe("OK");
  expect([code(() => sys.setPngDecoder(5 as never)), code(() => sys.setLogger("stdout" as never)), code(() => sys.setLogger(undefined as never))]).toEqual(Array(3).fill("InvalidValue"));
});

test("a PNG that is too large is refused before anything is read of it", () => {
  using terminal = open();
  const answers = answersOf(terminal);
  let calls = 0;
  sys.setPngDecoder((data) => { calls++; return sys.decodePng(data); });
  terminal.kittyImageStorageLimit = 100 * 100 * 4;
  const image = (width: number, height: number, bytes = (1 + width * 4) * height): Buffer => Buffer.concat([SIGNATURE, header(width, height, 8, 6), chunk("IDAT", deflateSync(Buffer.alloc(bytes))), chunk("IEND", Buffer.alloc(0))]);
  for (const large of [image(10_000, 10_000, 5), image(101, 100, 5), image(0xffffffff, 1, 5), Buffer.concat([image(1, 1).subarray(0, 33), Buffer.alloc(3_000_000)])]) terminal.vtWrite(kitty("a=t,f=100,i=1", large));
  expect([calls, answers.length, terminal.kittyGraphics.image(1)]).toEqual([0, 4, null]);
  terminal.vtWrite(kitty("a=t,f=100,i=1", image(100, 100)));
  expect([calls, terminal.kittyGraphics.image(1)?.expectedLen]).toEqual([1, 40_000]);
  // A small picture may have much else with it, such as the other pictures of an animation.
  terminal.kittyImageStorageLimit = 1_000_000;
  terminal.vtWrite(kitty("a=t,f=100,i=2", Buffer.concat([image(1, 1).subarray(0, 33), chunk("tEXt", Buffer.alloc(2_500_000, "a")), image(1, 1).subarray(33)])));
  expect([calls, terminal.kittyGraphics.image(2)?.width]).toEqual([2, 1]);
});

test("a decoder may use other terminals, but not change its own", () => {
  using terminal = open();
  using other = open();
  const results: string[] = [], send = kitty("a=T,f=100,i=1", png(2, 2));
  let depth = 0, ref: ReturnType<Terminal["gridRef"]>;
  sys.setPngDecoder((data) => {
    results.push(code(() => terminal.vtWrite("x")), code(() => terminal.close()), code(() => terminal.kittyGraphics.tickAnimation(1)), code(() => terminal.kittyGraphics.placements()), code(() => sys.setPngDecoder(sys.decodePng)));
    ref = terminal.gridRef({ space: "active", x: 0, y: 0 });
    if (depth++ === 0) other.vtWrite(send);
    return sys.decodePng(data);
  });
  terminal.vtWrite(`a${send}`);
  expect(results).toEqual(["InCallback", "InCallback", "InCallback", "no error", "no error"]);
  expect([terminal, other].map((each) => each.kittyGraphics.image(1)?.width)).toEqual([2, 2]);
  expect(code(() => ref.text)).toBe("Stale");
});

test("messages of the library reach the logger after the call", async () => {
  using terminal = open();
  const messages: string[] = [], bad = kitty("a=T,f=32,s=5,v=5,i=1", ramp(4));
  let inside = false;
  sys.setLogger((level, scope, message) => { messages.push(`${level} ${scope} ${inside} ${message}`); terminal.vtWrite("a"); });
  inside = true;
  terminal.vtWrite(bad);
  terminal.kittyImageStorageLimit = 5;
  inside = false;
  expect(messages).toEqual([]);
  await Bun.sleep(1);
  expect(messages.length).toBeGreaterThan(0);
  expect(messages.every((message) => /^(warning|info) \w* false ./.test(message))).toBe(true);
  messages.length = 0;
  terminal.vtWrite(bad.repeat(5000)); // An untrusted program can cause any number.
  await Bun.sleep(1);
  expect(messages.length).toBe(1001);
  expect(messages.at(-1)).toMatch(/^warning libghostty-vt-bun false \d+ more messages were left out$/);
  terminal.vtWrite(bad);
  sys.setLogger(null);
  messages.length = 0;
  await Bun.sleep(1);
  expect(messages).toEqual([]);
});
