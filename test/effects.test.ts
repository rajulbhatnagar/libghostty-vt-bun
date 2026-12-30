import { describe, expect, test } from "bun:test";
import {
  Boundary, GhosttyError, Mode, report, Terminal, XtChecksumExtension, type ClipboardLocation, type MemoryUsage, type PasteSource, type ProgramStatus, type ProgressReport, type ResizeWindow, type SemanticPromptEvent, type UnknownSequence,
} from "../src/index.ts";
import * as c from "../src/generated.ts";
import { random } from "./replay.ts";
import { WasmEffects, wasmColorScheme, wasmModeReport, wasmSizeReport, type Told } from "./wasm-effects.ts";

const BEL = "\x07", ST = "\x1b\\";
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text), text = (data: Uint8Array): string => new TextDecoder().decode(data);
const base64 = (data: string): string => Buffer.from(data).toString("base64");

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof GhosttyError ? error.code : String(error);
  }
  return "no error";
}

/** A terminal that notes everything it tells, as the one in WebAssembly does. */
function listening(cols = 20, rows = 4) {
  const terminal = new Terminal(cols, rows), told: Told[] = [];
  const note = (name: string) => (from: Terminal, value: unknown): void => { expect(from).toBe(terminal); told.push([name, value]); };
  terminal.onPtyWrite((from, data) => note("ptyWrite")(from, text(data)));
  terminal.onProgressReport(note("progressReport"));
  terminal.onProgramStatus(note("programStatus"));
  terminal.onSemanticPrompt(note("semanticPrompt"));
  terminal.onResizeWindow(note("resizeWindow"));
  terminal.onUnknownSequence(note("unknownSequence"));
  return { terminal, told, [Symbol.dispose]: () => terminal.close() };
}

describe("what programs tell the terminal", () => {
  test("progress", () => {
    using terminal = new Terminal(20, 2);
    const reports: ProgressReport[] = [];
    terminal.onProgressReport((_, report) => { reports.push(report); });
    for (const report of ["1;42", "2;80", "2", "3", "4;10", "1;100", "1;999", "0", "7"]) terminal.vtWrite(`\x1b]9;4;${report}${BEL}`);
    expect(reports).toEqual([
      { state: "set", progress: 42 }, { state: "error", progress: 80 }, { state: "error", progress: null }, { state: "indeterminate", progress: null },
      { state: "pause", progress: 10 }, { state: "set", progress: 100 }, { state: "set", progress: 100 }, { state: "remove", progress: null },
    ]);
  });

  test("program status", () => {
    using terminal = new Terminal(20, 2);
    const all: ProgramStatus[] = [];
    terminal.onProgramStatus((_, status) => { all.push(status); });
    terminal.vtWrite(`\x1b]7501;state=blocked:kind=permission:app=terraform:msg=${base64("Apply caf\u00e9?")}${ST}`);
    terminal.vtWrite(`\x1b]7501;state=working:progress=30:id=build/test:title=${base64("Tests")}${BEL}\x1b]7501;state=clear${BEL}`);
    Bun.gc(true);
    const none = { kind: "none", progress: null, id: "", app: "", title: "", message: "" } as const;
    expect(all).toEqual([
      { ...none, state: "blocked", kind: "permission", app: "terraform", message: "Apply caf\u00e9?" }, { ...none, state: "working", progress: 30, id: "build/test", title: "Tests" }, { ...none, state: "clear" },
    ]);
  });

  test("the steps of a command", () => {
    using terminal = new Terminal(20, 6);
    const steps: SemanticPromptEvent[] = [];
    terminal.onSemanticPrompt((from, step) => { expect(from.cursorX).toBeNumber(); steps.push(step); });
    terminal.vtWrite(`\x1b]133;A${BEL}$ \x1b]133;P;k=r${BEL}\x1b]133;B${BEL}ls -l\x1b]133;C;cmdline_url=ls%20-l${BEL}\r\nfile\r\n\x1b]133;D;-3${BEL}\x1b]133;D${BEL}`);
    expect(steps.map(({ kind }) => kind)).toEqual(["promptStart", "promptStart", "inputStart", "outputStart", "commandEnd", "commandEnd"]);
    expect(steps[1]!.promptKind).toBe("right");
    expect(steps[3]).toEqual({ kind: "outputStart", promptKind: "primary", exitCode: null, command: "ls -l", error: "" });
    expect(steps.slice(4).map(({ exitCode }) => exitCode)).toEqual([-3, null]);
  });

  test("a window of another size, which the terminal does not take by itself", () => {
    using terminal = new Terminal(20, 2);
    const requests: ResizeWindow[] = [];
    terminal.onResizeWindow((_, request) => { requests.push(request); });
    terminal.vtWrite("\x1b[8;40;100t\x1b[8;;90t\x1b[8;30t");
    expect(requests).toEqual([{ kind: "grid", rows: 40, columns: 100 }, { kind: "grid", rows: null, columns: 90 }, { kind: "grid", rows: 30, columns: null }]);
    expect([terminal.cols, terminal.rows]).toEqual([20, 2]);
  });

  test("sequences the library does not know, once there is a limit", () => {
    using terminal = new Terminal(20, 2);
    const all: UnknownSequence[] = [], send = (): void => terminal.vtWrite(`\x1b]7400;status=busy${BEL}\x1b]7401;x${ST}\x1b_Zcustom${ST}\x1b]2;known${BEL}`);
    terminal.onUnknownSequence((_, sequence) => { all.push(sequence); });
    send();
    expect(all).toEqual([]);
    terminal.unknownMaxBytes = 6;
    send();
    terminal.unknownMaxBytes = 100;
    send();
    Bun.gc(true);
    expect(all.slice(0, 3).map(({ content, truncated }) => [text(content), truncated])).toEqual([["7400;s", true], ["7401;x", false], ["Zcusto", true]]);
    expect(all.slice(3)).toEqual([
      { kind: "osc", content: utf8("7400;status=busy"), truncated: false, terminator: "bel" }, { kind: "osc", content: utf8("7401;x"), truncated: false, terminator: "st" },
      { kind: "apc", content: utf8("Zcustom"), truncated: false },
    ]);
    terminal.unknownMaxBytes = 0;
    send();
    expect(all.length).toBe(6);
  });

  test("nothing is called after null, and an error comes out once all is written", () => {
    using opened = listening();
    const { terminal, told } = opened, all = `\x1b]9;4;3${BEL}\x1b]7501;state=idle${BEL}\x1b]133;A${BEL}\x1b[8;1;1t\x1b]7400;x${BEL}end`;
    terminal.unknownMaxBytes = 10;
    terminal.vtWrite(all);
    expect(told.map(([name]) => name)).toEqual(["progressReport", "programStatus", "semanticPrompt", "resizeWindow", "unknownSequence"]);
    const fail = (): never => { throw new Error("mine"); };
    for (const set of ["onProgressReport", "onProgramStatus", "onSemanticPrompt", "onResizeWindow", "onUnknownSequence"] as const) {
      terminal[set](fail);
      terminal.reset();
      expect(() => terminal.vtWrite(all)).toThrow("mine");
      expect(terminal.text()).toContain("end");
      terminal[set](null);
    }
    told.length = 0;
    terminal.vtWrite(all);
    expect(told).toEqual([]);
  });
});

