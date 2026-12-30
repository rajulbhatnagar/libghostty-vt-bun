import { describe, expect, test } from "bun:test";
import { GhosttyError, Mode, snapshot, Terminal } from "../src/index.ts";
import { pair } from "./pair.ts";
import { madeUpOutput, random, readRecording, RECORDINGS } from "./replay.ts";
import { WasmTerminal } from "./wasm.ts";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof GhosttyError ? error.code : String(error);
  }
  return "no error";
}

const load = (bytes: Uint8Array): Terminal => new snapshot.Decoder(bytes).decode();

/** Loads it the other way, one piece at a time. */
function loadInPieces(bytes: Uint8Array): Terminal {
  using loading = new snapshot.Decoder(bytes).ready();
  while (loading.next() !== null);
  return loading.terminal;
}

/** A terminal with a long history of every kind of cell. */
function long(rows: number): Terminal {
  const terminal = new Terminal(40, 10);
  terminal.scrollbackMaxBytes = 64 * 1024 * 1024;
  for (let i = 0; i < rows; i++) {
    terminal.vtWrite(`\x1b[3${i % 8};${i % 2 ? 1 : 4}mrow ${i}\x1b[0m \x1b[48;2;${i % 256};9;9m \x1b[m\u4f60\x1b]8;;https://example.com/${i % 50}\x07link\x1b]8;;\x07 e\u0301${i % 3 ? "" : " and more, so that this one wraps"}\r\n`);
  }
  return terminal;
}

/** Compares snapshots made by each library and loaded by the other. Returns how many cells were the same. Only the known loss of links is let through. */
function crossOver(native: Terminal, wasm: WasmTerminal, history: boolean): number {
  const ours = native.encodeSnapshot(), theirs = wasm.encodeSnapshot();
  let cells = 0;
  for (const both of [pair(native, WasmTerminal.fromSnapshot(ours)), pair(load(theirs), wasm, true), pair(loadInPieces(theirs), WasmTerminal.fromSnapshot(ours), true)]) {
    cells += both.check() + (history ? both.checkHistory() : 0);
    if (both.ours !== native) both.ours.close();
    if (both.theirs !== wasm) both.theirs.close();
  }
  return cells;
}

