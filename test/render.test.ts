import { expect, test } from "bun:test";
import { RenderState, Terminal, type Cell, type Row, type Snapshot } from "../src/index.ts";
import { native, type Library } from "../src/library.ts";

function draw(output: string, cols = 20, rows = 3): Snapshot {
  using terminal = new Terminal(cols, rows);
  using state = new RenderState();
  terminal.vtWrite(output);
  return state.update(terminal);
}
const cell = (output: string, x = 0): Cell => draw(output).rows[0]!.cell(x);
const ys = (rows: readonly Row[]): number[] => rows.map((row) => row.y);
const text = (row: Row | undefined): string => row!.cells().map((c) => c.text).join("");

test("text, and empty cells", () => {
  const snapshot = draw("hi\r\n  there");
  expect(snapshot.rows.length).toBe(3);
  expect(snapshot.rows[1]!.cells().map((c) => c.text).slice(0, 8)).toEqual([" ", " ", "t", "h", "e", "r", "e", ""]);
  expect(snapshot.rows[2]!.cells().length).toBe(20);
  expect(cell("", 19)).toMatchObject({ x: 19, text: "", fgColor: null, bgColor: null, wide: "narrow" });
});

test("wide characters take two cells, and move whole to the next line", () => {
  const row = draw("\u4f60a").rows[0]!;
  expect([0, 1, 2].map((x) => [row.cell(x).text, row.cell(x).wide])).toEqual([["\u4f60", "wide"], ["", "spacerTail"], ["a", "narrow"]]);
  const wrapped = draw("abc\u4f60", 4, 2);
  expect(wrapped.rows[0]!.cell(3).wide).toBe("spacerHead");
  expect(wrapped.rows[1]!.cell(0).text).toBe("\u4f60");
});

test("joined emoji and accents stay whole", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  const row = draw(`\x1b[?2027h${family}e\u0301x`).rows[0]!;
  expect([0, 1, 2, 3].map((x) => row.cell(x).text)).toEqual([family, "", "e\u0301", "x"]);
});

test("a character with many accents", () => {
  const got = cell(`\x1b[?2027ha${"\u0301".repeat(200)}`).text;
  expect(got).toBe("a" + "\u0301".repeat(64)); // The library keeps 64. The first try has room for 32.
});

test("palette, exact, and default colors", () => {
  const palette = cell("\x1b[31;48;5;21mx");
  expect(palette.style.fgColor).toBe(1);
  expect(palette.style.bgColor).toBe(21);
  expect(palette.fgColor).toEqual({ r: 204, g: 102, b: 102 });
  expect(palette.bgColor).toEqual({ r: 0, g: 0, b: 255 });
  const exact = cell("\x1b[38;2;1;2;3;48;2;250;251;252mx");
  expect([exact.fgColor, exact.style.fgColor]).toEqual([{ r: 1, g: 2, b: 3 }, { r: 1, g: 2, b: 3 }]);
  expect(exact.bgColor).toEqual({ r: 250, g: 251, b: 252 });
  const black = cell("\x1b[38;2;0;0;0;48;5;0mx");
  expect([black.fgColor, black.style.bgColor]).toEqual([{ r: 0, g: 0, b: 0 }, 0]);
  expect(cell("\x1b[31mx\x1b[0my", 1).fgColor).toBeNull();
});

test("cells erased with a background color keep it", () => {
  expect(cell("\x1b[48;5;21m\x1b[K", 7)).toMatchObject({ text: "", bgColor: { r: 0, g: 0, b: 255 } });
  expect(cell("\x1b[48;2;9;8;7m\x1b[K", 7)).toMatchObject({ text: "", bgColor: { r: 9, g: 8, b: 7 } });
});

test("a palette change recolors text already on screen, but not old snapshots", () => {
  using terminal = new Terminal(5, 2);
  using state = new RenderState();
  terminal.vtWrite("\x1b[31mx");
  const before = state.update(terminal);
  before.clean();
  terminal.vtWrite("\x1b]4;1;#010203\x1b\\");
  const after = state.update(terminal);
  expect(after.rows[0]!.cell(0).fgColor).toEqual({ r: 1, g: 2, b: 3 });
  expect(before.rows[0]!.cell(0).fgColor).toEqual({ r: 204, g: 102, b: 102 });
});

test("each style on its own, and all together", () => {
  const names = ["bold", "faint", "italic", "blink", "inverse", "invisible", "strikethrough", "overline"] as const;
  const codes = [1, 2, 3, 5, 7, 8, 9, 53];
  const on = (sgr: string) => names.filter((name) => cell(`\x1b[${sgr}mx`).style[name]);
  names.forEach((name, i) => expect(on(String(codes[i]))).toEqual([name]));
  expect(on(codes.join(";"))).toEqual([...names]);
  expect(on("0")).toEqual([]);
});