describe("questions about the terminal", () => {
  test("an enquiry and the version, also with both set on many terminals", () => {
    const answers: string[] = [];
    const terminals = Array.from({ length: 5 }, (_, i) => {
      const terminal = new Terminal(20, 2);
      terminal.onPtyWrite((_, data) => { answers.push(text(data)); });
      if (i !== 3) terminal.onEnquiry(() => (i === 2 ? new Uint8Array([48 + i, 49]) : `caf\u00e9 ${i}`));
      if (i !== 4) terminal.onXtversion(() => (i === 1 ? "" : i === 2 ? null : `myterm \u4f60 ${i}`));
      return terminal;
    });
    for (const terminal of terminals) terminal.vtWrite("\x05\x1b[>q\x05");
    expect(answers).toEqual([
      "caf\u00e9 0", "\x1bP>|myterm \u4f60 0\x1b\\", "caf\u00e9 0", "caf\u00e9 1", "\x1bP>|libghostty\x1b\\", "caf\u00e9 1", "21", "\x1bP>|libghostty\x1b\\", "21", "\x1bP>|myterm \u4f60 3\x1b\\",
      "caf\u00e9 4", "\x1bP>|libghostty\x1b\\", "caf\u00e9 4",
    ]);
    answers.length = 0;
    terminals[0]!.onEnquiry(null);
    terminals[0]!.onXtversion(null);
    terminals[0]!.vtWrite("\x05\x1b[>q");
    expect(answers).toEqual(["\x1bP>|libghostty\x1b\\"]);
    for (const terminal of terminals) terminal.close();
  });

  test("an answer from inside another terminal's callback, and one that the collector would like to have", () => {
    using outer = new Terminal(20, 2);
    using inner = new Terminal(20, 2);
    const answers: string[] = [], long = "z".repeat(255);
    for (const [terminal, name] of [[outer, "outer"], [inner, "inner"]] as const) terminal.onPtyWrite((_, data) => { answers.push(`${name} ${text(data)}`); });
    inner.onEnquiry(() => { Bun.gc(true); return long; });
    outer.onEnquiry(() => { inner.vtWrite("\x05\x05"); Bun.gc(true); return "short"; });
    outer.vtWrite("\x05\x05");
    expect(answers).toEqual([`inner ${long}`, `inner ${long}`, "outer short", `inner ${long}`, `inner ${long}`, "outer short"]);
  });

  test("the longest answers arrive, and longer or wrong ones throw", () => {
    using terminal = new Terminal(20, 2);
    const answers: number[] = [];
    terminal.onPtyWrite((_, data) => { answers.push(data.length); });
    terminal.onEnquiry(() => "x".repeat(255));
    terminal.onXtversion(() => "y".repeat(281));
    terminal.vtWrite("\x05\x1b[>q");
    expect(answers).toEqual([255, 281 + 6]);
    const wrong = (value: unknown) => () => value as never;
    for (const value of ["x".repeat(256), new Uint8Array(256), "\u4f60".repeat(86), 5, {}, true]) {
      terminal.onEnquiry(wrong(value));
      expect(codeOf(() => terminal.vtWrite("\x05"))).toBe("InvalidValue");
    }
    for (const value of ["y".repeat(282), "\u4f60".repeat(94), "a\x1b\\b", "a\x07", "\x9c", 5, new Uint8Array(3)]) {
      terminal.onXtversion(wrong(value));
      expect(codeOf(() => terminal.vtWrite("\x1b[>q"))).toBe("InvalidValue");
    }
    expect(answers.length).toBe(2 + 7); // A program that asks for the version always gets one.
  });
});

