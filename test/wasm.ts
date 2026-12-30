// The official WebAssembly build of the library, read in the slowest and plainest way: one call for every value of
// every cell, at the offsets it reports for itself. None of the package's decoding is used, so a mistake there shows.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cell, ClipboardReadReply, Colors, Cursor, GridRef, Rgb, StyleColor } from "../src/index.ts";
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
const { memory, __indirect_function_table: table } = instance.exports as unknown as { memory: WebAssembly.Memory; __indirect_function_table: WebAssembly.Table };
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
const scratch = fn("wasm_alloc")(SCRATCH), input = fn("wasm_alloc")(SCRATCH), handles = fn("wasm_alloc")(64); // Eight slots, numbered from 0.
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

/**
 * Puts a function where the library can call it, and returns its address. WebAssembly only takes functions of its own kind,
 * so it goes through a module that does nothing but import one and export it.
 */
function callback(count: 3 | 4, run: (...args: number[]) => void): number {
  const module = new WebAssembly.Module(new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, //
    1, 4 + count, 1, 0x60, count, ...Array<number>(count).fill(0x7f), 0, // One type: this many 32-bit numbers, and no result.
    2, 7, 1, 1, 0x65, 1, 0x66, 0, 0, // Import e.f.
    7, 5, 1, 1, 0x66, 0, 0, // Export f.
  ]));
  const { f } = new WebAssembly.Instance(module, { e: { f: run } }).exports;
  return table.grow(1, f);
}

export class WasmTerminal {
  readonly #terminal: number;
  readonly #state: number;
  readonly #iterator: number;
  readonly #cells: number;

  /** A new one, or the one with this handle. */
  constructor(cols: number, rows: number, handle?: number) {
    this.#terminal = handle ?? create("terminal_new", 0, cols, rows);
    this.#state = create("render_state_new", 1);
    this.#iterator = create("render_state_row_iterator_new", 2);
    this.#cells = create("render_state_row_cells_new", 3);
  }

