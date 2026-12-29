import { expect, test } from "bun:test";
import { Extras, Formatter, Mode, RenderState, Terminal, type Cell } from "../src/index.ts";
import { madeUpOutput, random, readRecording, RECORDINGS } from "./replay.ts";
import { plain, type PlainCell } from "./wasm.ts";

/** A cell as it looks. An untouched cell and a space look the same. */
const look = (cell: Cell): PlainCell => ({ ...plain(cell), text: cell.text || " " });

/** Writes `from.vt()` into a new terminal and compares the two. Returns whether the rows also belong together in the same way. */
function replay(from: Terminal): boolean {
  using to = new Terminal(from.cols, from.rows);
  using fromState = new RenderState();
  using toState = new RenderState();
  to.vtWrite(from.vt());
  from.scrollViewport("bottom");
  const a = fromState.update(from), b = toState.update(to);
  const underCursor = (x: number, y: number): boolean => from.isCursorPendingWrap && x === from.cursorX && y === from.cursorY;
  let wrapped = true;
  for (let y = 0; y < from.rows; y++) {
    for (let x = 0; x < from.cols; x++) {
      const cell = a.rows[y]!.cell(x), got = b.rows[y]!.cell(x);
      // Two places where the library leaves out a color: before a wide character that did not fit, and at the right edge
      // of an empty row that the cursor has just filled.
      if (cell.wide === "spacerHead" || (cell.text === "" && underCursor(x, y))) continue;
      if (!Bun.deepEquals(look(cell), look(got), true)) expect({ x, y, ...look(got) }).toEqual({ x, y, ...look(cell) });
      const link = from.gridRef({ space: "active", x, y }).hyperlinkUri;
      if (to.gridRef({ space: "active", x, y }).hyperlinkUri !== link) throw new Error(`the link at ${x}, ${y} is not ${link}`);
    }
    const flags = [from, to].map((terminal) => terminal.gridRef({ space: "active", x: 0, y }).row.isWrapped);
    if (flags[0] !== flags[1]) wrapped = false;
  }
  const rest = (terminal: Terminal) => ({
    modes: Object.values(Mode).filter((mode) => terminal.mode(mode)),
    cursor: [terminal.cursorX, terminal.cursorY, terminal.isCursorPendingWrap, terminal.isCursorVisible],
    colors: [terminal.fgColor, terminal.bgColor, terminal.cursorColor, terminal.colorPalette],
    screen: [terminal.activeScreen, terminal.pwd],
  });
  expect(rest(to)).toEqual(rest(from));
  return wrapped;
}

test.each(RECORDINGS)("vt() gives a second terminal the same screen at every step of %s", (name) => {
  const { cols, rows, events } = readRecording(name);
  using terminal = new Terminal(cols, rows);
  let wrapped = 0;
  for (const event of events) {
    if ("output" in event) terminal.vtWrite(event.output);
    else terminal.resize(event.cols, event.rows);
    terminal.scrollViewport({ delta: -3 }); // It restores what the program draws on, wherever this one is scrolled.
    if (replay(terminal)) wrapped++;
  }
  console.log(`${name}: the same after each of ${events.length} steps, and rows belong together the same way in ${wrapped}`);
  expect(wrapped / events.length).toBeGreaterThan(0.9);
}, 60_000);

test("vt() gives the same screen after output that no program would write", () => {
  for (let seed = 0; seed < 300; seed++) {
    const next = random(seed);
    using terminal = new Terminal(20 + next(30), 5 + next(10));
    // Emoji joining stays on. Text printed without it joins up when it is printed again with it.
    terminal.vtWrite("\x1b[?2027h" + madeUpOutput(next, 80).replaceAll("\x1b[?2027l", ""));
    try {
      replay(terminal);
    } catch (cause) {
      throw new Error(`seed ${seed}`, { cause });
    }
  }
}, 60_000);

test("vt() keeps the other terminal's theme, apart from the colors the program changed", () => {
  using from = new Terminal(10, 2);
  using to = new Terminal(10, 2);
  to.defaultFgColor = { r: 1, g: 1, b: 1 };
  to.defaultColorPalette = Array.from({ length: 256 }, () => ({ r: 2, g: 2, b: 2 }));
  from.defaultBgColor = { r: 9, g: 9, b: 9 };
  from.vtWrite("\x1b]4;5;rgb:0a/0b/0c\x07\x1b]12;#112233\x07text");
  to.vtWrite(from.vt());
  expect([to.fgColor, to.bgColor, to.cursorColor]).toEqual([{ r: 1, g: 1, b: 1 }, null, { r: 0x11, g: 0x22, b: 0x33 }]);
  expect([to.colorPalette[4], to.colorPalette[5]]).toEqual([{ r: 2, g: 2, b: 2 }, { r: 10, g: 11, b: 12 }]);
});

