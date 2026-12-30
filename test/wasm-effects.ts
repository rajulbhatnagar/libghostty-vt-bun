// The official WebAssembly file again, for what programs tell the terminal, for writing up to a boundary, and for rows
// beyond the screen. It is a second copy of it, with a memory of its own, and like `wasm.ts` it reads every value plainly.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as c from "../src/generated.ts";

const file = join(import.meta.dir, "..", "build", "ghostty-vt.wasm");
if (!existsSync(file)) throw new Error(`${file} is missing. Run: bun scripts/fetch-wasm.ts`);

type Fn = (...args: (number | bigint)[]) => number;
interface Type { readonly size: number; readonly fields: Readonly<Record<string, { readonly offset: number }>> }

const { instance } = await WebAssembly.instantiate(readFileSync(file), { env: { log() {} } });
const { memory, __indirect_function_table: table } = instance.exports as unknown as { memory: WebAssembly.Memory; __indirect_function_table: WebAssembly.Table };
const fn = (name: string): Fn => (instance.exports as unknown as Record<string, Fn>)[`ghostty_${name}`] ?? (() => { throw new Error(`the WebAssembly file has no ghostty_${name}`); })();
const view = (): DataView => new DataView(memory.buffer); // Made again each time, because the memory moves when it grows.
const bytes = (at: number, length: number): Uint8Array => new Uint8Array(memory.buffer, at, length);
const u32 = (at: number): number => view().getUint32(at, true), flag = (at: number): boolean => view().getUint8(at) !== 0;

const types = ((): Readonly<Record<string, Type>> => {
  const at = fn("type_json")();
  return (JSON.parse(new TextDecoder().decode(bytes(at, bytes(at, memory.buffer.byteLength - at).indexOf(0)).slice())) as { types: Record<string, Type> }).types;
})();
const offset = (type: string, field: string): number => types[`Ghostty${type}`]!.fields[field]!.offset;
const sizeOf = (type: string): number => types[`Ghostty${type}`]!.size;

/** Never given back, as nothing here is. */
function allocate(size: number): number {
  const at = fn("wasm_alloc")(Math.max(size, 1));
  bytes(at, size).fill(0);
  return at;
}
const scratch = allocate(64 * 1024), numbers = allocate(256);

function ok(result: number): boolean {
  if (result !== c.Result.SUCCESS && result !== c.Result.NO_VALUE) throw new Error(`the WebAssembly library said ${result}`);
  return result === c.Result.SUCCESS;
}

const copyAt = (at: number): Uint8Array => bytes(u32(at + offset("String", "ptr")), u32(at + offset("String", "len"))).slice();
const textAt = (at: number): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(copyAt(at));

function putString(at: number, data: string | Uint8Array): void {
  const text = typeof data === "string" ? new TextEncoder().encode(data) : data, to = allocate(text.length);
  bytes(to, text.length).set(text);
  view().setUint32(at + offset("String", "ptr"), to, true);
  view().setUint32(at + offset("String", "len"), text.length, true);
}

/** Puts a function where the library can call it. WebAssembly only takes functions of its own kind, so it goes through a module that imports one and exports it. */
function callback(count: number, run: (...args: number[]) => number | void, hasResult = false): number {
  const module = new WebAssembly.Module(new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, //
    1, 4 + count + Number(hasResult), 1, 0x60, count, ...Array<number>(count).fill(0x7f), ...(hasResult ? [1, 0x7f] : [0]), //
    2, 7, 1, 1, 0x65, 1, 0x66, 0, 0, //
    7, 5, 1, 1, 0x66, 0, 0, //
  ]));
  return table.grow(1, new WebAssembly.Instance(module, { e: { f: run } }).exports["f"]);
}

export type Told = readonly [name: string, told: unknown];