  get handle(): number { return this.#terminal; }

  /** Loads a snapshot: the usable screen, then its history one page at a time. */
  static fromSnapshot(snapshot: Uint8Array): WasmTerminal {
    const at = fn("wasm_alloc")(snapshot.length);
    bytes(at, snapshot.length).set(snapshot);
    const decoder = create("snapshot_decoder_new_buf", 5, at, snapshot.length);
    ok(fn("snapshot_decoder_ready")(decoder, handles));
    const terminal = view().getUint32(handles, true);
    while (got(fn("snapshot_decoder_next")(decoder)));
    fn("snapshot_decoder_free")(decoder);
    fn("wasm_free")(at, snapshot.length);
    return new WasmTerminal(0, 0, terminal);
  }

  encodeSnapshot(): Uint8Array {
    fn("snapshot_encode_buf")(this.#terminal, 0, 0, scratch);
    const length = view().getUint32(scratch, true), at = fn("wasm_alloc")(length);
    ok(fn("snapshot_encode_buf")(this.#terminal, at, length, scratch));
    const snapshot = bytes(at, length).slice();
    fn("wasm_free")(at, length);
    return snapshot;
  }

  /** Sets an option that is a size. */
  setSize(option: "SCROLLBACK_MAX_BYTES" | "CONTINUATION_MAX_BYTES", size: number): void {
    view().setUint32(scratch, size, true);
    ok(fn("terminal_set")(this.#terminal, c.TerminalOption[option], scratch));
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

  /** Sets both clipboard callbacks, to allow everything or, with `null`, to refuse it. Returns what they get, and what the terminal answers. */
  withClipboard(reply: ClipboardReadReply | null): { requests: unknown[]; answers: string[] } {
    const requests: unknown[] = [], answers: string[] = [], LOCATIONS = ["standard", "selection", "primary"];
    const pointer = (at: number): number => view().getUint32(at, true), flag = (at: number): boolean => view().getUint8(at) !== 0;
    const copy = (at: number): Uint8Array => bytes(pointer(at + offset("String", "ptr")), pointer(at + offset("String", "len"))).slice();
    const string = (at: number): string => new TextDecoder().decode(copy(at));
    const list = <T>(type: string, kind: string, at: number, name: string, read: (at: number) => T): T[] =>
      Array.from({ length: pointer(at + offset(kind, `${name}_len`)) }, (_, i) => read(pointer(at + offset(kind, name)) + i * types[`Ghostty${type}`]!.size));
    const allocate = (size: number): number => {
      const at = fn("wasm_alloc")(size);
      bytes(at, size).fill(0);
      return at;
    };
    const put = (at: number, value: string | Uint8Array): void => { // Never freed, as nothing here is.
      const data = typeof value === "string" ? new TextEncoder().encode(value) : value, text = allocate(data.length + 1);
      bytes(text, data.length).set(data);
      view().setUint32(at + offset("String", "ptr"), text, true);
      view().setUint32(at + offset("String", "len"), data.length, true);
    };
    const answer = (kind: "ClipboardRead" | "ClipboardWrite", request: number, fill: (at: number) => void): void => {
      const { size } = types[`Ghostty${kind}Reply`]!, at = allocate(size);
      view().setUint32(at + offset(`${kind}Reply`, "size"), size, true);
      view().setUint32(at + offset(`${kind}Reply`, "result"), reply === null ? 1 : 0, true);
      if (reply !== null) fill(at);
      (table.get(pointer(request + offset(kind, "reply"))) as Fn)(request, at);
    };
    const about = (kind: "ClipboardRead" | "ClipboardWrite", at: number) => ({
      location: LOCATIONS[pointer(at + offset(kind, "location"))], name: string(at + offset(kind, "name")),
    });
    const set = (option: "WRITE_PTY" | "CLIPBOARD_READ" | "CLIPBOARD_WRITE", count: 3 | 4, run: (...args: number[]) => void): void =>
      ok(fn("terminal_set")(this.#terminal, c.TerminalOption[option], callback(count, run)));
    set("WRITE_PTY", 4, (_terminal, _userdata, at, length) => { answers.push(decode(at!, length!)); });
    set("CLIPBOARD_READ", 3, (_terminal, _userdata, at) => {
      requests.push({ ...about("ClipboardRead", at!), mimes: list("String", "ClipboardRead", at!, "mimes", string), list: flag(at! + offset("ClipboardRead", "list")), granted: flag(at! + offset("ClipboardRead", "granted")) });
      answer("ClipboardRead", at!, (to) => {
        const { contents, available = [] } = reply!, content = types["GhosttyClipboardContent"]!.size, string = types["GhosttyString"]!.size;
        const first = allocate(contents.length * content + 1), names = allocate(available.length * string + 1);
        contents.forEach(({ mime, data }, i) => {
          put(first + i * content + offset("ClipboardContent", "mime"), mime);
          put(first + i * content + offset("ClipboardContent", "data"), data);
        });
        available.forEach((mime, i) => put(names + i * string, mime));
        for (const [field, value] of [["contents", first], ["contents_len", contents.length], ["available", names], ["available_len", available.length]] as const) {
          view().setUint32(to + offset("ClipboardReadReply", field), value, true);
        }
      });
    });
    set("CLIPBOARD_WRITE", 3, (_terminal, _userdata, at) => {
      const contents = list("ClipboardContent", "ClipboardWrite", at!, "contents", (from) => ({ mime: string(from + offset("ClipboardContent", "mime")), data: copy(from + offset("ClipboardContent", "data")) }));
      requests.push({ ...about("ClipboardWrite", at!), contents });
      answer("ClipboardWrite", at!, () => {});
    });
    return { requests, answers };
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

/** One GhosttyPoint in the scratch space of a call, for the space with this number. */
function putPoint(at: number, tag: number, x: number, y: number): void {
  bytes(at, types["GhosttyPoint"]!.size).fill(0);
  view().setUint32(at + offset("Point", "tag"), tag, true);
  view().setUint16(at + offset("Point", "value") + offset("PointCoordinate", "x"), x, true);
  view().setUint32(at + offset("Point", "value") + offset("PointCoordinate", "y"), y, true);
}

/** Text in the input space, and a GhosttyString for it at `at`. */
function putString(at: number, text: Uint8Array): void {
  bytes(input, text.length).set(text);
  view().setUint32(at + offset("String", "ptr"), input, true);
  view().setUint32(at + offset("String", "len"), text.length, true);
}

/** What an encoder writes. */
function encoded(call: (into: number, room: number, length: number) => number): Uint8Array {
  ok(call(scratch + 1024, SCRATCH - 1024, scratch));
  return bytes(scratch + 1024, view().getUint32(scratch, true)).slice();
}

/** Any of the library's encoders for keys or the mouse. Options and values are the library's own numbers. */
class WasmEncoder {
  protected readonly encoder: number;
  protected readonly event: number;
  readonly #kind: "key" | "mouse";

  constructor(kind: "key" | "mouse") {
    this.#kind = kind;
    this.encoder = create(`${kind}_encoder_new`, 5);
    this.event = create(`${kind}_event_new`, 6);
  }

  setFrom(terminal: WasmTerminal): void { ok(fn(`${this.#kind}_encoder_set_from_terminal`)(this.encoder, terminal.handle)); }

  set(option: number, value: number): void {
    view().setUint32(scratch, value, true);
    ok(fn(`${this.#kind}_encoder_set`)(this.encoder, option, scratch));
  }

  close(): void {
    fn(`${this.#kind}_event_free`)(this.event);
    fn(`${this.#kind}_encoder_free`)(this.encoder);
  }
}

export interface PlainKey {
  readonly action: number;
  readonly key: number;
  readonly mods: number;
  readonly consumed: number;
  readonly composing: boolean;
  readonly utf8: string;
  readonly unshifted: number;
  readonly win32: { readonly virtualKey: number; readonly scanCode: number; readonly extended: boolean; readonly unicodeChar: number | undefined };
}

export class WasmKeyEncoder extends WasmEncoder {
  constructor() { super("key"); }

  encode({ action, key, mods, consumed, composing, utf8, unshifted, win32 }: PlainKey): Uint8Array {
    const set = (name: string, value: number): void => ok(fn(`key_event_set_${name}`)(this.event, value));
    set("action", action);
    set("key", key);
    set("mods", mods);
    set("consumed_mods", consumed);
    set("composing", Number(composing));
    set("unshifted_codepoint", unshifted);
    putString(scratch, new TextEncoder().encode(utf8));
    set("utf8", scratch);
    const at = scratch + 16, field = (name: string): number => at + offset("KeyEventWin32", name);
    bytes(at, types["GhosttyKeyEventWin32"]!.size).fill(0);
    view().setUint16(field("virtual_key"), win32.virtualKey, true);
    view().setUint16(field("scan_code"), win32.scanCode, true);
    view().setUint8(field("extended"), Number(win32.extended));
    view().setUint8(field("has_unicode_char"), Number(win32.unicodeChar !== undefined));
    view().setUint16(field("unicode_char"), win32.unicodeChar ?? 0, true);
    set("win32", at);
    return encoded((into, room, length) => fn("key_encoder_encode")(this.encoder, this.event, into, room, length));
  }
}

export interface PlainMouse {
  readonly action: number;
  readonly button: number | null;
  readonly mods: number;
  readonly x: number;
  readonly y: number;
}

export class WasmMouseEncoder extends WasmEncoder {
  constructor() { super("mouse"); }

  setSize(size: Readonly<Record<string, number>>): void {
    const type = types["GhosttyMouseEncoderSize"]!;
    bytes(scratch, type.size).fill(0);
    view().setUint32(scratch + type.fields["size"]!.offset, type.size, true);
    for (const [name, value] of Object.entries(size)) view().setUint32(scratch + type.fields[name]!.offset, value, true);
    ok(fn("mouse_encoder_set")(this.encoder, c.MouseEncoderOption.SIZE, scratch));
  }

  encode({ action, button, mods, x, y }: PlainMouse): Uint8Array {
    ok(fn("mouse_event_set_action")(this.event, action));
    ok(button === null ? fn("mouse_event_clear_button")(this.event) : fn("mouse_event_set_button")(this.event, button));
    ok(fn("mouse_event_set_mods")(this.event, mods));
    view().setFloat32(scratch + offset("MousePosition", "x"), x, true);
    view().setFloat32(scratch + offset("MousePosition", "y"), y, true);
    ok(fn("mouse_event_set_position")(this.event, scratch));
    return encoded((into, room, length) => fn("mouse_encoder_encode")(this.encoder, this.event, into, room, length));
  }
}

export const wasmFocus = (event: number): Uint8Array => encoded((into, room, length) => fn("focus_encode")(event, into, room, length));

export function wasmPaste(data: Uint8Array, bracketed: boolean): { safe: boolean; bytes: Uint8Array } {
  bytes(input, data.length).set(data);
  return {
    safe: Boolean(fn("paste_is_safe")(input, data.length)),
    bytes: encoded((into, room, length) => fn("paste_encode")(input, data.length, Number(bracketed), into, room, length)),
  };
}

/** Both ends of a selection, counted from the oldest row, or `null` for none. */
export type PlainSelection = { start: [number, number]; end: [number, number]; rectangle: boolean } | null;

/** Selecting and searching with the WebAssembly library. Points are on the screen, counted from the oldest row. */
export class WasmSelecting {
  readonly #terminal: number;

  constructor(terminal: WasmTerminal) { this.#terminal = terminal.handle; }

  #ref(at: number, [x, y]: readonly [number, number]): void {
    putPoint(scratch, c.PointTag.SCREEN, x, y);
    ok(fn("terminal_grid_ref")(this.#terminal, scratch, at));
  }

  #read(at: number): PlainSelection {
    const end = (field: string): [number, number] => {
      ok(fn("terminal_point_from_grid_ref")(this.#terminal, at + offset("Selection", field), c.PointTag.SCREEN, scratch));
      return [view().getUint16(scratch + offset("PointCoordinate", "x"), true), view().getUint32(scratch + offset("PointCoordinate", "y"), true)];
    };
    return { start: end("start"), end: end("end"), rectangle: view().getUint8(at + offset("Selection", "rectangle")) !== 0 };
  }

  #selection(call: (out: number) => number): PlainSelection {
    const out = scratch + 512;
    return got(call(out)) ? this.#read(out) : null;
  }

  /** The options struct of one of the functions, with nothing but its references set. */
  #options(type: string, refs: Readonly<Record<string, readonly [number, number]>>): number {
    const at = scratch + 256, { size, fields } = types[`Ghostty${type}`]!;
    bytes(at, size).fill(0);
    view().setUint32(at + fields["size"]!.offset, size, true);
    for (const [name, point] of Object.entries(refs)) this.#ref(at + fields[name]!.offset, point);
    return at;
  }

  all(): PlainSelection { return this.#selection((out) => fn("terminal_select_all")(this.#terminal, out)); }
  word(ref: readonly [number, number]): PlainSelection {
    const options = this.#options("TerminalSelectWordOptions", { ref });
    return this.#selection((out) => fn("terminal_select_word")(this.#terminal, options, out));
  }
  wordBetween(start: readonly [number, number], end: readonly [number, number]): PlainSelection {
    const options = this.#options("TerminalSelectWordBetweenOptions", { start, end });
    return this.#selection((out) => fn("terminal_select_word_between")(this.#terminal, options, out));
  }
  line(ref: readonly [number, number]): PlainSelection {
    const options = this.#options("TerminalSelectLineOptions", { ref });
    return this.#selection((out) => fn("terminal_select_line")(this.#terminal, options, out));
  }
  output(ref: readonly [number, number]): PlainSelection {
    this.#ref(scratch + 256, ref);
    return this.#selection((out) => fn("terminal_select_output")(this.#terminal, scratch + 256, out));
  }

  /** A selection after some moves of its end, with its order and whether `point` is in it. */
  adjusted(start: readonly [number, number], end: readonly [number, number], rectangle: boolean, moves: readonly number[], point: readonly [number, number]) {
    const at = scratch + 256;
    bytes(at, types["GhosttySelection"]!.size).fill(0);
    this.#ref(at + offset("Selection", "start"), start);
    this.#ref(at + offset("Selection", "end"), end);
    view().setUint8(at + offset("Selection", "rectangle"), Number(rectangle));
    for (const move of moves) ok(fn("terminal_selection_adjust")(this.#terminal, at, move));
    ok(fn("terminal_selection_order")(this.#terminal, at, scratch));
    const order = view().getUint32(scratch, true);
    putPoint(scratch, c.PointTag.SCREEN, ...(point as [number, number]));
    ok(fn("terminal_selection_contains")(this.#terminal, at, scratch, scratch + 128));
    return { selection: this.#read(at), order, contains: view().getUint8(scratch + 128) !== 0 };
  }

  matches(needle: string): PlainSelection[] {
    const search = create("search_new", 7, this.#terminal), buffer = scratch + 256;
    putString(scratch, new TextEncoder().encode(needle));
    ok(fn("search_set")(search, c.SearchOption.NEEDLE, scratch));
    ok(fn("search_run")(search));
    bytes(buffer, types["GhosttySelectionBuffer"]!.size).fill(0);
    const { size } = types["GhosttySelection"]!, get = (): number => fn("search_get")(search, c.SearchData.MATCHES, buffer);
    let found: PlainSelection[] = [];
    if (get() === c.Result.OUT_OF_SPACE) {
      const count = view().getUint32(buffer + offset("SelectionBuffer", "len"), true), list = fn("wasm_alloc")(count * size);
      view().setUint32(buffer + offset("SelectionBuffer", "ptr"), list, true);
      view().setUint32(buffer + offset("SelectionBuffer", "cap"), count, true);
      ok(get());
      found = Array.from({ length: count }, (_, i) => this.#read(list + i * size));
      fn("wasm_free")(list, count * size);
    }
    fn("search_free")(search);
    return found;
  }
}

/** For wasm-helpers.ts. */
export { bytes, fn, offset, scratch, view };
