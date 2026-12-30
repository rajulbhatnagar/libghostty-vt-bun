// Images as the library has them, read in the slowest and plainest way: a terminal of its own, one call for each value, and
// a function for each part of the geometry. The package reads them in other ways, so a mistake there shows. The official
// WebAssembly file cannot do this, because it is built without images.
import { dlopen, toArrayBuffer, type Pointer } from "bun:ffi";
import * as c from "../src/generated.ts";
import type { GridRef, Terminal } from "../src/index.ts";
import { native } from "../src/library.ts";

const { ghostty_terminal_new, ghostty_terminal_free, ghostty_terminal_resize, ghostty_terminal_vt_write, ghostty_terminal_get, ghostty_render_state_new, ghostty_render_state_free, ghostty_render_state_update, ghostty_render_state_get } = c.FIRST;
const {
  ghostty_terminal_point_from_grid_ref, ghostty_render_state_image_iterator_new, ghostty_render_state_image_iterator_next, ghostty_render_state_image_get, ghostty_kitty_graphics_get, ghostty_kitty_graphics_image,
  ghostty_kitty_graphics_image_get, ghostty_kitty_graphics_animation_tick, ghostty_kitty_graphics_placement_iterator_new, ghostty_kitty_graphics_placement_next, ghostty_kitty_graphics_placement_get, ghostty_kitty_graphics_placement_rect,
} = c.SECOND;
const PAIR = { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" } as const, FREE = { args: ["ptr"], returns: "void" } as const;
const { symbols } = dlopen(native().path, {
  ghostty_terminal_new, ghostty_terminal_free, ghostty_terminal_resize, ghostty_terminal_vt_write, ghostty_terminal_get, ghostty_render_state_new, ghostty_render_state_free, ghostty_render_state_update, ghostty_render_state_get,
  ghostty_terminal_point_from_grid_ref, ghostty_render_state_image_iterator_new, ghostty_render_state_image_iterator_next, ghostty_render_state_image_get, ghostty_kitty_graphics_get, ghostty_kitty_graphics_image,
  ghostty_kitty_graphics_image_get, ghostty_kitty_graphics_animation_tick, ghostty_kitty_graphics_placement_iterator_new, ghostty_kitty_graphics_placement_next, ghostty_kitty_graphics_placement_get, ghostty_kitty_graphics_placement_rect,
  // Not bound, because one call gives all four.
  ghostty_kitty_graphics_placement_pixel_size: PAIR, ghostty_kitty_graphics_placement_grid_size: PAIR, ghostty_kitty_graphics_placement_viewport_pos: PAIR,
  ghostty_kitty_graphics_placement_source_rect: { args: ["ptr", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  ghostty_render_state_image_iterator_free: FREE, ghostty_kitty_graphics_placement_iterator_free: FREE,
});

const camel = (name: string): string => name.toLowerCase().replace(/_(.)/g, (_, next: string) => next.toUpperCase());
/** The names of an enum, by number. */
const named = (from: Readonly<Record<string, number>>): string[] => Object.keys(from).map(camel);
const LAYERS = named(c.ImageLayer), KINDS = named(c.RenderStateKittyPlacementKind), FORMATS = named(c.KittyImageFormat), PROTOCOLS = named(c.ImageProtocol);

type Plain = Record<string, unknown>;
export interface Images { drawn: Plain[]; stored: Plain[]; images: Plain[] }

function got(result: number): boolean {
  if (result === c.Result.NO_VALUE) return false;
  if (result !== c.Result.SUCCESS) throw new Error(`the library said ${result}`);
  return true;
}
const ok = (result: number): void => { if (!got(result)) throw new Error("no value"); };
const space = (): DataView<ArrayBuffer> => new DataView(new ArrayBuffer(64));
const bytesOf = (view: DataView<ArrayBuffer>, from = 0): Uint8Array<ArrayBuffer> => new Uint8Array(view.buffer, from);
const pointer = (view: DataView): Pointer => Number(view.getBigUint64(0, true)) as Pointer;
const created = (make: (out: Uint8Array) => number): Pointer => {
  const out = space();
  ok(make(bytesOf(out)));
  return pointer(out);
};
const address = (handle: Pointer): Uint8Array => {
  const at = space();
  at.setBigUint64(0, BigInt(handle), true);
  return bytesOf(at);
};

const SIGNED = new Set(["Z", "VIEWPORT_COL", "VIEWPORT_ROW"]), SIZES = new Set(["GENERATION", "IMAGE_GENERATION"]);
function values(get: (key: number, out: Uint8Array) => number, table: Readonly<Record<string, number>>, skip: readonly string[] = []): Plain {
  const all: Plain = {};
  for (const [name, key] of Object.entries(table)) {
    if (name === "INVALID" || skip.includes(name)) continue;
    const out = space();
    ok(get(key, bytesOf(out)));
    all[camel(name)] = SIZES.has(name) ? out.getBigUint64(0, true) : SIGNED.has(name) ? out.getInt32(0, true) : out.getUint32(0, true);
  }
  return all;
}
function pair(call: typeof symbols.ghostty_kitty_graphics_placement_pixel_size, handles: [Pointer, Pointer, Pointer], names: [string, string], signed = false): Plain | null {
  const a = space(), b = space();
  if (!got(call(...handles, bytesOf(a), bytesOf(b)))) return null;
  const read = (from: DataView): number => (signed ? from.getInt32(0, true) : from.getUint32(0, true));
  return { [names[0]]: read(a), [names[1]]: read(b) };
}

export class PlainTerminal {
  readonly #terminal = created((out) => symbols.ghostty_terminal_new(null, out, 20, 6));
  readonly #state = created((out) => symbols.ghostty_render_state_new(null, out));
  readonly #placed = created((out) => symbols.ghostty_render_state_image_iterator_new(null, out));
  readonly #stored = created((out) => symbols.ghostty_kitty_graphics_placement_iterator_new(null, out));

  resize(cols: number, rows: number, width: number, height: number): void { ok(symbols.ghostty_terminal_resize(this.#terminal, cols, rows, width, height)); }

  vtWrite(data: string): void {
    const text = new TextEncoder().encode(data), bytes = new Uint8Array(new ArrayBuffer(Math.max(1, text.length)));
    bytes.set(text);
    symbols.ghostty_terminal_vt_write(this.#terminal, bytes, text.length);
  }

  get #graphics(): Pointer { return created((out) => symbols.ghostty_terminal_get(this.#terminal, c.TerminalData.KITTY_GRAPHICS, out)); }

  tickAnimation(now: number): number | null {
    const next = space();
    return got(symbols.ghostty_kitty_graphics_animation_tick(this.#graphics, now, bytesOf(next))) ? Number(next.getBigUint64(0, true)) : null;
  }

  /** Everything about the images. `ids` are those to look for. */
  images(ids: readonly number[]): Images {
    const terminal = this.#terminal, graphics = this.#graphics, drawn: Plain[] = [], stored: Plain[] = [];
    ok(symbols.ghostty_render_state_update(this.#state, terminal));
    ok(symbols.ghostty_render_state_get(this.#state, c.RenderStateData.IMAGE_ITERATOR, address(this.#placed)));
    while (symbols.ghostty_render_state_image_iterator_next(this.#placed)) {
      const all = values((key, out) => symbols.ghostty_render_state_image_get(this.#placed, key, out), c.RenderStateImageData);
      drawn.push({ ...all, protocol: PROTOCOLS[all["protocol"] as number], layer: LAYERS[all["layer"] as number], kittyKind: KINDS[all["kittyKind"] as number] });
    }
    ok(symbols.ghostty_kitty_graphics_get(graphics, c.KittyGraphicsData.PLACEMENT_ITERATOR, address(this.#stored)));
    while (symbols.ghostty_kitty_graphics_placement_next(this.#stored)) {
      const all = values((key, out) => symbols.ghostty_kitty_graphics_placement_get(this.#stored, key, out), c.KittyGraphicsPlacementData);
      const image = symbols.ghostty_kitty_graphics_image(graphics, all["imageId"] as number) as Pointer, handles: [Pointer, Pointer, Pointer] = [this.#stored, image, terminal];
      const source = [space(), space(), space(), space()] as const, [x, y, width, height] = source, selection = space();
      ok(symbols.ghostty_kitty_graphics_placement_source_rect(this.#stored, image, bytesOf(x), bytesOf(y), bytesOf(width), bytesOf(height)));
      const corner = (at: number): Plain => {
        const ref = bytesOf(space()), out = space();
        ref.set(bytesOf(selection).subarray(at, at + c.GridRef.SIZE));
        ok(symbols.ghostty_terminal_point_from_grid_ref(terminal, ref, c.PointTag.SCREEN, bytesOf(out)));
        return { x: out.getUint16(c.PointCoordinate.x, true), y: out.getUint32(c.PointCoordinate.y, true) };
      };
      stored.push({
        ...all, isVirtual: all["isVirtual"] !== 0,
        renderInfo: {
          pixelSize: pair(symbols.ghostty_kitty_graphics_placement_pixel_size, handles, ["width", "height"]), gridSize: pair(symbols.ghostty_kitty_graphics_placement_grid_size, handles, ["cols", "rows"]),
          viewport: pair(symbols.ghostty_kitty_graphics_placement_viewport_pos, handles, ["col", "row"], true),
          sourceRect: { x: x.getUint32(0, true), y: y.getUint32(0, true), width: width.getUint32(0, true), height: height.getUint32(0, true) },
        },
        rect: got(symbols.ghostty_kitty_graphics_placement_rect(...handles, bytesOf(selection))) ? { start: corner(c.Selection.start), end: corner(c.Selection.end), rectangle: selection.getUint8(c.Selection.rectangle) !== 0 } : null,
      });
    }
    const images = ids.map((id) => symbols.ghostty_kitty_graphics_image(graphics, id) as Pointer | null).filter((image) => image !== null).map((image) => {
      const all = values((key, out) => symbols.ghostty_kitty_graphics_image_get(image, key, out), c.KittyGraphicsImageData, ["PIXELS"]), pixels = space();
      if (all["compression"] !== c.KittyImageCompression.NONE) throw new Error("the library says that its images are always unpacked");
      delete all["compression"];
      const has = got(symbols.ghostty_kitty_graphics_image_get(image, c.KittyGraphicsImageData.PIXELS, bytesOf(pixels)));
      return { ...all, format: FORMATS[all["format"] as number], data: has ? Buffer.from(new Uint8Array(toArrayBuffer(pointer(pixels), 0, Number(pixels.getBigUint64(c.String.len, true))))).toString("hex") : null };
    });
    return { drawn, stored, images };
  }

  close(): void {
    symbols.ghostty_kitty_graphics_placement_iterator_free(this.#stored);
    symbols.ghostty_render_state_image_iterator_free(this.#placed);
    symbols.ghostty_render_state_free(this.#state);
    symbols.ghostty_terminal_free(this.#terminal);
  }
}

/** The same from this package. `drawn` is `snapshot.imagePlacements`. */
export function packageImages(terminal: Terminal, drawn: readonly object[], ids: readonly number[]): Images {
  const corner = (ref: GridRef) => terminal.pointFromGridRef(ref, "screen");
  return {
    drawn: drawn.map((placement) => ({ ...placement })),
    stored: terminal.kittyGraphics.placements().map((placement) => ({
      ...placement, rect: placement.rect === null ? null : { start: corner(placement.rect.start), end: corner(placement.rect.end), rectangle: placement.rect.rectangle },
    })),
    images: ids.map((id) => terminal.kittyGraphics.image(id)).filter((image) => image !== null).map((image) => {
      const { id, number, width, height, format, expectedLen, generation } = image, data = image.data();
      return { id, number, width, height, format, expectedLen, generation, data: data === null ? null : Buffer.from(data).toString("hex") };
    }),
  };
}

/** Puts both in the same order, and numbers the generations by when they were first seen, because every terminal has its own. */
export function comparable({ drawn, stored, images }: Images, seen: Map<unknown, number>): Images {
  const key = (one: Plain): string => JSON.stringify(Object.entries(one).filter(([name]) => !/generation/i.test(name)).sort(([a], [b]) => (a < b ? -1 : 1)));
  const order = (all: Plain[]): Plain[] => all.map((one) => [key(one), one] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, one]) => one);
  const renumber = (one: Plain): Plain => {
    for (const name of ["generation", "imageGeneration"]) if (name in one) {
      if (!seen.has(one[name])) seen.set(one[name], seen.size);
      one[name] = seen.get(one[name]);
    }
    return one;
  };
  return { images: images.map(renumber), drawn: order(drawn).map(renumber), stored: order(stored) };
}