test("the same as in WebAssembly, for made-up reports of every kind", () => {
  const next = random(7), pick = <T>(from: readonly T[]): T => from[next(from.length)]!, end = (): string => pick([BEL, ST]);
  const wasm = new WasmEffects(20, 4);
  using opened = listening();
  const { terminal, told } = opened;
  terminal.unknownMaxBytes = 40;
  wasm.setNumber("UNKNOWN_MAX_BYTES", 40);
  terminal.onEnquiry(() => "enquired");
  wasm.answer("ENQUIRY", "enquired");
  terminal.onXtversion(() => "myterm 1.0");
  wasm.answer("XTVERSION", "myterm 1.0");
  const words = ["", "a", "build/test", "caf\u00e9", "x".repeat(60), "a b;c", "%20%41"], number = (): string => String(pick([0, 1, 50, 100, 101, -1, 255, "", "x"]));
  const kinds = [
    () => `\x1b]9;4;${next(6)};${number()}${end()}`,
    () => `\x1b]7501;state=${pick(["idle", "working", "done", "blocked", "error", "clear", "odd"])}:progress=${number()}:kind=${pick(["permission", "question", "auth", "odd"])}:id=${pick(words)}:app=${pick(["cargo", "", "a b"])}:title=${base64(pick(words))}:msg=${base64(pick(words))}${end()}`,
    () => `\x1b]133;${pick(["A", "B", "C", "D", "P", "N", "I", "L", "Z"])}${pick(["", `;${number()}`, `;k=${pick(["i", "r", "c", "s", "z"])}`, `;cmdline=${pick(words)}`, `;cmdline_url=${pick(words)}`, `;${number()};err=${pick(words)}`])}${end()}`,
    () => `\x1b[8;${number()};${number()}t`, () => `\x1b]7${next(1000)};${pick(words)}${end()}`, () => `\x1b_Z${pick(words)}${ST}`, () => "\x05", () => "\x1b[>q", () => `${pick(words)}\r\n`, () => "\x1b", () => "\x18", () => "\x1bc",
  ];
  for (let i = 0; i < 3000; i++) {
    const output = pick(kinds)();
    terminal.vtWrite(output);
    wasm.vtWrite(output);
  }
  expect(told).toEqual(wasm.told);
  expect(new Set(told.map(([name]) => name)).size).toBe(6);
  expect(told.length).toBeGreaterThan(1000);
  wasm.close();
});

