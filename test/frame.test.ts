// What an application that draws the terminal itself can keep from one frame to the next.
import { describe, expect, test } from "bun:test";
import { GhosttyError, RenderState, Terminal, type Row, type Snapshot } from "../src/index.ts";
import { random } from "./replay.ts";
import { WasmEffects, WasmRows } from "./wasm-effects.ts";

const text = (row: Row | undefined): string => row!.cells().map((cell) => cell.text).join("");
const lines = (from: number, to: number): string => Array.from({ length: to - from }, (_, i) => `line ${from + i}`).join("\r\n");

/** A drawing program in its shortest form: it keeps what it drew of each line, and counts what it has to draw. */
class Painter {
  readonly #kept = new Map<bigint, Uint32Array>();
  #colors: unknown;
  drawn: number[] = [];

  frame(snapshot: Snapshot): void {
    this.drawn = [];
    if (snapshot.colors !== this.#colors) this.#kept.clear();
    this.#colors = snapshot.colors;
    const ids = new Set<bigint>();
    for (const row of snapshot.rows) {
      ids.add(row.id);
      if (this.#kept.get(row.id) !== row.data) this.drawn.push(row.y);
      this.#kept.set(row.id, row.data);
    }
    for (const id of this.#kept.keys()) if (!ids.has(id)) this.#kept.delete(id);
    snapshot.clean();
  }
}

describe("rows keep their id and their array", () => {
  test("only new lines are drawn when the screen scrolls", () => {
    using terminal = new Terminal(20, 5);
    using state = new RenderState();
    const painter = new Painter(), frame = (output: string): number[] => { terminal.vtWrite(output); painter.frame(state.update(terminal)); return painter.drawn; };
    terminal.scrollbackMaxBytes = null;
    expect(frame(lines(0, 5))).toEqual([0, 1, 2, 3, 4]);
    expect(frame("")).toEqual([]);
    expect(frame("\r\nline 5")).toEqual([4]);
    expect(frame("\r\nline 6\r\nline 7")).toEqual([3, 4]);
    expect(frame("\x1b[2;1Hx")).toEqual([1]);
    expect(frame("\x1b[2;1Hx")).toEqual([]); // The library marks the row, and its cells are the same.
    terminal.scrollViewport({ delta: -2 });
    expect(frame("")).toEqual([0, 1]);
    terminal.scrollViewport("bottom");
    expect(frame("")).toEqual([3, 4]);
    expect(frame("\x1b]4;1;#010203\x1b\\")).toEqual([0, 1, 2, 3, 4]); // Another palette.
    expect(frame("\x1b]11;#010203\x1b\\")).toEqual([0, 1, 2, 3, 4]); // Another background.
    expect(frame("")).toEqual([]);
    terminal.resize(30, 5);
    expect(frame("")).toEqual([0, 1, 2, 3, 4]);
  });

  test("a change of anything in a cell gives a new array", () => {
    using terminal = new Terminal(10, 2);
    using state = new RenderState();
    let last = state.update(terminal).rows[0]!.data;
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", couple = "\u{1F468}\u200D\u{1F469}";
    for (const [output, changes] of [
      ["a", true], ["\ra", false], ["\r\x1b[1ma", true], ["\r\x1b[ma", true], ["\r\x1b[31ma", true], ["\r\x1b[4;58;5;1ma", true], ["\r\x1b[4;58;5;2ma", true], ["\r\x1b[4;58;5;2ma", false],
      [`\r\x1b[m\x1b[?2027h${family}`, true], [`\r${family}`, false], [`\r${couple}`, true], ["\r\x1b[2Ke\u0301", true], ["\re\u0300", true], ["\r\x1b[41m\x1b[K", true],
    ] as const) {
      terminal.vtWrite(output);
      const { data } = state.update(terminal).rows[0]!;
      expect([output, data !== last]).toEqual([output, changes]);
      last = data;
    }
  });

  test("an old snapshot stays as it was, also where it shares arrays", () => {
    using terminal = new Terminal(10, 3);
    using state = new RenderState();
    terminal.vtWrite("a\r\nb\r\nc");
    const before = state.update(terminal), ids = before.rows.map(({ id }) => id);
    terminal.vtWrite("\r\nd\x1b[1;1HB");
    const after = state.update(terminal);
    expect(after.rows.map(text)).toEqual(["B", "c", "d"]);
    expect(before.rows.map(text)).toEqual(["a", "b", "c"]);
    expect(before.rows.map(({ id }) => id)).toEqual(ids);
    expect(after.rows.map(({ id }) => ids.indexOf(id))).toEqual([1, 2, -1]);
    expect(after.rows[1]!.data).toBe(before.rows[2]!.data);
    expect(new Set([...ids, after.rows[2]!.id]).size).toBe(4);
    expect(ids.every((id) => id !== 0n)).toBe(true);
  });

  test("two readers of one terminal, and one reader of two", () => {
    using a = new Terminal(10, 2);
    using b = new Terminal(10, 2);
    using one = new RenderState();
    using two = new RenderState();
    a.vtWrite("same");
    b.vtWrite("same");
    const first = one.update(a), kept = first.rows.map(({ data }) => data);
    two.update(a);
    expect(one.update(a).rows.map(({ data }) => data)).toEqual(kept);
    expect(one.update(b).rows.map(text)).toEqual(["same", ""]);
    b.vtWrite("\rmore");
    expect(one.update(b).rows.map(text)).toEqual(["more", ""]);
    expect(one.update(a).rows.map(text)).toEqual(["same", ""]);
  });

  test("lines of other terminals and screens have other ids", () => {
    using a = new Terminal(10, 2);
    using b = new Terminal(10, 2);
    using state = new RenderState();
    const ids = (terminal: Terminal): bigint[] => state.update(terminal).rows.map(({ id }) => id);
    const primary = ids(a), other = ids(b);
    a.vtWrite("\x1b[?1049h");
    const alternate = ids(a);
    a.vtWrite("\x1b[?1049l");
    expect(ids(a)).toEqual(primary);
    a.vtWrite("\x1bc");
    const reset = ids(a);
    a.vtWrite("\x1b[?1049h");
    const again = ids(a);
    expect(ids(b)).toEqual(other);
    expect(ids(a)).toEqual(again);
    expect(new Set([...primary, ...other, ...alternate, ...reset, ...again]).size).toBe(10);
  });

  test("lines keep their array among very many, also when they are not where they were", () => {
    using terminal = new Terminal(10, 3);
    using state = new RenderState();
    terminal.scrollbackMaxBytes = null;
    terminal.vtWrite(lines(0, 2000));
    state.overscan = { above: 1000, below: 1000 };
    const before = new Map(state.update(terminal).rows.map((row) => [row.id, row.data]));
    terminal.scrollViewport({ delta: -500 });
    const { rows } = state.update(terminal), kept = rows.filter(({ id }) => before.has(id));
    expect(kept.length).toBe(1003);
    expect(kept.every(({ id, data }) => before.get(id) === data)).toBe(true);
  });

  test("the colors are the same object while none changes", () => {
    using terminal = new Terminal(10, 2);
    using state = new RenderState();
    const { colors } = state.update(terminal);
    terminal.vtWrite("\r\n\r\n\r\nx");
    expect(state.update(terminal).colors).toBe(colors);
    terminal.vtWrite("\x1b]12;red\x1b\\");
    expect(state.update(terminal).colors).not.toBe(colors);
  });
});

describe("overscan", () => {
  function scrolled() {
    const terminal = new Terminal(10, 3), state = new RenderState();
    terminal.vtWrite(lines(0, 10));
    return { terminal, state, [Symbol.dispose]: () => { state.close(); terminal.close(); } };
  }

  test("rows above and below, as many as there are", () => {
    using both = scrolled();
    const { terminal, state } = both, seen = (): unknown[] => { const { rows, overscan } = state.update(terminal); return [overscan.above, overscan.below, rows.map((row) => `${row.y} ${text(row)}`).join()]; };
    expect(state.overscan).toEqual({ above: 0, below: 0 });
    expect(seen()).toEqual([0, 0, "0 line 7,1 line 8,2 line 9"]);
    state.overscan = { above: 1, below: 2 };
    expect(state.overscan).toEqual({ above: 1, below: 2 });
    expect(seen()).toEqual([1, 0, "-1 line 6,0 line 7,1 line 8,2 line 9"]);
    terminal.scrollViewport({ delta: -1 });
    expect(seen()).toEqual([1, 1, "-1 line 5,0 line 6,1 line 7,2 line 8,3 line 9"]);
    terminal.scrollViewport("top");
    expect(seen()).toEqual([0, 2, "0 line 0,1 line 1,2 line 2,3 line 3,4 line 4"]);
    state.overscan = { above: 0, below: 0 };
    expect(seen()).toEqual([0, 0, "0 line 0,1 line 1,2 line 2"]);
  });

  test("a changed row has its place on the screen, and the cursor too", () => {
    using both = scrolled();
    const { terminal, state } = both;
    state.overscan = { above: 2, below: 0 };
    state.update(terminal).clean();
    terminal.vtWrite("\x1b[2;1Hchange");
    const snapshot = state.update(terminal);
    expect(snapshot.dirty).toBe("partial");
    expect(snapshot.dirtyRows().map(text)).toContain("change");
    expect(snapshot.dirtyRows().find((row) => text(row) === "change")!.y).toBe(1);
    expect(snapshot.cursor.viewport!.y).toBe(1);
    expect(snapshot.rows[3]!.y).toBe(1);
  });

  test("scrolling smoothly over a row draws just the one that comes in", () => {
    using both = scrolled();
    const { terminal, state } = both, painter = new Painter();
    state.overscan = { above: 1, below: 1 };
    terminal.scrollViewport({ delta: -1 });
    painter.frame(state.update(terminal));
    for (const [delta, drawn] of [[-1, [-1]], [-1, [-1]], [1, [3]], [-2, [-1, 0]]] as const) {
      terminal.scrollViewport({ delta });
      painter.frame(state.update(terminal));
      expect(painter.drawn).toEqual([...drawn]);
    }
  });

  test("it stays when the reader moves between terminals", () => {
    using both = scrolled();
    using other = new Terminal(10, 3);
    const { terminal, state } = both;
    state.overscan = { above: 1, below: 0 };
    for (let i = 0; i < 3; i++) {
      expect(state.update(terminal).overscan.above).toBe(1);
      expect(state.update(other).overscan.above).toBe(0);
    }
  });

  test("the same rows and ids as in WebAssembly, for made-up output", () => {
    const next = random(5), wasm = new WasmEffects(12, 5), theirs = new WasmRows(3, 2), seen = new Set<string>();
    let expected: string[] = [], keptLonger = 0;
    using terminal = new Terminal(12, 5);
    using state = new RenderState();
    terminal.scrollbackMaxBytes = null;
    state.overscan = { above: 3, below: 2 };
    wasm.setNumber("SCROLLBACK_MAX_BYTES", 0xffffffff);
    const before = new Map<string, Uint32Array>();
    for (let i = 0; i < 1500; i++) {
      const at = `\x1b[${1 + next(5)};1H`;
      const output = [`${at}t${next(100)}`, "\r\nnew", `${at}\x1b[L`, `${at}\x1b[M`, "\x1b[2;4r\x1b[4;1H\n\x1b[r", "\x1b[2J", "\x1b[?1049h", "\x1b[?1049l", "", `${at}\x1b[1mbold`, `${at}\x1b[T`, "\x1b[3J"][next(12)]!;
      for (const each of [terminal, wasm]) each.vtWrite(output);
      if (next(3) === 0) {
        const delta = next(9) - 4;
        terminal.scrollViewport({ delta });
        wasm.scroll(delta);
      }
      if (next(40) === 0) {
        const cols = 8 + next(8), rows = 3 + next(4);
        for (const each of [terminal, wasm]) each.resize(cols, rows);
      }
      const ours = state.update(terminal), other = theirs.update(wasm);
      const mine = { ...ours.overscan, rows: ours.rows.map((row) => ({ y: row.y, text: text(row), id: `${row.id & 0xffffffffffffffffn} ${(row.id >> 64n) & 0xffffffffffffffffn}` })) };
      // Where the library changes the id of a row it does not mark as changed, ours stays.
      const dirty = new Set(ours.dirtyRows());
      expected = other.rows.map(({ id }, n) => ours.dirty === "full" || dirty.has(ours.rows[n]!) ? id : expected[n]!);
      other.rows.forEach(({ id }, n) => { if (id !== expected[n]) keptLonger++; });
      expect(mine).toEqual({ ...other, rows: other.rows.map((row, n) => ({ ...row, id: expected[n]! })) });
      expect(new Set(expected).size).toBe(expected.length);
      expected.forEach((id) => seen.add(id));
      ours.clean();
      // The same array only ever stands for the same line with the same cells.
      ours.rows.forEach((row, n) => {
        const { id } = mine.rows[n]!, old = before.get(id);
        if (old !== undefined) expect(old === row.data).toBe(Bun.deepEquals(old, row.data));
      });
      before.clear();
      ours.rows.forEach((row, n) => before.set(mine.rows[n]!.id, row.data));
    }
    expect(seen.size).toBeGreaterThan(200);
    expect(keptLonger).toBeGreaterThan(0);
    wasm.close();
  });

  test("wrong values, and after close", () => {
    const state = new RenderState(), codeOf = (run: () => unknown): string => { try { run(); return "no error"; } catch (error) { return (error as GhosttyError).code; } };
    for (const value of [null, 5, {}, { above: 1 }, { above: -1, below: 0 }, { above: 0, below: 65536 }, { above: 0.5, below: 0 }]) expect(codeOf(() => { state.overscan = value as never; })).toBe("InvalidValue");
    expect(state.overscan).toEqual({ above: 0, below: 0 });
    state.overscan = { above: 65535, below: 65535 };
    using terminal = new Terminal(10, 3);
    expect(state.update(terminal).rows.length).toBe(3);
    state.close();
    expect([codeOf(() => state.overscan), codeOf(() => { state.overscan = { above: 0, below: 0 }; }), codeOf(() => { state.overscan = { above: 0, get below() { state.close(); return 1; } }; })]).toEqual(["Closed", "Closed", "Closed"]);
  });
});