const NAMES = {
  progress: ["remove", "set", "error", "indeterminate", "pause"], status: ["idle", "working", "done", "blocked", "error", "clear"], need: ["none", "permission", "question", "auth"],
  step: ["", "promptStart", "inputStart", "outputStart", "commandEnd"], prompt: ["primary", "right", "continuation", "secondary"], terminator: ["st", "bel"],
  kind: ["apc", "dcs", "osc"], introducer: ["esc", "c1"], end: ["stEsc", "stC1", "cancelled", "aborted", "bel"],
} as const;
const percent = (at: number): number | null => (view().getInt8(at) < 0 ? null : view().getInt8(at));

export class WasmEffects {
  readonly #terminal: number;
  /** Everything the callbacks were told, in order, in the form that this package tells it. */
  readonly told: Told[] = [];

  constructor(cols: number, rows: number) {
    ok(fn("terminal_new")(0, numbers, cols, rows));
    this.#terminal = u32(numbers);
    const tell = (option: "PROGRESS_REPORT" | "PROGRAM_STATUS" | "SEMANTIC_PROMPT" | "RESIZE_WINDOW" | "UNKNOWN_SEQUENCE", name: string, type: string, read: (at: (field: string) => number) => unknown): void =>
      this.#set(option, callback(3, (_terminal, _userdata, from) => { this.told.push([name, read((field) => from! + offset(type, field))]); }));
    this.#set("WRITE_PTY", callback(4, (_terminal, _userdata, at, length) => { this.told.push(["ptyWrite", new TextDecoder().decode(bytes(at!, length!).slice())]); }));
    tell("PROGRESS_REPORT", "progressReport", "TerminalProgressReport", (at) => ({ state: NAMES.progress[u32(at("state"))], progress: percent(at("progress")) }));
    tell("PROGRAM_STATUS", "programStatus", "TerminalProgramStatus", (at) => ({
      state: NAMES.status[u32(at("state"))], kind: NAMES.need[u32(at("kind"))], progress: percent(at("progress")), id: textAt(at("id")), app: textAt(at("app")), title: textAt(at("title")), message: textAt(at("message")),
    }));
    tell("SEMANTIC_PROMPT", "semanticPrompt", "TerminalSemanticPrompt", (at) => ({
      kind: NAMES.step[u32(at("kind"))], promptKind: NAMES.prompt[u32(at("prompt_kind"))], exitCode: flag(at("has_exit_code")) ? view().getInt32(at("exit_code"), true) : null, command: textAt(at("command")), error: textAt(at("error")),
    }));
    tell("RESIZE_WINDOW", "resizeWindow", "TerminalResizeWindow", (at) => {
      const side = (name: string): number | null => view().getUint16(at("value") + offset("TerminalResizeWindowGrid", name), true) || null;
      return { kind: "grid", rows: side("rows"), columns: side("columns") };
    });
    tell("UNKNOWN_SEQUENCE", "unknownSequence", "TerminalUnknownSequence", (at) => {
      const isOsc = u32(at("tag")) === c.TerminalUnknownSequenceTag.OSC, field = (name: string): number => at("value") + offset(isOsc ? "TerminalUnknownOscSequence" : "TerminalUnknownStringSequence", name);
      const sequence = { kind: isOsc ? "osc" : "apc", content: copyAt(field("content")), truncated: flag(field("truncated")) };
      return isOsc ? { ...sequence, terminator: NAMES.terminator[u32(field("terminator"))] } : sequence;
    });
  }

  /** What to answer to an enquiry and to a question about the version. Here the struct they return is written to an address that comes first. */
  answer(option: "ENQUIRY" | "XTVERSION", text: string): void {
    this.#set(option, callback(3, (out) => { putString(out!, text); }));
  }

  #set(option: keyof typeof c.TerminalOption, value: number): void { ok(fn("terminal_set")(this.#terminal, c.TerminalOption[option], value)); }

  setNumber(option: keyof typeof c.TerminalOption, value: number): void {
    view().setUint32(numbers, value, true);
    this.#set(option, numbers);
  }

  setString(option: "TERMINFO_NAME" | "TITLE", value: string): void {
    putString(numbers, value);
    this.#set(option, numbers);
  }