describe("vtWriteUntil", () => {
  test("finds the title in the middle of other output, and goes on after it", () => {
    using terminal = new Terminal(20, 2);
    const data = utf8(`ab\x1b]2;title${BEL}cd`);
    const start = terminal.vtWriteUntil(data, Boundary.OSC_START | Boundary.OSC_END)!;
    expect(start).toEqual({ consumed: 4, reached: Boundary.OSC_START, kind: "osc", introducer: "esc", end: null, byte: 0x5d });
    expect([terminal.text(), terminal.title]).toEqual(["ab", ""]);
    const end = terminal.vtWriteUntil(data.subarray(4), Boundary.OSC_START | Boundary.OSC_END | Boundary.GROUND)!;
    expect(end).toEqual({ consumed: 8, reached: Boundary.OSC_END | Boundary.GROUND, kind: "osc", introducer: null, end: "bel", byte: 7 });
    expect(text(data.subarray(4, 4 + end.consumed - 1))).toBe("2;title");
    expect(terminal.title).toBe("title");
    expect(terminal.vtWriteUntil(data.subarray(12), Boundary.OSC_START)).toBeNull();
    expect(terminal.text()).toBe("abcd");
  });

  test("the ground is a state, so it stops at once when it is there", () => {
    using terminal = new Terminal(20, 2);
    const stop = { consumed: 0, reached: Boundary.GROUND, kind: null, introducer: null, end: null, byte: null };
    expect(terminal.vtWriteUntil(utf8("abc"), Boundary.GROUND)).toEqual(stop);
    expect(terminal.vtWriteUntil(new Uint8Array(0), Boundary.GROUND)).toEqual(stop);
    expect(terminal.vtWriteUntil(new Uint8Array(0), Boundary.OSC_END)).toBeNull();
    expect(terminal.text()).toBe("");
    terminal.vtWrite("\x1b[3");
    expect(terminal.vtWriteUntil(utf8("1mred"), Boundary.GROUND)).toEqual({ ...stop, consumed: 2 });
  });

  test("a long input is the same as a short one, with a stop in any of its pieces", () => {
    using terminal = new Terminal(20, 2);
    for (const before of [0, 4090, 4095, 4096, 4097, 69_000, 69_632, 200_000]) {
      const stop = terminal.vtWriteUntil(utf8(`${"x".repeat(before)}\x1b]2;${before}${BEL}after`), Boundary.OSC_END);
      expect(stop).toMatchObject({ consumed: before + 5 + String(before).length, end: "bel" });
      expect(terminal.title).toBe(String(before));
    }
    expect(terminal.vtWriteUntil(utf8("y".repeat(200_000)), Boundary.OSC_END)).toBeNull();
    expect(terminal.text()).toStartWith("yyyy");
  });

  test("callbacks run only for what was written, and an error leaves the terminal at the stop", () => {
    using terminal = new Terminal(20, 2);
    let bells = 0;
    terminal.onBell(() => { bells++; });
    const data = utf8(`${BEL}\x1b]2;a${BEL}${BEL}${BEL}`);
    const { consumed } = terminal.vtWriteUntil(data, Boundary.OSC_END)!;
    expect(bells).toBe(1);
    terminal.vtWrite(data.subarray(consumed));
    expect(bells).toBe(3);
    terminal.onBell(() => { throw new Error("mine"); });
    expect(() => terminal.vtWriteUntil(utf8(`${BEL}\x1b]2;b${BEL}rest`), Boundary.OSC_END)).toThrow("mine");
    expect([terminal.title, terminal.text()]).toEqual(["b", ""]);
  });

  test("on another terminal, from inside a callback", () => {
    using outer = new Terminal(20, 2);
    using inner = new Terminal(20, 2);
    const stops: unknown[] = [];
    outer.onBell(() => { stops.push(inner.vtWriteUntil(utf8(`in\x1b]2;inner${BEL}`), Boundary.OSC_START)?.consumed, inner.vtWriteUntil(utf8(`${"i".repeat(100_000)}\x1b\\`), Boundary.OSC_END)?.end); });
    expect(outer.vtWriteUntil(utf8(`ab${BEL}\x1b]2;outer${BEL}cd`), Boundary.OSC_END)).toMatchObject({ consumed: 13, end: "bel", kind: "osc" });
    expect([stops, inner.text(), outer.title, outer.text()]).toEqual([[4, "stEsc"], "in", "outer", "ab"]);
  });

  test("the same stops as in WebAssembly, and in the end the same screen as with vtWrite", () => {
    const next = random(11), pieces = ["text", "\x1b]2;t", BEL, ST, "\x1b_Gi=1;AAAA", "\x1bP+q544e", "\x1bX", "\x1b^", "\x18", "\x1a", "\x9c", "\x90", "\x9d", "\x9f", "\x9b", "\x1b[31m", "\x1b", "\u4f60", "\xc2", "\r\n"];
    const wasm = new WasmEffects(20, 4);
    using terminal = new Terminal(20, 4);
    using plain = new Terminal(20, 4);
    const seen = new Set<string>();
    for (let i = 0; i < 1500; i++) {
      let data = Uint8Array.from(Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]!).join(""), (character) => { const code = character.charCodeAt(0); return code < 256 ? code : 63; });
      plain.vtWrite(data);
      const boundaries = 1 + next(127);
      for (let calls = 0; data.length > 0 && calls < 50; calls++) {
        const stop = terminal.vtWriteUntil(data, boundaries & (calls % 2 === 1 ? 126 : 127) || 2);
        expect<unknown>(stop).toEqual(wasm.vtWriteUntil(data, boundaries & (calls % 2 === 1 ? 126 : 127) || 2));
        seen.add(`${stop?.kind} ${stop?.introducer} ${stop?.end}`);
        data = data.subarray(stop?.consumed ?? data.length);
      }
    }
    expect(seen.size).toBeGreaterThan(18);
    plain.vtWrite(`\x18`);
    terminal.vtWrite(`\x18`);
    expect([terminal.text(), terminal.title]).toEqual([plain.text(), plain.title]);
    wasm.close();
  });

  test("wrong values, and data that is not what it was", () => {
    using terminal = new Terminal(20, 2);
    const data = utf8("x"), wrong = (value: unknown) => value as never;
    for (const given of ["text", null, undefined, [1], new Uint16Array(2)]) expect(codeOf(() => terminal.vtWriteUntil(wrong(given), Boundary.GROUND))).toBe("InvalidValue");
    for (const boundaries of [0, 128, -1, 1.5, wrong("1"), wrong(undefined)]) expect(codeOf(() => terminal.vtWriteUntil(data, boundaries))).toBe("InvalidValue");
    for (const change of [(buffer: ArrayBuffer) => buffer.resize(10), (buffer: ArrayBuffer) => { structuredClone(buffer, { transfer: [buffer] }); }]) {
      const buffer = new ArrayBuffer(100_000, { maxByteLength: 100_000 });
      new Uint8Array(buffer)[0] = 7;
      terminal.onBell(() => change(buffer));
      expect(codeOf(() => terminal.vtWriteUntil(new Uint8Array(buffer), Boundary.OSC_END))).toBe("InvalidValue");
    }
    terminal.onBell(null);
    terminal.vtWrite("fine");
    expect(terminal.text()).toBe("fine");
  });
});