test("underlines and their color", () => {
  const styles = ["0", "4", "4:2", "4:3", "4:4", "4:5"].map((sgr) => cell(`\x1b[${sgr}mx`).style.underline);
  expect(styles).toEqual(["none", "single", "double", "curly", "dotted", "dashed"]);
  expect(cell("\x1b[4mx").style.underlineColor).toBeNull();
  expect(cell("\x1b[4;58;5;9mx").style.underlineColor).toBe(9);
  expect(cell("\x1b[4;58;2;1;2;3mx").style.underlineColor).toEqual({ r: 1, g: 2, b: 3 });
});

test("row.data is packed as documented", () => {
  const data = draw("\x1b[1;4:3;31;48;2;1;2;3m\u4f60\x1b[0me\u0301").rows[0]!.data;
  expect([...data.subarray(0, 4)]).toEqual([0x4f60, 0x01000001, 0x02010203, 1 | (3 << 8) | (1 << 16)]);
  expect([...data.subarray(8, 12)]).toEqual([0x65, 0, 0, 1 << 20]);
  expect(data.length).toBe(80);
});

test("only changed rows are reported, until clean() is called", () => {
  using terminal = new Terminal(20, 5);
  using state = new RenderState();
  terminal.vtWrite("a\r\nb\r\nc\x1b[1;1H");
  const first = state.update(terminal);
  expect(ys(first.dirtyRows())).toEqual([0, 1, 2, 3, 4]);
  first.clean();
  expect(first.dirtyRows()).toEqual([]);
  const idle = state.update(terminal);
  expect(ys(idle.dirtyRows())).toEqual([]);
  expect(idle.rows).toBe(first.rows);

  terminal.vtWrite("\x1b[2;5Hx");
  state.update(terminal);
  terminal.vtWrite("\x1b[4;1Hy\x1b[2;1H");
  const both = state.update(terminal);
  expect(ys(both.dirtyRows())).toContain(1);
  expect(ys(both.dirtyRows())).toContain(3);
  expect(ys(both.dirtyRows())).not.toContain(4);
  expect(both.rows.map(text)).toEqual(["a", "bx", "c", "y", ""]);
  expect(both.rows[4]).toBe(first.rows[4]!);
  expect(text(first.rows[3])).toBe("");
  both.clean();

  terminal.resize(10, 3);
  const resized = state.update(terminal);
  expect(ys(resized.dirtyRows())).toEqual([0, 1, 2]);
  expect(resized.rows[0]!.cells().length).toBe(10);
});

test("one RenderState can move between terminals", () => {
  using a = new Terminal(5, 1);
  using b = new Terminal(5, 1);
  using state = new RenderState();
  a.vtWrite("a");
  b.vtWrite("b");
  const seen = [a, b, a, b].map((terminal) => {
    const snapshot = state.update(terminal);
    snapshot.clean();
    return text(snapshot.rows[0]);
  });
  expect(seen).toEqual(["a", "b", "a", "b"]);
});

test("two RenderStates on one terminal each see every change", () => {
  using terminal = new Terminal(5, 2);
  using a = new RenderState();
  using b = new RenderState();
  a.update(terminal).clean();
  b.update(terminal).clean();
  for (const letter of "xyz") {
    terminal.vtWrite(`\r${letter}`);
    for (const state of [a, b]) {
      const snapshot = state.update(terminal);
      expect(text(snapshot.rows[0])).toBe(letter);
      expect(ys(snapshot.dirtyRows())).toContain(0);
      snapshot.clean();
    }
  }
});

test.each(["ghostty_render_state_new", "ghostty_render_state_update"] as const)("no change is missed after %s fails", (name) => {
  using terminal = new Terminal(5, 1);
  using a = new RenderState();
  using b = new RenderState();
  terminal.vtWrite("old");
  a.update(terminal).clean();
  terminal.vtWrite("\rnew");
  b.update(terminal).clean(); // Takes the library's only mark of the change.
  const library = native() as { symbols: Library["symbols"] };
  const { symbols } = library;
  library.symbols = { ...symbols, [name]: () => -1 };
  try {
    expect(() => a.update(terminal)).toThrow("out of memory");
  } finally {
    library.symbols = symbols;
  }
  expect(text(a.update(terminal).rows[0])).toBe("new");
});

test("the alternate screen, and back", () => {
  using terminal = new Terminal(10, 1);
  using state = new RenderState();
  terminal.vtWrite("shell");
  state.update(terminal).clean();
  terminal.vtWrite("\x1b[?1049hvim");
  expect(text(state.update(terminal).rows[0]).trim()).toBe("vim");
  terminal.vtWrite("\x1b[?1049l");
  expect(text(state.update(terminal).rows[0])).toBe("shell");
});