  vtWrite(data: string | Uint8Array): void {
    const all = typeof data === "string" ? new TextEncoder().encode(data) : data;
    for (let i = 0; i < all.length; i += 65536) {
      const part = all.subarray(i, i + 65536);
      bytes(scratch, part.length).set(part);
      fn("terminal_vt_write")(this.#terminal, scratch, part.length);
    }
  }

  vtWriteUntil(data: Uint8Array, boundaries: number): unknown {
    const at = (field: string): number => numbers + offset("TerminalWriteStop", field);
    bytes(scratch, data.length).set(data);
    view().setUint32(at("size"), sizeOf("TerminalWriteStop"), true);
    if (!ok(fn("terminal_vt_write_until")(this.#terminal, scratch, data.length, boundaries, numbers))) return null;
    const reached = u32(at("reached")), starts = (reached & 0b0101010) !== 0, ends = (reached & 0b1010100) !== 0;
    return {
      consumed: u32(at("consumed")), reached, kind: starts || ends ? NAMES.kind[u32(at("kind"))] : null, introducer: starts ? NAMES.introducer[u32(at("introducer"))] : null,
      end: ends ? NAMES.end[u32(at("end"))] : null, byte: starts || ends ? view().getUint8(at("byte")) : null,
    };
  }

  /** `null` if it was not kept. */
  continuation(): Uint8Array | null {
    const result = fn("terminal_continuation_buf")(this.#terminal, scratch, 65536, numbers);
    return result === c.Result.INVALID_VALUE ? null : (ok(result), bytes(scratch, u32(numbers)).slice());
  }

  /** A number or a bool. `null` if it is not set. */
  number(name: keyof typeof c.TerminalData): number | null {
    view().setUint32(numbers, 0, true);
    return ok(fn("terminal_get")(this.#terminal, c.TerminalData[name], numbers)) ? u32(numbers) : null;
  }

  resize(cols: number, rows: number): void { ok(fn("terminal_resize")(this.#terminal, cols, rows, 0, 0)); }
  scroll(delta: number): void {
    bytes(numbers, 24).fill(0);
    view().setUint32(numbers + offset("TerminalScrollViewport", "tag"), c.TerminalScrollViewportTag.DELTA, true);
    view().setInt32(numbers + offset("TerminalScrollViewport", "value"), delta, true);
    ok(fn("terminal_scroll_viewport")(this.#terminal, numbers));
  }

  /** What `terminal.paste()` does. Returns the library's result, whether something was pasted, and which kinds it read. */
  paste(contents: Readonly<Record<string, string>>, source: number, location: number, allowUnsafe: boolean): { result: number; pasted: boolean; read: string[] } {
    const mimes = Object.keys(contents), read: string[] = [], list = allocate(mimes.length * sizeOf("String")), paste = allocate(sizeOf("Paste")), at = (field: string): number => paste + offset("Paste", field);
    mimes.forEach((mime, i) => putString(list + i * sizeOf("String"), mime));
    const reader = callback(3, (_userdata, mime, writer) => {
      read.push(textAt(mime!));
      putString(numbers + 64, contents[read.at(-1)!]!);
      return (table.get(u32(writer! + offset("Writer", "write"))) as Fn)(u32(writer! + offset("Writer", "userdata")), u32(numbers + 64), u32(numbers + 64 + offset("String", "len")));
    }, true);
    for (const [field, value] of [["size", sizeOf("Paste")], ["location", location], ["source", source], ["mimes", list], ["mimes_len", mimes.length]] as const) view().setUint32(at(field), value, true);
    view().setUint32(at("reader") + offset("MimeReader", "read"), reader, true);
    view().setUint8(at("allow_unsafe"), Number(allowUnsafe));
    view().setUint32(numbers, 0, true);
    const result = fn("terminal_paste")(this.#terminal, paste, numbers);
    return { result, pasted: flag(numbers), read };
  }

  /** Lets programs read the clipboard, and so get paste events. Every read is told, and refused. */
  allowClipboardRead(): void {
    this.#set("CLIPBOARD_READ", callback(3, (_terminal, _userdata, from) => { this.told.push(["clipboardRead", flag(from! + offset("ClipboardRead", "granted"))]); }));
  }

  close(): void { fn("terminal_free")(this.#terminal); }

  get handle(): number { return this.#terminal; }
}

/** Reads rows of a terminal with some beyond the screen. */
export class WasmRows {
  readonly #state: number;
  readonly #iterator: number;
  readonly #cells: number;

  constructor(above: number, below: number) {
    ok(fn("render_state_new")(0, numbers));
    this.#state = u32(numbers);
    ok(fn("render_state_row_iterator_new")(0, numbers));
    this.#iterator = u32(numbers);
    ok(fn("render_state_row_cells_new")(0, numbers));
    this.#cells = u32(numbers);
    view().setUint16(numbers + offset("RenderStateOverscan", "above"), above, true);
    view().setUint16(numbers + offset("RenderStateOverscan", "below"), below, true);
    ok(fn("render_state_set")(this.#state, c.RenderStateOption.OVERSCAN, numbers));
  }

  /** The rows as they are now: where each is, which one it is, and its text. */
  update(terminal: WasmEffects): { above: number; below: number; rows: { y: number; id: string; text: string }[] } {
    ok(fn("render_state_update")(this.#state, terminal.handle));
    ok(fn("render_state_get")(this.#state, c.RenderStateData.OVERSCAN, numbers));
    const above = view().getUint16(numbers + offset("RenderStateOverscan", "above"), true), below = view().getUint16(numbers + offset("RenderStateOverscan", "below"), true);
    view().setUint32(numbers, this.#iterator, true);
    ok(fn("render_state_get")(this.#state, c.RenderStateData.ROW_ITERATOR, numbers));
    const rows = [];
    while (fn("render_state_row_iterator_next")(this.#iterator)) {
      const get = (data: number, at: number): void => { ok(fn("render_state_row_get")(this.#iterator, data, at)); };
      get(c.RenderStateRowData.VIEWPORT_Y, numbers);
      const y = view().getInt32(numbers, true);
      get(c.RenderStateRowData.ID, numbers);
      const id = `${view().getBigUint64(numbers, true)} ${view().getBigUint64(numbers + 8, true)}`;
      view().setUint32(numbers, this.#cells, true);
      get(c.RenderStateRowData.CELLS, numbers);
      let text = "";
      while (fn("render_state_row_cells_next")(this.#cells)) {
        view().setUint32(numbers + offset("Buffer", "ptr"), scratch, true);
        view().setUint32(numbers + offset("Buffer", "cap"), 4096, true);
        ok(fn("render_state_row_cells_get")(this.#cells, c.RenderStateRowCellsData.GRAPHEMES_UTF8, numbers));
        text += new TextDecoder().decode(bytes(scratch, u32(numbers + offset("Buffer", "len"))).slice());
      }
      rows.push({ y, id, text });
    }
    return { above, below, rows };
  }
}

const encoded = (encode: (at: number, room: number, length: number) => number): string => {
  ok(encode(scratch, 4096, numbers));
  return new TextDecoder().decode(bytes(scratch, u32(numbers)).slice());
};

export function wasmSizeReport(style: number, size: { rows: number; columns: number; cellWidth: number; cellHeight: number }): string {
  const at = numbers + 32, put = (field: string): number => at + offset("SizeReportSize", field);
  view().setUint16(put("rows"), size.rows, true);
  view().setUint16(put("columns"), size.columns, true);
  view().setUint32(put("cell_width"), size.cellWidth, true);
  view().setUint32(put("cell_height"), size.cellHeight, true);
  return encoded((into, room, length) => fn("size_report_encode")(style, at, into, room, length));
}
export const wasmColorScheme = (scheme: number): string => encoded((into, room, length) => fn("color_scheme_report_encode")(scheme, into, room, length));
export const wasmModeReport = (mode: number, state: number): string => encoded((into, room, length) => fn("mode_report_encode")(mode, state, into, room, length));
