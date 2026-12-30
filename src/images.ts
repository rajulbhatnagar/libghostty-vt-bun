// Where to draw images, as a snapshot of the screen says it.
import type { Pointer } from "bun:ffi";
import { check } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";
import { Values } from "./multi.ts";
import { names, type NameOf } from "./names.ts";

/** Where an image goes: under everything, between the backgrounds of the cells and their text, or over the text. */
export type ImageLayer = NameOf<typeof c.ImageLayer>;
/** How the program placed it: with placeholder characters in the text, next to another image, or at a cell. */
export type KittyPlacementKind = NameOf<typeof c.RenderStateKittyPlacementKind>;

/** One image, or a piece of one, to draw on the screen of a snapshot. Its pixels are at `terminal.kittyGraphics.image(imageId)`. */
export interface ImagePlacement {
  readonly protocol: "kitty";
  readonly imageId: number;
  /** Another one whenever the pixels change, and never the same for two images, also of other terminals. So it is all a cache of textures needs. */
  readonly imageGeneration: bigint;
  readonly layer: ImageLayer;
  /** The order inside a layer, lowest first. */
  readonly z: number;
  /** The cell of its top left corner, whose row is counted as in `row.y`. Negative if that is out of view, so cut off what is outside the screen. */
  readonly viewportCol: number;
  readonly viewportRow: number;
  readonly gridCols: number;
  readonly gridRows: number;
  /** How far into that cell it starts, in pixels. */
  readonly cellOffsetX: number;
  readonly cellOffsetY: number;
  /** The size to draw it at. */
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  /** The part of the image to draw, in its own pixels. */
  readonly sourceX: number;
  readonly sourceY: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** 0 if the program gave none. */
  readonly kittyPlacementId: number;
  readonly kittyKind: KittyPlacementKind;
}

const LAYERS = names<ImageLayer>(c.ImageLayer), KINDS = names<KittyPlacementKind>(c.RenderStateKittyPlacementKind);
/** A set of layers, as the library takes it. */
export function layerMask(layers: readonly ImageLayer[]): number {
  let mask = 0;
  for (const layer of layers) mask |= 1 << LAYERS.number(layer, "layer");
  return mask;
}

const D = c.RenderStateImageData;
const values = new Values(D, [
  "PROTOCOL", "IMAGE_ID", "IMAGE_GENERATION", "LAYER", "Z", "VIEWPORT_COL", "VIEWPORT_ROW", "GRID_COLS", "GRID_ROWS", "CELL_OFFSET_X", "CELL_OFFSET_Y",
  "PIXEL_WIDTH", "PIXEL_HEIGHT", "SOURCE_X", "SOURCE_Y", "SOURCE_WIDTH", "SOURCE_HEIGHT", "KITTY_PLACEMENT_ID", "KITTY_KIND",
]);
const generation = new BigUint64Array(new ArrayBuffer(8));
/** One iterator serves every RenderState, because each list is read in one go. It holds nothing of its own, and is never freed. */
const iterator = new BigUint64Array(new ArrayBuffer(8));

/** Each list of placements gets a number that no other list has, also of another RenderState. */
let lists = 0n;

/** The placements of one RenderState, read again only when they change. */
export class ImageReader {
  placements: readonly ImagePlacement[] = [];
  generation = 0n;
  /** The library's number for `placements`, which starts again with each native state. 0 is an empty list. */
  #seen = 0n;

  read(state: Pointer): void {
    const { symbols } = native();
    check(symbols.ghostty_render_state_get(state, c.RenderStateData.IMAGE_PLACEMENTS_GENERATION, generation), "update");
    const now = generation[0]!;
    if (now === this.#seen) return;
    const placements = now === 0n ? [] : readPlacements(state);
    this.#seen = now;
    if (placements.length === 0 && this.placements.length === 0) return;
    this.placements = placements;
    this.generation = ++lists;
  }

  /** For a new native state, whose numbers mean something else. */
  renew(): void {
    this.#seen = -1n;
  }
}

function readPlacements(state: Pointer): ImagePlacement[] {
  const { symbols } = native(), { at } = values;
  if (iterator[0] === 0n) {
    check(symbols.ghostty_render_state_image_iterator_new(null, slot), "update");
    iterator[0] = BigInt(takeHandle());
  }
  check(symbols.ghostty_render_state_get(state, c.RenderStateData.IMAGE_ITERATOR, iterator), "update");
  const handle = Number(iterator[0]) as Pointer, placements: ImagePlacement[] = [];
  while (symbols.ghostty_render_state_image_iterator_next(handle)) {
    const result = symbols.ghostty_render_state_image_get_multi(handle, values.count, values.keys, values.addresses, null);
    if (values.unsigned(at.PROTOCOL) !== c.ImageProtocol.KITTY) continue; // From a later library. There is no way to its pixels here.
    check(result, "update");
    placements.push({
      protocol: "kitty",
      imageId: values.unsigned(at.IMAGE_ID),
      imageGeneration: values.u64[at.IMAGE_GENERATION]!,
      layer: LAYERS.name(values.unsigned(at.LAYER), "aboveText"),
      z: values.signed(at.Z),
      viewportCol: values.signed(at.VIEWPORT_COL),
      viewportRow: values.signed(at.VIEWPORT_ROW),
      gridCols: values.unsigned(at.GRID_COLS),
      gridRows: values.unsigned(at.GRID_ROWS),
      cellOffsetX: values.unsigned(at.CELL_OFFSET_X),
      cellOffsetY: values.unsigned(at.CELL_OFFSET_Y),
      pixelWidth: values.unsigned(at.PIXEL_WIDTH),
      pixelHeight: values.unsigned(at.PIXEL_HEIGHT),
      sourceX: values.unsigned(at.SOURCE_X),
      sourceY: values.unsigned(at.SOURCE_Y),
      sourceWidth: values.unsigned(at.SOURCE_WIDTH),
      sourceHeight: values.unsigned(at.SOURCE_HEIGHT),
      kittyPlacementId: values.unsigned(at.KITTY_PLACEMENT_ID),
      kittyKind: KINDS.name(values.unsigned(at.KITTY_KIND), "fixed"),
    });
  }
  return placements.sort(drawnFirst);
}

/**
 * The library gives them in no order. Those with the same `z` go by their numbers, so that they do not flicker. A program can
 * place an image many times without a number, and then where they are and what they show decides.
 */
const drawnFirst = (a: ImagePlacement, b: ImagePlacement): number =>
  c.ImageLayer[UPPER[a.layer]] - c.ImageLayer[UPPER[b.layer]] || a.z - b.z || a.imageId - b.imageId || a.kittyPlacementId - b.kittyPlacementId
  || a.viewportRow - b.viewportRow || a.viewportCol - b.viewportCol || a.cellOffsetY - b.cellOffsetY || a.cellOffsetX - b.cellOffsetX
  || a.pixelHeight - b.pixelHeight || a.pixelWidth - b.pixelWidth || a.sourceY - b.sourceY || a.sourceX - b.sourceX
  || a.sourceHeight - b.sourceHeight || a.sourceWidth - b.sourceWidth;
const UPPER = { belowBackground: "BELOW_BACKGROUND", belowText: "BELOW_TEXT", aboveText: "ABOVE_TEXT" } as const;
