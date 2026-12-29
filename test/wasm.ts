// The official WebAssembly build of the library, read in the slowest and plainest way: one call for every value of
// every cell, at the offsets it reports for itself. None of the package's decoding is used, so a mistake there shows.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cell, Colors, Cursor, GridRef, Rgb, StyleColor } from "../src/index.ts";
import * as c from "../src/generated.ts";

const file = join(import.meta.dir, "..", "build", "ghostty-vt.wasm");
if (!existsSync(file)) throw new Error(`${file} is missing. Run: bun scripts/fetch-wasm.ts`);

/** All there is to know about one cell, in a form to compare. */
export interface PlainCell {
  readonly text: string;
  readonly wide: string;
  readonly fg: Rgb | null;
  readonly bg: Rgb | null;
  readonly style: Record<string, boolean | string | StyleColor>;
}

const FLAGS = ["bold", "italic", "faint", "blink", "inverse", "invisible", "strikethrough", "overline"] as const;

/** A cell of this package in the same form. */
export const plain = ({ text, wide, fgColor, bgColor, style }: Cell): PlainCell => ({
  text, wide, fg: fgColor, bg: bgColor,
  style: {
    ...Object.fromEntries(FLAGS.map((flag) => [flag, style[flag]])),
    underline: style.underline, fg: style.fgColor, bg: style.bgColor, underlineColor: style.underlineColor,
  },
});

interface Field { readonly offset: number }
interface Type {
  readonly size: number;
  readonly fields: Readonly<Record<string, Field>>;
  readonly bits: Readonly<Record<string, { readonly lsb: number; readonly width: number }>>;
}
type Fn = (...args: (number | bigint)[]) => number;

const { instance } = await WebAssembly.instantiate(readFileSync(file), { env: { log() {} } });
const exports = instance.exports as unknown as Record<string, Fn>;
const { memory } = instance.exports as unknown as { memory: WebAssembly.Memory };
const view = (): DataView => new DataView(memory.buffer); // Made again each time, because the memory moves when it grows.
const bytes = (at: number, length: number): Uint8Array => new Uint8Array(memory.buffer, at, length);
const decode = (at: number, length: number): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes(at, length).slice());

function fn(name: string): Fn {
  const found = exports[`ghostty_${name}`];
  if (found === undefined) throw new Error(`the WebAssembly file has no ghostty_${name}`);
  return found;
}

const types = ((): Readonly<Record<string, Type>> => {
  const at = fn("type_json")();
  return (JSON.parse(decode(at, bytes(at, memory.buffer.byteLength - at).indexOf(0))) as { types: Record<string, Type> }).types;
})();
const offset = (type: string, field: string): number => types[`Ghostty${type}`]!.fields[field]!.offset;

const SCRATCH = 64 * 1024;
const scratch = fn("wasm_alloc")(SCRATCH), input = fn("wasm_alloc")(SCRATCH), handles = fn("wasm_alloc")(64);
const row = { terminal_get: fn("terminal_get"), cells_get: fn("render_state_row_cells_get"), select: fn("render_state_row_cells_select"), cell_get: fn("cell_get"), row_get: fn("row_get") };

/** Calls something that writes a value to an address. Returns whether there was one. */
function got(result: number): boolean {
  if (result === c.Result.NO_VALUE) return false;
  if (result !== c.Result.SUCCESS) throw new Error(`the WebAssembly library said ${result}`);
  return true;
}
const ok = (result: number): void => { if (!got(result)) throw new Error("no value"); };
const rgb = (at: number): Rgb => ({ r: view().getUint8(at), g: view().getUint8(at + 1), b: view().getUint8(at + 2) });

function create(name: string, slot: number, ...args: number[]): number {
  ok(fn(name)(0, handles + slot * 8, ...args));
  return view().getUint32(handles + slot * 8, true);
}

const UNDERLINES = ["none", "single", "double", "curly", "dotted", "dashed"], WIDES = ["narrow", "wide", "spacerTail", "spacerHead"];

function styleColor(at: number): StyleColor {
  const tag = view().getUint8(at + offset("StyleColor", "tag")), value = at + offset("StyleColor", "value");
  return tag === c.StyleColorTag.NONE ? null : tag === c.StyleColorTag.PALETTE ? view().getUint8(value) : rgb(value);
}

function readStyle(at: number): PlainCell["style"] {
  const flags = view().getUint16(at + offset("Style", "flags"), true), { bits } = types["GhosttyStyleFlags"]!;
  const bit = (name: string): number => (flags >>> bits[name]!.lsb) & ((1 << bits[name]!.width) - 1);
  return {
    ...Object.fromEntries(FLAGS.map((flag) => [flag, bit(flag) !== 0])),
    underline: UNDERLINES[bit("underline")]!,
    fg: styleColor(at + offset("Style", "fg_color")),
    bg: styleColor(at + offset("Style", "bg_color")),
    underlineColor: styleColor(at + offset("Style", "underline_color")),
  };
}