test("continuation() is the part another terminal needs to go on", () => {
  using terminal = new Terminal(20, 2);
  expect(terminal.continuation()).toEqual(new Uint8Array(0));
  terminal.vtWrite("a\x1b[3");
  expect(codeOf(() => terminal.continuation())).toBe("MidSequence");
  terminal.vtWrite("1m");
  terminal.continuationMaxBytes = 100_000;
  const wasm = new WasmEffects(20, 2);
  wasm.setNumber("CONTINUATION_MAX_BYTES", 100_000);
  for (const cut of ["b\x1b[3", "\x18\u4f60".slice(0, 2) + "\x1b]2;half", `\x18\x1b]52;c;${"A".repeat(20_000)}`, "\x18\x1b", "\x18done"]) {
    terminal.vtWrite(cut);
    wasm.vtWrite(cut);
    expect<Uint8Array | null>(terminal.continuation()).toEqual(wasm.continuation());
  }
  terminal.vtWrite("\x1b]2;fi");
  using other = new Terminal(20, 2);
  other.vtWrite(terminal.continuation());
  other.vtWrite(`rst${BEL}`);
  expect(other.title).toBe("first");
  terminal.vtWrite("x".repeat(200_000));
  expect(codeOf(() => terminal.continuation())).toBe("MidSequence");
  wasm.close();
});

describe("memory", () => {
  const total = ({ primary, alternate }: MemoryUsage): number => primary.residentBytes + alternate.residentBytes;

  test("what the history takes, and less of it after compress", () => {
    using terminal = new Terminal(100, 24);
    terminal.scrollbackMaxBytes = null;
    const { memoryUsage: before } = terminal;
    expect(before.primary.pages).toBeGreaterThan(0);
    expect(before.alternate).toEqual({ pages: 0, virtualBytes: 0, residentBytes: 0, compressedPages: 0, compressedBytes: 0, imageBytes: 0 });
    for (let i = 0; i < 20_000; i++) terminal.vtWrite(`\x1b[3${i % 8}mline ${i} of some output\r\n`);
    const lines = terminal.selectAll()!.text(), full = terminal.memoryUsage, activity = terminal.compressionActivity;
    expect(total(full)).toBeGreaterThan(5 * total(before));
    if (!full.compressionSupported) return expect(terminal.compress("full")).toBe("unsupported");
    let steps = 1;
    while (terminal.compress("incremental") === "pending") steps++;
    const small = terminal.memoryUsage;
    expect(steps).toBeGreaterThan(10);
    expect(total(small)).toBeLessThan(total(full) / 4);
    expect(small.primary.compressedPages).toBeGreaterThan(10);
    expect(small.primary.compressedBytes).toBeLessThan(small.primary.residentBytes);
    expect(small.primary.pages).toBe(full.primary.pages);
    expect(terminal.compress("full")).toBe("complete");
    expect(terminal.selectAll()!.text()).toBe(lines);
    expect(total(terminal.memoryUsage)).toBeGreaterThan(total(small)); // Reading it brought it back.
    terminal.vtWrite("more\r\n".repeat(1000));
    expect(terminal.compressionActivity).not.toBe(activity);
  });

  test("the alternate screen and images have numbers of their own", () => {
    using terminal = new Terminal(20, 4);
    terminal.vtWrite(`\x1b_Ga=T,f=24,s=2,v=1,i=7;AAAAAAAA${ST}\x1b[?1049h`);
    const { primary, alternate } = terminal.memoryUsage;
    expect(primary.imageBytes).toBe(6);
    expect(alternate.pages).toBeGreaterThan(0);
  });

  test("a wrong mode", () => {
    using terminal = new Terminal(20, 4);
    for (const mode of ["some", undefined, 1, "toString"]) expect(codeOf(() => terminal.compress(mode as never))).toBe("InvalidValue");
  });
});

