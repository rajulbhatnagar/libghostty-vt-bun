// The images that programs send with the Kitty graphics protocol: their pixels, and what is stored of them.
import { toArrayBuffer, type Pointer } from "bun:ffi";
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { layerMask, type ImageLayer } from "./images.ts";
import { native, slot, takeHandle } from "./library.ts";
import { Values } from "./multi.ts";
import { names, type NameOf } from "./names.ts";
import { toRgba } from "./pixels.ts";
import { readSelection, type Selection } from "./selection.ts";
import { exclusiveHandle, terminalHandle, type Terminal } from "./terminal.ts";

/** How the pixels are stored, 8 bits for each part. A PNG is stored as `"rgba"`. */
export type ImageFormat = Exclude<NameOf<typeof c.KittyImageFormat>, "png">;

/** How a stored placement comes out with the terminal's present size and scrolling. */
export interface PlacementRenderInfo {
  /** The size to draw it at. */
  readonly pixelSize: { readonly width: number; readonly height: number };
  /** The cells it covers. 0 while the terminal has no cell size: see `resize`. */
  readonly gridSize: { readonly cols: number; readonly rows: number };
  /** The cell of its top left corner on screen, negative if that is above it. `null` if none of it is on screen, or if the text decides where it is. */
  readonly viewport: { readonly col: number; readonly row: number } | null;
  /** The part of the image to draw, in its own pixels. */
  readonly sourceRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** What a program asked for when it placed an image. To draw, use `snapshot.imagePlacements`, which has worked all of it out. */
export interface Placement {
  readonly imageId: number;
  readonly placementId: number;
  /** It is shown wherever its placeholder characters (U+10EEEE) are in the text. */
  readonly isVirtual: boolean;
  /** How far into its cell it starts, in pixels. */
  readonly xOffset: number;
  readonly yOffset: number;
  readonly sourceX: number;
  readonly sourceY: number;
  /** 0 for all of the image. */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** 0 if the program left it open. */
  readonly columns: number;
  readonly rows: number;
  readonly z: number;
  readonly renderInfo: PlacementRenderInfo;
  /** The cells it covers, history included. `null` if it covers none, or if the text or another image decides where it is. */
  readonly rect: Selection | null;
}

const FORMATS = names<NameOf<typeof c.KittyImageFormat>>(c.KittyImageFormat);
const BYTES_PER_PIXEL: Readonly<Record<ImageFormat, number>> = { gray: 1, grayAlpha: 2, rgb: 3, rgba: 4 };

const image = new Values(c.KittyGraphicsImageData, ["ID", "NUMBER", "WIDTH", "HEIGHT", "FORMAT", "EXPECTED_LEN", "GENERATION"]);
const placement = new Values(c.KittyGraphicsPlacementData, [
  "IMAGE_ID", "PLACEMENT_ID", "IS_VIRTUAL", "X_OFFSET", "Y_OFFSET", "SOURCE_X", "SOURCE_Y", "SOURCE_WIDTH", "SOURCE_HEIGHT", "COLUMNS", "ROWS", "Z",
]);
// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const words = new BigUint64Array(new ArrayBuffer(16));
const info = new Uint32Array(new ArrayBuffer(c.KittyGraphicsPlacementRenderInfo.SIZE)), signedInfo = new Int32Array(info.buffer);
new BigUint64Array(info.buffer, c.KittyGraphicsPlacementRenderInfo.size, 1)[0] = BigInt(c.KittyGraphicsPlacementRenderInfo.SIZE);
/** One iterator serves every terminal, because each list is read in one go. It holds nothing of its own, and is never freed. */
const iterator = new BigUint64Array(new ArrayBuffer(8));

/** The images of the screen in use. The library moves them about, so this is asked for each time and never kept. */
function storage(terminal: Pointer): Pointer {
  check(native().symbols.ghostty_terminal_get(terminal, c.TerminalData.KITTY_GRAPHICS, words), "kittyGraphics");
  return Number(words[0]) as Pointer;
}

function find(terminal: Pointer, id: number): Pointer | null {
  return native().symbols.ghostty_kitty_graphics_image(storage(terminal), id) as Pointer | null;
}

function readImage(handle: Pointer): void {
  check(native().symbols.ghostty_kitty_graphics_image_get_multi(handle, image.count, image.keys, image.addresses, null), "image");
}

/**
 * The images of one terminal, on the screen in use: full-screen programs have a screen, and images, of their own.
 * Always what is there now, so it can be kept, and there is nothing to close.
 */
export class Graphics {
  readonly #terminal: Terminal;