const wide = (cell: bigint): string => {
  ok(row.cell_get(cell, c.CellData.WIDE, scratch));
  return WIDES[view().getUint32(scratch, true)]!;
};

/** The style in the scratch space, for this cell. The library keeps the color of an erased cell in the cell, where the package shows it in the style too. */
function styleOf(cell: bigint): PlainCell["style"] {
  const style = readStyle(scratch);
  ok(row.cell_get(cell, c.CellData.CONTENT_TAG, scratch));
  const tag = view().getUint32(scratch, true);
  if (tag !== c.CellContentTag.BG_COLOR_PALETTE && tag !== c.CellContentTag.BG_COLOR_RGB) return style;
  const isRgb = tag === c.CellContentTag.BG_COLOR_RGB;
  ok(row.cell_get(cell, isRgb ? c.CellData.COLOR_RGB : c.CellData.COLOR_PALETTE, scratch));
  return { ...style, bg: isRgb ? rgb(scratch) : view().getUint8(scratch) };
}

export class WasmTerminal {
  readonly #terminal: number;
  readonly #state: number;
  readonly #iterator: number;
  readonly #cells: number;

  constructor(cols: number, rows: number) {
    this.#terminal = create("terminal_new", 0, cols, rows);
    this.#state = create("render_state_new", 1);
    this.#iterator = create("render_state_row_iterator_new", 2);
    this.#cells = create("render_state_row_cells_new", 3);
  }