describe("settings", () => {
  const ask = (terminal: Terminal, question: string): string => {
    let answer = "";
    terminal.onPtyWrite((_, data) => { answer += text(data); });
    terminal.vtWrite(question);
    return answer;
  };

  test("titleReport and terminfoName", () => {
    using terminal = new Terminal(20, 2);
    expect([terminal.titleReport, terminal.terminfoName, terminal.unknownMaxBytes, terminal.apcMaxBytes, terminal.xtChecksumReport, terminal.xtChecksumExtension]).toEqual([false, "", 0, null, false, 0]);
    terminal.title = "secret";
    expect(ask(terminal, "\x1b[21t")).toBe("");
    terminal.titleReport = true;
    expect(ask(terminal, "\x1b[21t")).toBe("\x1b]lsecret\x1b\\");
    for (const bad of ["a\x1b\\\rls\r", "a\rb", "a\x07b", "a\u009cb"]) expect(codeOf(() => { terminal.title = bad; })).toBe("InvalidValue");
    expect(ask(terminal, "\x1b[21t")).toBe("\x1b]lsecret\x1b\\");
    terminal.titleReport = false;
    expect(ask(terminal, "\x1b[21t")).toBe("");
    terminal.title = "a\x1b\\\rls\r"; // Harmless while nobody can ask for it.
    expect(codeOf(() => { terminal.titleReport = true; })).toBe("InvalidValue");
    expect([terminal.titleReport, ask(terminal, "\x1b[21t")]).toEqual([false, ""]);
    terminal.title = "secret";
    const name = `\x1bP+q${Buffer.from("TN").toString("hex")}\x1b\\`, before = ask(terminal, name);
    terminal.terminfoName = "xterm-256color";
    expect(terminal.terminfoName).toBe("xterm-256color");
    expect(ask(terminal, name).toLowerCase()).toContain(Buffer.from("xterm-256color").toString("hex"));
    expect(codeOf(() => { terminal.terminfoName = "x".repeat(129); })).toBe("InvalidValue");
    expect(terminal.terminfoName).toBe("xterm-256color");
    terminal.terminfoName = "";
    expect(ask(terminal, name)).toBe(before);
  });

  test("checksums of the screen, only if allowed, the same as in WebAssembly", () => {
    using terminal = new Terminal(20, 2);
    const wasm = new WasmEffects(20, 2), request = "\x1b[7;1;1;1;2;20*y";
    for (const each of [terminal, wasm]) each.vtWrite("\x1b[1mA\x1b[m b\u4f60");
    expect(ask(terminal, request)).toBe("");
    terminal.xtChecksumReport = true;
    wasm.setNumber("XT_CHECKSUM_REPORT", 1);
    const { NO_NEGATE, NO_ATTRIBUTES, NO_OMIT_BLANKS, UNWRITTEN_AS_SPACES, FULL_CODEPOINTS } = XtChecksumExtension, all = new Set<string>();
    for (const extension of [0, NO_NEGATE, NO_ATTRIBUTES, NO_OMIT_BLANKS, UNWRITTEN_AS_SPACES, FULL_CODEPOINTS, NO_NEGATE | UNWRITTEN_AS_SPACES, 31]) {
      terminal.xtChecksumExtension = extension;
      wasm.setNumber("XT_CHECKSUM_EXTENSION", extension);
      wasm.vtWrite(request);
      const answer = ask(terminal, request);
      expect(answer).toBe(wasm.told.at(-1)![1] as string);
      expect(terminal.xtChecksumExtension).toBe(extension);
      all.add(answer);
    }
    expect(all.size).toBeGreaterThan(5);
    wasm.close();
  });

  test("apcMaxBytes keeps a long image out, and null lets it in again", () => {
    using terminal = new Terminal(20, 4);
    const image = `\x1b_Ga=T,f=24,s=100,v=1,i=7;${"A".repeat(400)}${ST}`, stored = (): number => { terminal.reset(); terminal.vtWrite(image); return terminal.memoryUsage.primary.imageBytes; };
    expect(stored()).toBe(300);
    terminal.apcMaxBytes = 100;
    expect([stored(), terminal.apcMaxBytes]).toEqual([0, 100]);
    terminal.apcMaxBytes = null;
    expect([stored(), terminal.apcMaxBytes]).toEqual([300, null]);
  });

  test("wrong values", () => {
    using terminal = new Terminal(20, 2);
    const wrong: Record<string, unknown[]> = {
      titleReport: [1, null], xtChecksumReport: ["yes", undefined], terminfoName: [null, 5], unknownMaxBytes: [-1, null, 0.5], apcMaxBytes: [-1, undefined, "5"], xtChecksumExtension: [32, -1, null],
    };
    for (const [name, all] of Object.entries(wrong)) for (const value of all) expect([name, value, codeOf(() => { (terminal as unknown as Record<string, unknown>)[name] = value; })]).toEqual([name, value, "InvalidValue"]);
    expect([terminal.titleReport, terminal.unknownMaxBytes]).toEqual([false, 0]);
  });
});

test("how the next character will look", () => {
  using terminal = new Terminal(20, 2);
  expect(terminal.cursorSgrStyle).toMatchObject({ bold: false, underline: "none", fgColor: null, bgColor: null, underlineColor: null });
  terminal.vtWrite("\x1b[1;3;4:3;31;48;2;1;2;3;58;5;0m");
  const style = terminal.cursorSgrStyle;
  terminal.vtWrite("\x1b[m");
  expect(style).toMatchObject({ bold: true, italic: true, faint: false, underline: "curly", fgColor: 1, bgColor: { r: 1, g: 2, b: 3 }, underlineColor: 0 });
});