test("vt() restores the modes when the two terminals have different defaults", () => {
  using from = new Terminal(10, 3);
  using to = new Terminal(10, 3);
  from.setDefaultMode(Mode.GRAPHEME_CLUSTER, true);
  from.setDefaultMode(Mode.LINEFEED, true);
  to.setDefaultMode(Mode.WRAPAROUND, false);
  from.vtWrite("\u{1F468}\u200D\u{1F469}23456789abc");
  replay(from);
  to.vtWrite(from.vt());
  expect(to.text()).toBe(from.text());
  expect([Mode.GRAPHEME_CLUSTER, Mode.LINEFEED, Mode.WRAPAROUND].map((mode) => to.mode(mode))).toEqual([true, true, true]);
  from.setMode(Mode.LINEFEED, false);
  replay(from);
});

test("vt() draws on the screen in use when the modes say another", () => {
  const cases: [string, (terminal: Terminal) => void][] = [
    ["primary", (terminal) => terminal.vtWrite("main\x1b[?1049happ\x1b[?47l")],
    ["primary", (terminal) => terminal.vtWrite("main\x1b[?47happ\x1b[?1049l")],
    ["primary", (terminal) => { terminal.vtWrite("main"); for (const mode of [Mode.ALT_SCREEN_LEGACY, Mode.ALT_SCREEN, Mode.ALT_SCREEN_SAVE]) terminal.setMode(mode, true); }],
    ["alternate", (terminal) => { terminal.vtWrite("\x1b[?1049happ"); terminal.setMode(Mode.ALT_SCREEN_SAVE, false); }],
  ];
  for (const [screen, prepare] of cases) {
    using from = new Terminal(10, 3);
    using to = new Terminal(10, 3);
    prepare(from);
    to.vtWrite(from.vt());
    expect([from.activeScreen, to.activeScreen, to.text()]).toEqual([screen, screen, from.text()] as typeof screen[]);
    expect([to.cursorX, to.cursorY]).toEqual([from.cursorX, from.cursorY]);
  }
});

test("a long line that vt() restores is joined again by a wider terminal", () => {
  using from = new Terminal(10, 4);
  using to = new Terminal(10, 4);
  from.vtWrite("0123456789abcdef\r\nnext");
  to.vtWrite(from.vt());
  to.resize(20, 4);
  expect(to.text()).toBe("0123456789abcdef\nnext");
});

test("vt() keeps a wide character in place when the row it did not fit on was erased", () => {
  using from = new Terminal(10, 4);
  from.vtWrite("top\r\nabcdefghi\u4f60\x1b[2;9H\x1b[1K\x1b[4;1Hend");
  expect(from.text()).toBe("top\n\n\u4f60\nend");
  replay(from);
});

test("the folder cannot carry other sequences into vt()", () => {
  using from = new Terminal(10, 2);
  using to = new Terminal(10, 2);
  from.pwd = "file:///caf\u00e9";
  for (const bad of ["/x\x1b\\\x1b]2;title\x07", "/x\x07y", "/x\u009cy", "/x\ny"]) expect(() => { from.pwd = bad; }).toThrow("control characters");
  to.vtWrite(from.vt());
  expect([to.pwd, to.title, to.text()]).toEqual(["file:///caf\u00e9", "", ""]);
});

test("a Formatter with every extra restores history too", () => {
  using from = new Terminal(20, 3);
  using to = new Terminal(20, 3);
  for (let i = 0; i < 50; i++) from.vtWrite(`\x1b[3${i % 8}mline ${i}\r\n`);
  using formatter = new Formatter(from);
  formatter.emit = "vt";
  formatter.trim = false;
  formatter.extras = Extras.ALL;
  to.vtWrite(formatter.format());
  expect(to.totalRows).toBe(from.totalRows);
  for (let y = 0; y < from.totalRows; y++) {
    expect(plain(to.gridRef({ space: "screen", x: 6, y }).cell)).toEqual(plain(from.gridRef({ space: "screen", x: 6, y }).cell));
  }
});