  /** For this package. Use `terminal.kittyGraphics`. */
  constructor(terminal: Terminal) {
    this.#terminal = terminal;
  }

  /**
   * Another one whenever an image or a placement is added, replaced, or removed, and never the same for two terminals.
   * 0 if there never was any. Scrolling does not change it, so to know when to draw use `snapshot.imagePlacementsGeneration`.
   */
  get generation(): bigint {
    check(native().symbols.ghostty_kitty_graphics_get(storage(terminalHandle(this.#terminal)), c.KittyGraphicsData.GENERATION, words), "generation");
    return words[0]!;
  }

  /** The image with this number, or `null` if there is none. */
  image(id: number): Image | null {
    checkInteger(id, 0, 0xffff_ffff, "id");
    const found = find(terminalHandle(this.#terminal), id);
    return found === null ? null : new Image(this.#terminal, found);
  }

  /**
   * Moves the animations on, each by one picture at most. Call it once before each `update()` that you draw. Returns when
   * the next picture is due, by the same clock, or `null` if nothing is playing. An image that moved on has another `generation`.
   *
   * `nowMs` is any clock in milliseconds that only goes forward, such as `performance.now()`. Use the same one for as long as the
   * terminal is open. This does not make references or selections stale.
   */
  tickAnimation(nowMs: number): number | null {
    if (typeof nowMs !== "number" || !(nowMs >= 0 && nowMs <= Number.MAX_SAFE_INTEGER)) throw new GhosttyError("InvalidValue", `nowMs must be a number from 0, not ${String(nowMs)}`);
    const result = native().symbols.ghostty_kitty_graphics_animation_tick(storage(exclusiveHandle(this.#terminal)), BigInt(Math.floor(nowMs)), words);
    if (result === c.Result.NO_VALUE) return null;
    check(result, "tickAnimation");
    return Number(words[0]);
  }

  /** All placements, on screen or not, in no order. With `layers`, only those in one of them. */
  placements(layers?: readonly ImageLayer[]): Placement[] {
    if (layers !== undefined && !Array.isArray(layers)) throw new GhosttyError("InvalidValue", "layers must be an array");
    const mask = layers === undefined ? 0 : layerMask(layers), placements: Placement[] = [];
    const terminal = terminalHandle(this.#terminal), { symbols } = native();
    if (layers !== undefined && mask === 0) return placements; // To the library that would mean all.
    if (iterator[0] === 0n) {
      check(symbols.ghostty_kitty_graphics_placement_iterator_new(null, slot), "placements");
      iterator[0] = BigInt(takeHandle());
    }
    const handle = Number(iterator[0]) as Pointer, graphics = storage(terminal), { at } = placement;
    words[0] = BigInt(mask);
    check(symbols.ghostty_kitty_graphics_placement_iterator_set(handle, c.KittyGraphicsPlacementIteratorOption.LAYER, words), "placements");
    check(symbols.ghostty_kitty_graphics_get(graphics, c.KittyGraphicsData.PLACEMENT_ITERATOR, iterator), "placements");
    while (symbols.ghostty_kitty_graphics_placement_next(handle)) {
      check(symbols.ghostty_kitty_graphics_placement_get_multi(handle, placement.count, placement.keys, placement.addresses, null), "placements");
      const imageId = placement.unsigned(at.IMAGE_ID), of = symbols.ghostty_kitty_graphics_image(graphics, imageId);
      if (of === null) continue; // The library removes placements together with their image.
      check(symbols.ghostty_kitty_graphics_placement_render_info(handle, of, terminal, info), "placements");
      placements.push({
        imageId,
        placementId: placement.unsigned(at.PLACEMENT_ID),
        isVirtual: placement.unsigned(at.IS_VIRTUAL) !== 0,
        xOffset: placement.unsigned(at.X_OFFSET),
        yOffset: placement.unsigned(at.Y_OFFSET),
        sourceX: placement.unsigned(at.SOURCE_X),
        sourceY: placement.unsigned(at.SOURCE_Y),
        sourceWidth: placement.unsigned(at.SOURCE_WIDTH),
        sourceHeight: placement.unsigned(at.SOURCE_HEIGHT),
        columns: placement.unsigned(at.COLUMNS),
        rows: placement.unsigned(at.ROWS),
        z: placement.signed(at.Z),
        renderInfo: takeInfo(),
        rect: readSelection(this.#terminal, "placements", (_, out) => symbols.ghostty_kitty_graphics_placement_rect(handle, of, terminal, out)),
      });
    }
    return placements;
  }
}

function takeInfo(): PlacementRenderInfo {
  const at = c.KittyGraphicsPlacementRenderInfo, number = (field: number): number => info[field / 4]!;
  return {
    pixelSize: { width: number(at.pixel_width), height: number(at.pixel_height) },
    gridSize: { cols: number(at.grid_cols), rows: number(at.grid_rows) },
    viewport: (number(at.viewport_visible) & 0xff) === 0 ? null : { col: signedInfo[at.viewport_col / 4]!, row: signedInfo[at.viewport_row / 4]! },
    sourceRect: { x: number(at.source_x), y: number(at.source_y), width: number(at.source_width), height: number(at.source_height) },
  };
}

/**
 * One image, or the present picture of an animation. What it says about itself stays as it was. Its pixels are the
 * library's until you ask for them, and what you get then is a copy of your own.
 *
 * If the program has replaced or removed the image since, or it moved on to its next picture, asking for the pixels
 * throws a `GhosttyError` with the code `"Stale"`. Get the image again then.
 */
export class Image {
  readonly id: number;
  /** Another way for a program to name it. 0 if it gave none. */
  readonly number: number;
  /** In pixels, from 1 to 10,000. */
  readonly width: number;
  readonly height: number;
  readonly format: ImageFormat;
  /** How many bytes `data()` gives, also while they have not arrived. */
  readonly expectedLen: number;
  /** Another one whenever the pixels change, and never the same for two images, also of other terminals. Never 0. */
  readonly generation: bigint;
  readonly #terminal: Terminal;

  /** For this package. Use `terminal.kittyGraphics.image()`. */
  constructor(terminal: Terminal, handle: Pointer) {
    const { at } = image;
    readImage(handle);
    this.#terminal = terminal;
    this.id = image.unsigned(at.ID);
    this.number = image.unsigned(at.NUMBER);
    this.width = image.unsigned(at.WIDTH);
    this.height = image.unsigned(at.HEIGHT);
    this.format = FORMATS.name(image.unsigned(at.FORMAT), "rgba") as ImageFormat;
    this.expectedLen = Number(image.u64[at.EXPECTED_LEN]);
    this.generation = image.u64[at.GENERATION]!;
  }

  /**
   * The pixels as they are stored: row by row from the top, without gaps, in `format`. A copy, and yours.
   * `null` while they have not arrived, which happens only in a terminal that is still loading from a snapshot.
   */
  data(): Uint8Array<ArrayBuffer> | null {
    return this.#pixels()?.slice() ?? null;
  }

  /** The same as red, green, blue, and alpha, one byte each, for a graphics card. Colors are not multiplied by alpha. Also a single copy, and yours. */
  rgba(): Uint8Array<ArrayBuffer> | null {
    const pixels = this.#pixels();
    if (pixels === null || this.format === "rgba") return pixels?.slice() ?? null;
    const into = new Uint8Array(new ArrayBuffer(this.width * this.height * 4));
    toRgba[this.format](pixels, new Uint32Array(into.buffer));
    return into;
  }

  /** The library's own memory. It is not kept, because it is good only until the terminal changes. */
  #pixels(): Uint8Array<ArrayBuffer> | null {
    const { symbols } = native(), handle = find(terminalHandle(this.#terminal), this.id);
    if (handle !== null) readImage(handle);
    if (handle === null || image.u64[image.at.GENERATION] !== this.generation) {
      throw new GhosttyError("Stale", "this image was replaced or removed, or moved on to its next picture. Get it again with kittyGraphics.image()");
    }
    const result = symbols.ghostty_kitty_graphics_image_get(handle, c.KittyGraphicsImageData.PIXELS, words);
    if (result === c.Result.NO_VALUE) return null;
    check(result, "data");
    const length = Number(words[c.String.len / 8]);
    if (length !== this.width * this.height * BYTES_PER_PIXEL[this.format]) throw new GhosttyError("Unsupported", "data: this version of the library stores images in another way");
    return new Uint8Array(toArrayBuffer(Number(words[c.String.ptr / 8]) as Pointer, 0, length));
  }
}