test("whether the program wants the mouse with Shift held", () => {
  using terminal = new Terminal(20, 2);
  expect(terminal.mouseShiftCapture).toBeNull();
  terminal.vtWrite("\x1b[>1s");
  expect(terminal.mouseShiftCapture).toBe(true);
  terminal.vtWrite("\x1b[>0s");
  expect(terminal.mouseShiftCapture).toBe(false);
});

describe("paste with several kinds of data", () => {
  const image = new Uint8Array([137, 80, 78, 71, 0, 255]);
  const rich = (read: string[] = []) => ({ mimes: ["image/png", "text/plain", "text/html"], read: (mime: string) => { read.push(mime); return mime === "text/plain" ? "hello" : image; } });
  function open() {
    const terminal = new Terminal(20, 2), sent: string[] = [];
    terminal.onPtyWrite((_, data) => { sent.push(text(data)); });
    return { terminal, sent, [Symbol.dispose]: () => terminal.close() };
  }

  test("a program that knows nothing of it gets the text, read once", () => {
    using opened = open();
    const { terminal, sent } = opened, read: string[] = [];
    expect(terminal.paste(rich(read))).toBe(true);
    terminal.vtWrite("\x1b[?2004h");
    expect(terminal.paste(rich(read))).toBe(true);
    expect([sent.join("|"), read]).toEqual(["hello|\x1b[200~hello\x1b[201~", ["text/plain", "text/plain"]]);
    expect(terminal.paste({ mimes: ["image/png"], read: () => image })).toBe(false);
    expect(terminal.paste({ mimes: [], read: () => "x" })).toBe(false);
    expect(terminal.paste({ mimes: ["text/plain"], read: () => "" })).toBe(false);
    expect(terminal.paste({ mimes: ["text/plain"], read: () => utf8("bytes") })).toBe(true);
  });

  test("a program that asked for paste events hears the kinds, and gets the one it wants without a question", () => {
    using opened = open();
    const { terminal, sent } = opened, read: string[] = [], granted: boolean[] = [];
    terminal.setMode(Mode.PASTE_EVENTS, true);
    expect(terminal.paste(rich(read))).toBe(true); // There is no onClipboardRead, so there are no events.
    expect(sent.join("")).toBe("hello");
    terminal.onClipboardRead((_, request) => { granted.push(request.granted); return { contents: request.mimes.map((mime) => ({ mime, data: image })) }; });
    sent.length = read.length = 0;
    expect(terminal.paste(rich(read), { location: "primary" })).toBe(true);
    const event = sent.join("");
    expect(read).toEqual([]);
    expect(event).toContain(base64("image/png text/plain text/html\n"));
    expect(event).toContain("loc=primary");
    const password = /:pw=([^:;\x1b\x07]+)/.exec(event)![1]!;
    sent.length = 0;
    const ask = `\x1b]5522;type=read:loc=primary:pw=${password}:name=${base64("vim")};${base64("image/png")}${ST}`;
    terminal.vtWrite(ask);
    expect(granted).toEqual([true]);
    expect(sent.join("")).toContain(Buffer.from(image).toString("base64"));
    terminal.vtWrite(ask);
    expect(granted).toEqual([true, false]); // It counts for one read.
  });

  test("text typed or dropped is never an event, unless it says it is from the clipboard", () => {
    using opened = open();
    const { terminal, sent } = opened;
    terminal.setMode(Mode.PASTE_EVENTS, true);
    terminal.onClipboardRead(() => null);
    terminal.paste("one");
    terminal.paste(utf8("two"));
    terminal.paste(rich(), { source: "text" });
    expect(sent.join("|")).toBe("one|two|hello");
    terminal.paste("three", { source: "clipboard" });
    expect(sent.at(-1)).toContain("5522");
  });

  test("the same as in WebAssembly, for every choice", () => {
    const sources: PasteSource[] = ["clipboard", "text"], locations: ClipboardLocation[] = ["standard", "selection", "primary"];
    const hide = (sent: string): string => sent.replace(/:pw=[^:;\x1b\x07]+/g, ":pw=");
    for (const contents of [{ "text/plain": "a b" }, { "text/plain": "two\nlines" }, { "image/png": "x", "text/html": "<b>", "text/plain;charset=utf-8": "odd" }, { "text/html": "<b>" }, { "UTF8_STRING": "u", "STRING": "s" }, {}] as Record<string, string>[]) {
      for (const source of sources) for (const location of locations) for (const allowUnsafe of [false, true]) for (const modes of ["", "\x1b[?2004h", "\x1b[?5522h", "\x1b[?5522h\x1b[?2004h"]) {
        const wasm = new WasmEffects(20, 2);
        using opened = open();
        const { terminal, sent } = opened, read: string[] = [];
        wasm.allowClipboardRead();
        terminal.onClipboardRead(() => null);
        for (const each of [wasm, terminal]) each.vtWrite(modes);
        const mine = codeOf(() => { read.push(`pasted ${terminal.paste({ mimes: Object.keys(contents), read: (mime) => { read.push(mime); return contents[mime]!; } }, { source, location, allowUnsafe })}`); });
        // Without a source of random numbers, the WebAssembly file cannot make the password of an event.
        const theirs = wasm.paste(contents, sources.indexOf(source), [0, 1, 2][locations.indexOf(location)]!, allowUnsafe);
        if (theirs.result === c.Result.IO_ERROR) {
          expect([mine, hide(sent.join("")).includes("5522")]).toEqual(["no error", true]);
        } else {
          expect(mine).toBe(theirs.result === c.Result.REJECTED ? "Rejected" : "no error");
          expect(read).toEqual([...theirs.read, ...(theirs.result === c.Result.SUCCESS ? [`pasted ${theirs.pasted}`] : [])]);
          expect(sent.join("")).toBe(wasm.told.map(([, data]) => data).join(""));
        }
        wasm.close();
      }
    }
  });

  test("text that could run a command is refused here too", () => {
    using opened = open();
    const contents = { mimes: ["text/plain"], read: () => "rm x\n" };
    expect(codeOf(() => opened.terminal.paste(contents))).toBe("Rejected");
    expect(opened.sent).toEqual([]);
    expect(opened.terminal.paste(contents, { allowUnsafe: true })).toBe(true);
  });

  test("an error from read, and wrong values, send nothing", () => {
    using opened = open();
    const { terminal, sent } = opened, wrong = (value: unknown) => value as never;
    expect(() => terminal.paste({ mimes: ["text/plain"], read: () => { throw new Error("mine"); } })).toThrow("mine");
    for (const read of [() => null, () => 5, () => Promise.resolve("later")]) expect(codeOf(() => terminal.paste({ mimes: ["text/plain"], read: wrong(read) }))).toBe("InvalidValue");
    for (const contents of [null, 5, {}, { mimes: "text/plain", read: () => "x" }, { mimes: ["text/plain"] }, { mimes: [5], read: () => "x" }, { mimes: Array(2 ** 32 - 1), read: () => "x" }]) expect(codeOf(() => terminal.paste(wrong(contents)))).toBe("InvalidValue");
    for (const options of [null, { source: "mouse" }, { location: "left" }, { allowUnsafe: 1 }]) expect(codeOf(() => terminal.paste("x", wrong(options)))).toBe("InvalidValue");
    expect(codeOf(() => terminal.paste({ mimes: ["text/plain"], read: () => { terminal.close(); return "x"; } }))).toBe("InCallback");
    expect(sent).toEqual([]);
    expect(terminal.paste("fine")).toBe(true);
  });

  test("a paste from inside the read of another", () => {
    using a = open();
    using b = open();
    a.terminal.paste({ mimes: ["text/plain"], read: () => { b.terminal.paste({ mimes: ["text/plain"], read: () => "inner" }); Bun.gc(true); return "outer"; } });
    expect([a.sent, b.sent]).toEqual([["outer"], ["inner"]]);
  });
});