describe("a snapshot loads in the other library, native to WebAssembly and back", () => {
  test.concurrent.each(RECORDINGS)("at every step of %s", (name) => {
    const { cols, rows, events } = readRecording(name);
    using native = new Terminal(cols, rows);
    const wasm = new WasmTerminal(cols, rows);
    native.continuationMaxBytes = 1024;
    wasm.setSize("CONTINUATION_MAX_BYTES", 1024);
    let cells = 0;
    events.forEach((event, i) => {
      for (const terminal of [native, wasm]) {
        if ("output" in event) terminal.vtWrite(event.output);
        else terminal.resize(event.cols, event.rows);
      }
      cells += crossOver(native, wasm, i === events.length - 1);
    });
    wasm.close();
    console.log(`${name}: snapshots after ${events.length} steps, ${cells} cells the same`);
  }, 60_000);

  test("with a long history", () => {
    using native = long(3000);
    const wasm = WasmTerminal.fromSnapshot(native.encodeSnapshot());
    expect(native.scrollbackRows).toBeGreaterThan(3000);
    const cells = crossOver(native, wasm, true);
    wasm.close();
    console.log(`long history: ${native.totalRows} rows, ${cells} cells the same`);
  }, 60_000);

  // A gap in the library: docs/PLAN.md, "Gaps in the library". Once this fails because nothing is lost, take `linksMayBeLost` out.
  test("a snapshot from WebAssembly loses the links of a page that has only one or two, and no other way round does", () => {
    const kept = [1, 2, 3, 4, 50].map((links) => {
      using native = new Terminal(60, 4);
      const wasm = new WasmTerminal(60, 4);
      for (const terminal of [native, wasm]) {
        for (let i = 0; i < links; i++) terminal.vtWrite(`\x1b]8;;https://example.com/${i}\x07x\x1b]8;;\x07`);
      }
      const columns = Array.from({ length: links }, (_, x) => x);
      const inNative = (bytes: Uint8Array) => {
        using to = load(bytes);
        return columns.filter((x) => to.gridRef({ space: "active", x, y: 0 }).hyperlinkUri === `https://example.com/${x}`).length;
      };
      const inWasm = (bytes: Uint8Array) => {
        const to = WasmTerminal.fromSnapshot(bytes);
        const count = columns.filter((x) => to.gridCell(x, 0).link === `https://example.com/${x}`).length;
        to.close();
        return count;
      };
      const ours = native.encodeSnapshot(), theirs = wasm.encodeSnapshot();
      wasm.close();
      return [links, inNative(ours), inWasm(ours), inWasm(theirs), inNative(theirs)];
    });
    expect(kept).toEqual([[1, 1, 1, 1, 0], [2, 2, 2, 2, 0], [3, 3, 3, 3, 3], [4, 4, 4, 4, 4], [50, 50, 50, 50, 50]]);
  });

  test("after output that no program would write, cut anywhere", () => {
    for (let seed = 0; seed < 60; seed++) {
      const next = random(seed), cols = 20 + next(30), rows = 5 + next(10);
      const output = new TextEncoder().encode(madeUpOutput(next, 120)), cut = next(output.length);
      using native = new Terminal(cols, rows);
      native.continuationMaxBytes = 4096;
      native.vtWrite(output.subarray(0, cut));
      const bytes = native.encodeSnapshot(), both = pair(load(bytes), WasmTerminal.fromSnapshot(bytes));
      try {
        expect(both.ours.isVtGround).toBe(native.isVtGround);
        // The rest goes on in the middle of whatever was cut.
        for (const terminal of [native, both.ours, both.theirs]) terminal.vtWrite(output.subarray(cut));
        both.check();
        both.checkHistory();
        const first = pair(native, both.theirs);
        first.check();
        first.checkHistory();
      } catch (cause) {
        throw new Error(`seed ${seed}, cut at ${cut} of ${output.length}`, { cause });
      }
      both.close();
    }
  }, 60_000);
});