  vtWrite(data: string | Uint8Array): void {
    const all = typeof data === "string" ? new TextEncoder().encode(data) : data;
    for (let i = 0; i < all.length; i += SCRATCH) {
      const part = all.subarray(i, i + SCRATCH);
      bytes(input, part.length).set(part);
      fn("terminal_vt_write")(this.#terminal, input, part.length);
    }
  }

  resize(cols: number, rows: number): void { ok(fn("terminal_resize")(this.#terminal, cols, rows, 0, 0)); }

  scrollTop(): void {
    bytes(scratch, 24).fill(0);
    ok(fn("terminal_scroll_viewport")(this.#terminal, scratch)); // WebAssembly passes a struct by its address. TOP is 0.
  }

  /** Every cell on screen, row by row. */
  screen(): PlainCell[][] {
    const cols = this.number("COLS");
    ok(fn("render_state_update")(this.#state, this.#terminal));
    view().setUint32(handles + 16, this.#iterator, true);
    view().setUint32(handles + 24, this.#cells, true);
    ok(fn("render_state_get")(this.#state, c.RenderStateData.ROW_ITERATOR, handles + 16));
    const rows: PlainCell[][] = [];
    while (fn("render_state_row_iterator_next")(this.#iterator)) {
      ok(fn("render_state_row_get")(this.#iterator, c.RenderStateRowData.CELLS, handles + 24));
      rows.push(Array.from({ length: cols }, (_, x) => this.#cell(x)));
    }
    return rows;
  }

  #cell(x: number): PlainCell {
    const D = c.RenderStateRowCellsData, cells = this.#cells;
    ok(row.select(cells, x));
    ok(row.cells_get(cells, D.RAW, scratch));
    const raw = view().getBigUint64(scratch, true);
    const text = scratch + 1024;
    view().setUint32(scratch + offset("Buffer", "ptr"), text, true);
    view().setUint32(scratch + offset("Buffer", "cap"), 4096, true);
    ok(row.cells_get(cells, D.GRAPHEMES_UTF8, scratch));
    const length = view().getUint32(scratch + offset("Buffer", "len"), true);
    const color = (data: number): Rgb | null => (row.cells_get(cells, data, scratch) === c.Result.SUCCESS ? rgb(scratch) : null);
    const cell = { text: decode(text, length), wide: wide(raw), fg: color(D.FG_COLOR), bg: color(D.BG_COLOR) };
    ok(row.cells_get(cells, D.STYLE, scratch));
    return { ...cell, style: styleOf(raw) };
  }

  cursor(): Cursor {
    ok(fn("render_state_update")(this.#state, this.#terminal));
    const at = (field: string): number => scratch + offset("RenderStateCursor", field);
    view().setUint32(at("size"), types["GhosttyRenderStateCursor"]!.size, true);
    ok(fn("render_state_get")(this.#state, c.RenderStateData.CURSOR, scratch));
    const flag = (field: string): boolean => view().getUint8(at(field)) !== 0;
    return {
      viewport: flag("viewport_has_value")
        ? { x: view().getUint16(at("viewport_x"), true), y: view().getUint16(at("viewport_y"), true), atWideTail: flag("wide_tail") }
        : null,
      visible: flag("visible"), blinking: flag("blinking"),
      visualStyle: (["bar", "block", "underline", "blockHollow"] as const)[view().getUint32(at("visual_style"), true)]!,
    };
  }

  colors(): Colors {
    ok(fn("render_state_update")(this.#state, this.#terminal));
    const at = (field: string): number => scratch + offset("RenderStateColors", field);
    view().setUint32(at("size"), types["GhosttyRenderStateColors"]!.size, true);
    ok(fn("render_state_get")(this.#state, c.RenderStateData.COLORS, scratch));
    return {
      background: rgb(at("background")), foreground: rgb(at("foreground")),
      cursor: view().getUint8(at("cursor_has_value")) === 0 ? null : rgb(at("cursor")),
      palette: Array.from({ length: 256 }, (_, i) => rgb(at("palette") + i * 3)),
    };
  }

  /** A value of up to 32 bits. */
  number(name: keyof typeof c.TerminalData): number {
    view().setUint32(scratch, 0, true);
    ok(row.terminal_get(this.#terminal, c.TerminalData[name], scratch));
    return view().getUint32(scratch, true);
  }

  string(name: "TITLE" | "PWD"): string {
    ok(row.terminal_get(this.#terminal, c.TerminalData[name], scratch));
    return decode(view().getUint32(scratch + offset("String", "ptr"), true), view().getUint32(scratch + offset("String", "len"), true));
  }

  mode(mode: number): boolean {
    view().setUint32(scratch, mode, true);
    ok(row.terminal_get(this.#terminal, c.TerminalData.MODE, scratch));
    return view().getUint8(scratch + offset("TerminalModeConfig", "value")) !== 0;
  }

  /** One cell of history or screen, counted from the oldest row. The same as `describe` gives for a GridRef. */
  gridCell(x: number, y: number): ReturnType<typeof describe> {
    const ref = scratch + 32, length = scratch + 48, text = scratch + 1024;
    bytes(scratch, 24).fill(0);
    view().setUint32(scratch + offset("Point", "tag"), c.PointTag.SCREEN, true);
    view().setUint16(scratch + offset("Point", "value") + offset("PointCoordinate", "x"), x, true);
    view().setUint32(scratch + offset("Point", "value") + offset("PointCoordinate", "y"), y, true);
    ok(fn("terminal_grid_ref")(this.#terminal, scratch, ref));
    ok(fn("grid_ref_graphemes")(ref, text, 256, length));
    const codepoints = Array.from({ length: view().getUint32(length, true) }, (_, i) => view().getUint32(text + i * 4, true));
    ok(fn("grid_ref_hyperlink_uri")(ref, text, 4096, length));
    const uri = decode(text, view().getUint32(length, true));
    ok(fn("grid_ref_cell")(ref, scratch));
    const raw = view().getBigUint64(scratch, true);
    ok(fn("grid_ref_style")(ref, scratch));
    const style = styleOf(raw);
    ok(fn("grid_ref_row")(ref, scratch));
    const rawRow = view().getBigUint64(scratch, true);
    const rowFlag = (data: number): boolean => { ok(row.row_get(rawRow, data, scratch)); return view().getUint8(scratch) !== 0; };
    return {
      text: String.fromCodePoint(...codepoints), wide: wide(raw), style, link: uri === "" ? null : uri,
      isWrapped: rowFlag(c.RowData.WRAP), isWrapContinuation: rowFlag(c.RowData.WRAP_CONTINUATION),
    };
  }

  /** Everything, history included, as a new formatter gives it apart from `emit` and `extras`. */
  format(emit: number, extras: number): string {
    const formatter = create("formatter_terminal_new", 4, this.#terminal);
    view().setUint32(scratch, emit, true);
    ok(fn("formatter_set")(formatter, c.FormatterOption.EMIT, scratch));
    view().setUint32(scratch, extras, true);
    ok(fn("formatter_set")(formatter, c.FormatterOption.EXTRAS, scratch));
    fn("formatter_format_buf")(formatter, 0, 0, scratch);
    const length = view().getUint32(scratch, true), buffer = fn("wasm_alloc")(length);
    ok(fn("formatter_format_buf")(formatter, buffer, length, scratch));
    const text = decode(buffer, length);
    fn("wasm_free")(buffer, length);
    fn("formatter_free")(formatter);
    return text;
  }

  close(): void {
    fn("render_state_row_cells_free")(this.#cells);
    fn("render_state_row_iterator_free")(this.#iterator);
    fn("render_state_free")(this.#state);
    fn("terminal_free")(this.#terminal);
  }
}

/** What `gridCell` reports, from a GridRef of this package. */
export function describe(ref: GridRef) {
  const { text, wide: width, style } = plain(ref.cell), { isWrapped, isWrapContinuation } = ref.row;
  return { text, wide: width, style, link: ref.hyperlinkUri, isWrapped, isWrapContinuation };
}