test("reports without a terminal, the same as in WebAssembly", () => {
  const sizes = [{ rows: 24, columns: 80, cellWidth: 9, cellHeight: 18 }, { rows: 0, columns: 0, cellWidth: 0, cellHeight: 0 }, { rows: 65535, columns: 65535, cellWidth: 4294967295, cellHeight: 4294967295 }];
  (["mode2048", "csi14T", "csi16T", "csi18T", "csi19T"] as const).forEach((kind, i) => { for (const size of sizes) expect(text(report.encodeSize(kind, size))).toBe(wasmSizeReport(i, size)); });
  expect(text(report.encodeSize("csi18T", sizes[0]!))).toBe("\x1b[8;24;80t");
  expect([report.encodeColorScheme("light"), report.encodeColorScheme("dark")].map(text)).toEqual([wasmColorScheme(0), wasmColorScheme(1)]);
  (["notRecognized", "set", "reset", "permanentlySet", "permanentlyReset"] as const).forEach((state, i) => { for (const mode of Object.values(Mode)) expect(text(report.encodeMode(mode, state))).toBe(wasmModeReport(mode, i)); });
  expect(text(report.encodeMode(Mode.BRACKETED_PASTE, "set"))).toBe("\x1b[?2004;1$y");
  const wrong = (value: unknown) => value as never;
  for (const run of [
    () => report.encodeSize(wrong("csi20T"), sizes[0]!), () => report.encodeSize("csi14T", wrong(null)), () => report.encodeSize("csi14T", { ...sizes[0]!, rows: -1 }), () => report.encodeSize("csi14T", wrong({})),
    () => report.encodeColorScheme(wrong("blue")), () => report.encodeMode(wrong(-1), "set"), () => report.encodeMode(Mode.INSERT, wrong("on")),
  ]) expect(codeOf(run)).toBe("InvalidValue");
});