describe("saving and loading", () => {
  test("gives back everything a terminal has, and what it does not", () => {
    using from = new Terminal(30, 5);
    from.scrollbackMaxBytes = 1_000_000;
    from.scrollbackMaxLines = 5000;
    from.defaultFgColor = { r: 1, g: 2, b: 3 };
    from.defaultBgColor = { r: 4, g: 5, b: 6 };
    from.defaultColorPalette = Array.from({ length: 256 }, (_, i) => ({ r: i, g: 0, b: 0 }));
    from.continuationMaxBytes = 1000;
    from.resizePullScrollback = false;
    from.resize(30, 5, 8, 16);
    from.vtWrite("shell\r\n".repeat(20) + "\x1b]2;the title\x07\x1b]7;file:///tmp\x07\x1b]4;5;#0a0b0c\x07\x1b]12;#112233\x07\x1b]22;pointer\x07\x1b[?2004h\x1b[?1000h\x1b[>1u\x1b[?1049h\x1b[2;3Hfull screen\x1b[3");
    from.scrollViewport("top");
    using to = load(from.encodeSnapshot());
    const same = ["cols", "rows", "widthPx", "heightPx", "cursorX", "cursorY", "activeScreen", "isMouseTracking", "mouseShape", "kittyKeyboardFlags", "title", "pwd", "totalRows",
      "scrollbackMaxBytes", "scrollbackMaxLines", "isVtGround", "fgColor", "bgColor", "cursorColor", "colorPalette", "defaultFgColor", "defaultBgColor", "defaultCursorColor", "defaultColorPalette"] as const;
    for (const name of same) expect<unknown>([name, to[name]]).toEqual([name, from[name]]);
    for (const mode of Object.values(Mode)) expect([mode, to.mode(mode)]).toEqual([mode, from.mode(mode)]);
    expect([to.continuationMaxBytes, to.resizePullScrollback]).toEqual([0, true]);
    // The screen behind the full-screen program comes along, which vt() leaves out.
    for (const terminal of [from, to]) terminal.vtWrite("1mred\x1b[?1049l");
    expect(to.text()).toBe("shell\nshell\nshell\nshell");
    expect([to.totalRows, to.scrollbackRows]).toEqual([from.totalRows, from.scrollbackRows]);
    expect(to.totalRows).toBeGreaterThan(20);
  });

  test("the bytes belong to the caller, and the decoder has a copy of its own", () => {
    using from = long(500);
    const bytes = from.encodeSnapshot(), again = bytes.slice();
    using decoder = new snapshot.Decoder(bytes);
    from.vtWrite("\x1bc");
    expect(bytes).toEqual(again);
    bytes.fill(0);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    Bun.gc(true);
    using to = decoder.decode();
    expect(to.encodeSnapshot()).toEqual(again);
  });

  test("the usable screen first, then the history from the newest to the oldest", () => {
    using from = long(3000);
    const bytes = from.encodeSnapshot(), usable = snapshot.readyLength(bytes);
    expect(usable).toBeLessThan(bytes.length / 4);
    using loading = new snapshot.Decoder(bytes).ready();
    using to = loading.terminal;
    expect([loading.sourceOffset, loading.historyRowsPrimary, loading.historyRowsAlternate]).toEqual([usable, from.scrollbackRows, null]);
    expect(to.text()).toBe(from.text());
    expect(to.scrollbackRows).toBeLessThan(from.scrollbackRows / 2);
    let rows = to.scrollbackRows, last = Infinity;
    for (let progress; (progress = loading.next()) !== null;) {
      if (progress.kind !== "page") throw new Error("there are no images");
      expect([progress.screen, progress.rows > 0, progress.remaining < last]).toEqual(["primary", true, true]);
      last = progress.remaining;
      rows += progress.rows;
      expect(to.scrollbackRows).toBe(rows);
      expect(to.text()).toBe(from.text());
    }
    expect([last, rows, loading.sourceOffset, loading.next()]).toEqual([0, from.scrollbackRows, bytes.length, null]);
  });

  test("the usable part alone is enough to show the screen, and the end is seen before what follows it", () => {
    using from = long(2000);
    const bytes = from.encodeSnapshot(), usable = snapshot.readyLength(bytes);
    using part = new snapshot.Decoder(bytes.subarray(0, usable)).ready();
    expect(part.terminal.text()).toBe(from.text());
    expect(codeOf(() => part.next())).toBe("InvalidValue");
    expect(part.terminal.text()).toBe(from.text()); // Still good.
    part.terminal.close();
    expect(codeOf(() => new snapshot.Decoder(bytes.subarray(0, usable - 1)).ready())).toBe("InvalidValue");
    const more = new Uint8Array(bytes.length + 100).fill(7);
    more.set(bytes);
    using loading = new snapshot.Decoder(more).ready();
    while (loading.next() !== null);
    expect(loading.sourceOffset).toBe(bytes.length);
    expect(loading.terminal.totalRows).toBe(from.totalRows);
    loading.terminal.close();
  });

  test("a terminal can be used while its history loads", () => {
    using from = long(3000);
    using loading = new snapshot.Decoder(from.encodeSnapshot()).ready();
    using to = loading.terminal;
    loading.next();
    const ref = to.gridRef({ space: "active", x: 0, y: 0 });
    for (const terminal of [from, to]) terminal.vtWrite("typed meanwhile\r\n");
    while (loading.next() !== null);
    expect(codeOf(() => ref.text)).toBe("Stale");
    expect([to.totalRows, to.text()]).toEqual([from.totalRows, from.text()]);
    for (let y = 0; y < from.totalRows; y += 7) {
      const at = { space: "screen", x: 4, y } as const;
      expect(to.gridRef(at).text).toBe(from.gridRef(at).text);
    }
  });

  test("history that no longer fits after a resize is left out, and next() says so", () => {
    using from = long(3000);
    using loading = new snapshot.Decoder(from.encodeSnapshot()).ready();
    using to = loading.terminal;
    to.resize(50, 10);
    const progress = loading.next();
    expect(progress).toMatchObject({ kind: "page", rows: 0 });
    while (loading.next() !== null);
    expect(to.scrollbackRows).toBeLessThan(from.scrollbackRows / 2);
  });

  test("an image is a step of its own", () => {
    using from = new Terminal(20, 4);
    from.vtWrite("\x1b_Ga=T,f=24,s=2,v=1,i=7;AAAAAAAA\x1b\\");
    using loading = new snapshot.Decoder(from.encodeSnapshot()).ready();
    const steps = [];
    for (let progress; (progress = loading.next()) !== null;) steps.push(progress);
    expect(steps).toContainEqual({ screen: "primary", kind: "image", id: 7, frame: 1, bytes: 6 });
    loading.terminal.close();
  });

  test("compressHistory gives the same terminal", () => {
    using from = long(3000);
    const bytes = from.encodeSnapshot(), decoder = new snapshot.Decoder(bytes);
    expect(decoder.compressHistory).toBe(false);
    decoder.compressHistory = true;
    using to = decoder.decode();
    expect(to.encodeSnapshot()).toEqual(bytes);
  });

  test("vt() of a loaded terminal has the modes that were a default of the first one", () => {
    using from = new Terminal(20, 3);
    from.setDefaultMode(Mode.GRAPHEME_CLUSTER, true);
    from.vtWrite("\u{1F468}\u200D\u{1F469}x");
    using to = load(from.encodeSnapshot());
    using last = new Terminal(20, 3);
    last.vtWrite(to.vt());
    expect([last.mode(Mode.GRAPHEME_CLUSTER), last.cursorX, last.activeScreen]).toEqual([true, from.cursorX, "primary"]);
  });

  test("vt() of a loaded terminal does not change the size of the one that reads it", () => {
    using from = new Terminal(80, 3);
    from.vtWrite("\x1b[?40h\x1b[?3h"); // 132 columns, and then the window goes back to 80.
    from.resize(80, 3);
    from.vtWrite("x");
    using to = load(from.encodeSnapshot());
    using last = new Terminal(80, 3);
    last.vtWrite(to.vt());
    expect([last.cols, last.text()]).toEqual([80, "x"]);
    expect(to.vt()).toBe(from.vt());
  });

  test("vt() does not change the size either if Mode.ENABLE_MODE3 was a default", () => {
    using from = new Terminal(80, 3);
    from.setDefaultMode(Mode.ENABLE_MODE3, true);
    from.vtWrite("\x1b[?3h");
    from.resize(80, 3);
    from.vtWrite("x");
    using to = load(from.encodeSnapshot());
    for (const terminal of [from, to]) {
      using last = new Terminal(80, 3);
      last.vtWrite(terminal.vt());
      expect([last.cols, last.text(), last.cursorX, last.mode(Mode.ENABLE_MODE3)]).toEqual([80, "x", 1, true]);
    }
  });
});

describe("continuationMaxBytes", () => {
  test("saving in the middle of a sequence has an error of its own, and works again after it", () => {
    using terminal = new Terminal(20, 2);
    for (const [start, end] of [["\x1b", "[1m"], ["\x1b[3", "1m"], ["\x1b]2;tit", "le\x07"], ["\x1bP+q", "\x1b\\"], ["\x1b_Ga=q,i=1;AA", "AA\x1b\\"]] as const) {
      terminal.vtWrite(start);
      expect([start, terminal.isVtGround, codeOf(() => terminal.encodeSnapshot())]).toEqual([start, false, "MidSequence"]);
      terminal.vtWrite(end);
      expect([start, terminal.isVtGround, codeOf(() => terminal.encodeSnapshot())]).toEqual([start, true, "no error"]);
    }
    terminal.vtWrite(new Uint8Array([0xe4, 0xbd])); // Two of the three bytes of a character.
    expect(codeOf(() => terminal.encodeSnapshot())).toBe("MidSequence");
    terminal.vtWrite(new Uint8Array([0xa0]));
    using to = load(terminal.encodeSnapshot());
    expect(to.text()).toBe("\u4f60");
    terminal.close();
    expect(codeOf(() => terminal.encodeSnapshot())).toBe("Closed"); // A real failure has another code.
  });

  test("lets a terminal be saved in the middle of a sequence", () => {
    using terminal = new Terminal(20, 2);
    expect(terminal.continuationMaxBytes).toBe(0);
    terminal.vtWrite("a\x1b[3");
    expect(() => terminal.encodeSnapshot()).toThrow("continuationMaxBytes");
    terminal.continuationMaxBytes = 100; // Too late for what came before.
    expect(codeOf(() => terminal.encodeSnapshot())).toBe("MidSequence");
    terminal.vtWrite("1mb\x1b[3");
    expect(terminal.continuationMaxBytes).toBe(100);
    using to = load(terminal.encodeSnapshot());
    to.vtWrite("2mc");
    expect([to.text(), to.gridRef({ space: "active", x: 2, y: 0 }).style.fgColor]).toEqual(["abc", 2]);
  });

  test("readyLength() takes an unfinished sequence of any length, also one that a decoder needs a higher limit for", () => {
    using terminal = new Terminal(20, 2);
    terminal.continuationMaxBytes = 80 * 1024 * 1024;
    terminal.vtWrite(`\x1b]52;c;${"QUJD".repeat(17 * 1024 * 1024)}`);
    const bytes = terminal.encodeSnapshot(), usable = snapshot.readyLength(bytes);
    expect(codeOf(() => new snapshot.Decoder(bytes).ready())).toBe("LimitExceeded");
    const decoder = new snapshot.Decoder(bytes.subarray(0, usable));
    decoder.maxContinuationBytes = bytes.length;
    using loading = decoder.ready();
    expect(loading.sourceOffset).toBe(usable);
    loading.terminal.close();
  }, 60_000);

  test("readyLength() says that a snapshot is cut off, also in the middle of a long unfinished sequence", () => {
    using terminal = new Terminal(20, 2);
    terminal.continuationMaxBytes = 1024 * 1024;
    terminal.vtWrite(`\x1b]52;c;${"QUJD".repeat(100_000)}`);
    const bytes = terminal.encodeSnapshot();
    for (const length of [100_000, 300_000, bytes.length - 300]) expect([length, codeOf(() => snapshot.readyLength(bytes.subarray(0, length)))]).toEqual([length, "InvalidValue"]);
  });

  test("limits what is kept, and what a decoder takes", () => {
    using terminal = new Terminal(20, 2);
    terminal.continuationMaxBytes = 50;
    terminal.vtWrite(`\x1b]2;${"t".repeat(40)}`);
    const bytes = terminal.encodeSnapshot(), decoder = new snapshot.Decoder(bytes);
    expect(decoder.maxContinuationBytes).toBe(65 * 1024 * 1024);
    decoder.maxContinuationBytes = 20;
    expect(decoder.maxContinuationBytes).toBe(20);
    expect(codeOf(() => decoder.decode())).toBe("LimitExceeded");
    const retaining = new snapshot.Decoder(bytes);
    retaining.maxContinuationBytes = 60;
    retaining.retainContinuation = true;
    using to = retaining.decode();
    expect(to.continuationMaxBytes).toBe(60);
    expect(to.encodeSnapshot()).toEqual(bytes);
    terminal.vtWrite("t".repeat(20));
    expect(codeOf(() => terminal.encodeSnapshot())).toBe("MidSequence");
    terminal.vtWrite("\x07");
    expect(codeOf(() => terminal.encodeSnapshot())).toBe("no error");
    terminal.reset();
    expect(terminal.continuationMaxBytes).toBe(50);
    terminal.continuationMaxBytes = 0;
    terminal.vtWrite("\x1b[");
    expect(codeOf(() => terminal.encodeSnapshot())).toBe("MidSequence");
  });
});
