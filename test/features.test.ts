import { describe, expect, test } from "bun:test";
import { CURSOR_STYLES } from "../src/cursor.ts";
import * as c from "../src/generated.ts";
import { Extras, Formatter, GhosttyError, Mode, RenderState, Terminal, type Rgb } from "../src/index.ts";

const text = (data: Uint8Array): string => new TextDecoder().decode(data);
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof GhosttyError ? error.code : String(error);
  }
  return "no error";
}
/** A terminal with numbered lines, the first ones in history. */
function lines(count: number, cols = 20, rows = 4): Terminal {
  const terminal = new Terminal(cols, rows);
  terminal.vtWrite(Array.from({ length: count }, (_, i) => `line ${i}`).join("\r\n"));
  return terminal;
}

describe("answers and callbacks", () => {
  test("answers go to onPtyWrite, and only there", () => {
    using terminal = new Terminal(20, 4);
    const answers: string[] = [];
    terminal.vtWrite("ab\x1b[6n");
    terminal.onPtyWrite((from, data) => { expect(from).toBe(terminal); answers.push(text(data)); });
    terminal.vtWrite("c\x1b[6n\x1b[5n\x1b[?2004$p");
    expect(answers).toEqual(["\x1b[1;4R", "\x1b[0n", "\x1b[?2004;2$y"]);
    terminal.onPtyWrite(null);
    terminal.vtWrite("\x1b[6n");
    expect(answers.length).toBe(3);
  });

  test("an answer can be kept, and the callback can feed another terminal", () => {
    using terminal = new Terminal(20, 4);
    using other = new Terminal(20, 4);
    const kept: Uint8Array[] = [];
    terminal.onPtyWrite((_, data) => { kept.push(data); other.vtWrite(data.map((byte) => (byte === 0x1b ? 0x65 : byte))); });
    for (let i = 1; i < 5; i++) terminal.vtWrite(`\x1b[${i};${i}H\x1b[6n`);
    Bun.gc(true);
    expect(kept.map(text)).toEqual(["\x1b[1;1R", "\x1b[2;2R", "\x1b[3;3R", "\x1b[4;4R"]);
    expect(other.text()).toBe("e[1;1Re[2;2Re[3;3Re[\n4;4R");
  });

  test("the title, when it changes", () => {
    using terminal = new Terminal(20, 4);
    const titles: string[] = [];
    terminal.onTitleChanged((from) => titles.push(from.title));
    terminal.vtWrite("\x1b]2;caf\u00e9 \u4f60\u597d\x07 \x1b]0;second\x1b\\");
    terminal.title = "mine";
    expect(titles).toEqual(["caf\u00e9 \u4f60\u597d", "second"]);
    expect(terminal.title).toBe("mine");
    terminal.title = "";
    expect(terminal.title).toBe("");
  });

  test("a notification, from both sequences that ask for one", () => {
    using terminal = new Terminal(20, 4);
    const shown: unknown[] = [];
    terminal.vtWrite("\x1b]9;nobody listens\x07");
    terminal.onDesktopNotification((from, notification) => { expect(from).toBe(terminal); shown.push(notification); });
    terminal.vtWrite("\x1b]9;caf\u00e9 is open\x07\x1b]777;notify;Build;done \u4f60\x1b\\");
    Bun.gc(true);
    expect(shown).toEqual([{ title: "", body: "caf\u00e9 is open" }, { title: "Build", body: "done \u4f60" }]);
    terminal.onDesktopNotification(null);
    terminal.vtWrite("\x1b]9;late\x07");
    expect(shown.length).toBe(2);
  });

  test("the size, when a program asks", () => {
    using terminal = new Terminal(80, 24);
    const answers: string[] = [];
    terminal.onPtyWrite((_, data) => answers.push(text(data)));
    terminal.vtWrite("\x1b[18t");
    terminal.onSize((from) => ({ rows: from.rows, columns: from.cols, cellWidth: 9, cellHeight: 18 }));
    terminal.vtWrite("\x1b[18t\x1b[14t\x1b[16t");
    terminal.onSize(() => null);
    terminal.vtWrite("\x1b[18t");
    expect(answers).toEqual(["\x1b[8;24;80t", "\x1b[4;432;720t", "\x1b[6;18;9t"]);
    // A program can also ask to be told about every resize.
    terminal.onSize(({ rows, cols }) => ({ rows, columns: cols, cellWidth: 1, cellHeight: 2 }));
    terminal.vtWrite("\x1b[?2048h");
    terminal.resize(100, 30, 1, 2);
    expect(answers.at(-1)).toBe("\x1b[48;30;100;60;100t");
  });

  test("an error in one is thrown by vtWrite, once all the input is in", () => {
    using terminal = new Terminal(20, 4);
    terminal.onPtyWrite(() => { throw new Error("answer"); });
    terminal.onTitleChanged(() => { throw new Error("title"); });
    expect(() => terminal.vtWrite("a\x1b[6nb")).toThrow("answer");
    expect(() => terminal.vtWrite("\x1b[6n\x1b]2;x\x07c")).toThrow(AggregateError);
    terminal.onSize(() => ({ rows: -1, columns: 1, cellWidth: 1, cellHeight: 1 }));
    expect(codeOf(() => terminal.vtWrite("\x1b[18td"))).toBe("InvalidValue");
    expect(terminal.text()).toBe("abcd");
  });
});

describe("history and scrolling", () => {
  test("scrolls to the ends, by rows, and to a row", () => {
    using terminal = lines(30);
    expect([terminal.totalRows, terminal.scrollbackRows, terminal.viewportActive]).toEqual([30, 26, true]);
    expect(terminal.scrollbar).toEqual({ total: 30, offset: 26, len: 4 });
    terminal.scrollViewport({ delta: -5 });
    expect(terminal.text()).toBe("line 21\nline 22\nline 23\nline 24");
    expect(terminal.viewportActive).toBe(false);
    terminal.vtWrite("\r\nmore"); // New output does not move the view.
    expect(terminal.text()).toStartWith("line 21\n");
    terminal.scrollViewport({ delta: 2 });
    expect(terminal.scrollbar.offset).toBe(23);
    terminal.scrollViewport("top");
    expect(terminal.text()).toStartWith("line 0\n");
    terminal.scrollViewport({ row: 10 });
    expect(terminal.text()).toStartWith("line 10\n");
    terminal.scrollViewport({ row: Number.MAX_SAFE_INTEGER });
    expect(terminal.viewportActive).toBe(true);
    terminal.scrollViewport({ delta: -Number.MAX_SAFE_INTEGER });
    expect(terminal.scrollbar.offset).toBe(0);
    terminal.scrollViewport("bottom");
    expect(terminal.text()).toEndWith("\nmore");
  });

  test("a taller window takes rows from the history, or not", () => {
    for (const pull of [true, false]) {
      using terminal = lines(30);
      expect(terminal.resizePullScrollback).toBe(true);
      terminal.resizePullScrollback = pull;
      terminal.reset();
      expect(terminal.resizePullScrollback).toBe(pull); // A reset leaves it.
      terminal.vtWrite(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n"));
      terminal.resize(20, 6);
      expect([terminal.scrollbackRows, terminal.text()]).toEqual(pull
        ? [24, "line 24\nline 25\nline 26\nline 27\nline 28\nline 29"]
        : [26, "line 26\nline 27\nline 28\nline 29"]);
    }
  });

  test("a RenderState shows the scrolled view, and no cursor when it is out of sight", () => {
    using terminal = lines(30);
    using state = new RenderState();
    const cursor = state.update(terminal).cursor;
    expect(cursor.viewport).toEqual({ x: 7, y: 3, atWideTail: false });
    terminal.scrollViewport("top");
    const snapshot = state.update(terminal);
    expect(snapshot.rows[2]!.cell(5).text).toBe("2");
    expect(snapshot.cursor.viewport).toBeNull();
    expect(cursor.viewport).not.toBeNull(); // Snapshots do not change.
  });

  test("by shell prompts", () => {
    using terminal = new Terminal(20, 4);
    for (let i = 0; i < 10; i++) terminal.vtWrite(`\x1b]133;A\x07$ \x1b]133;B\x07cmd${i}\r\n\x1b]133;C\x07${"out\r\n".repeat(5)}\x1b]133;D\x07`);
    terminal.scrollViewport({ deltaPrompt: -1 });
    expect(terminal.text()).toStartWith("$ cmd9\nout");
    terminal.scrollViewport({ deltaPrompt: -2 });
    const ref = (x: number) => terminal.gridRef({ space: "viewport", x, y: 0 });
    expect(terminal.text()).toStartWith("$ cmd7\nout");
    expect(ref(0).row.semanticPrompt).toBe("prompt");
    expect([ref(0), ref(2), terminal.gridRef({ space: "viewport", x: 0, y: 1 })].map(({ cell }) => cell.semanticContent)).toEqual(["prompt", "input", "output"]);
    terminal.vtWrite("\x1b]133;A\x07$ ");
    expect(terminal.isCursorAtPrompt).toBe(true);
  });

  test("the smaller of the two limits wins", () => {
    const kept = (bytes: number | null | undefined, rows: number | null | undefined): number => {
      using terminal = new Terminal(80, 24);
      if (bytes !== undefined) terminal.scrollbackMaxBytes = bytes;
      if (rows !== undefined) terminal.scrollbackMaxLines = rows;
      terminal.vtWrite("x\r\n".repeat(20_000));
      return terminal.scrollbackRows;
    };
    const byDefault = kept(undefined, undefined);
    expect(byDefault).toBeLessThan(2000);
    expect(kept(undefined, 10_000)).toBe(byDefault); // Raising one alone does nothing.
    const both = kept(100_000_000, 10_000);
    expect(both).toBeGreaterThan(9000);
    expect(both).toBeLessThanOrEqual(10_000);
    expect(kept(null, null)).toBe(20_001 - 24);
    expect(kept(0, null)).toBe(0);
  });

  test("the limits can be read back", () => {
    using terminal = new Terminal(80, 24);
    expect([terminal.scrollbackMaxBytes, terminal.scrollbackMaxLines]).toEqual([10_000, null]);
    terminal.scrollbackMaxBytes = null;
    terminal.scrollbackMaxLines = 500;
    expect([terminal.scrollbackMaxBytes, terminal.scrollbackMaxLines]).toEqual([null, 500]);
  });
});

describe("one cell at a time", () => {
  test("in every space", () => {
    using terminal = lines(30);
    terminal.scrollViewport({ row: 10 });
    const at = (space: "active" | "viewport" | "screen" | "history") => terminal.gridRef({ space, x: 5, y: 1 }).text + terminal.gridRef({ space, x: 6, y: 1 }).text;
    expect([at("active"), at("viewport"), at("screen"), at("history")]).toEqual(["27", "11", "1", "1"]);
    expect(codeOf(() => terminal.gridRef({ space: "active", x: 0, y: 4 }))).toBe("InvalidValue");
    expect(codeOf(() => terminal.gridRef({ space: "screen", x: 20, y: 0 }))).toBe("InvalidValue");
    expect(terminal.gridRef({ space: "screen", x: 0, y: 29 }).text).toBe("l");
  });

  test("text, colors, style, link, and protection", () => {
    using terminal = new Terminal(20, 4);
    terminal.vtWrite("\x1b[1;4:3;38;5;9;48;2;1;2;3;58;5;7m\x1b[1\"q\x1b]8;;https://example.com/\u00e9\x07e\u0301\x1b]8;;\x07\x1b[0m\x1b[0\"qx\u4f60\x1b[44m\x1b[K");
    const ref = terminal.gridRef({ space: "active", x: 0, y: 0 }), { cell } = ref;
    expect([ref.text, cell.text, cell.x, cell.wide]).toEqual(["e\u0301", "e\u0301", 0, "narrow"]);
    expect([cell.fgColor, cell.bgColor]).toEqual([terminal.colorPalette[9]!, { r: 1, g: 2, b: 3 }]);
    expect(ref.style).toMatchObject({ bold: true, italic: false, underline: "curly", underlineColor: 7, fgColor: 9 });
    expect([ref.hyperlinkUri, cell.isProtected]).toEqual(["https://example.com/\u00e9", true]);
    const at = (x: number) => terminal.gridRef({ space: "active", x, y: 0 });
    expect([at(1).text, at(1).hyperlinkUri, at(1).cell.isProtected]).toEqual(["x", null, false]);
    expect([at(2).cell.wide, at(3).cell.wide, at(3).text]).toEqual(["wide", "spacerTail", ""]);
    expect([at(4).text, at(4).cell.bgColor]).toEqual(["", terminal.colorPalette[4]!]);
    terminal.vtWrite("more"); // The cell is a copy, so it stays.
    expect([cell.text, cell.style.bold, cell.x]).toEqual(["e\u0301", true, 0]);
  });

  test("a very long link, and a character with many accents", () => {
    using terminal = new Terminal(20, 4);
    const uri = `https://example.com/${"x".repeat(1900)}`;
    terminal.vtWrite(`\x1b[?2027h\x1b]8;;${uri}\x07a${"\u0301".repeat(200)}`);
    const ref = terminal.gridRef({ space: "active", x: 0, y: 0 });
    expect(ref.hyperlinkUri).toBe(uri);
    expect(ref.text).toBe("a" + "\u0301".repeat(64));
  });

  test("rows that go on in the next", () => {
    using terminal = new Terminal(5, 4);
    terminal.vtWrite("1234567\r\nx");
    const rows = [0, 1, 2].map((y) => terminal.gridRef({ space: "active", x: 0, y }).row);
    expect(rows.map((row) => [row.isWrapped, row.isWrapContinuation])).toEqual([[true, false], [false, true], [false, false]]);
  });

  test("throws once anything changed", () => {
    using terminal = lines(30);
    const change: (() => unknown)[] = [
      () => terminal.vtWrite("x"), () => terminal.vtWrite(""), () => terminal.resize(10, 4), () => terminal.reset(), () => terminal.scrollViewport("top"),
      () => terminal.setMode(Mode.INSERT, true), () => { terminal.scrollbackMaxLines = 0; }, () => { terminal.title = "x"; },
    ];
    for (const run of change) {
      const ref = terminal.gridRef({ space: "active", x: 0, y: 0 });
      expect(ref.cell.wide).toBe("narrow");
      run();
      for (const use of [() => ref.cell, () => ref.row, () => ref.style, () => ref.text, () => ref.hyperlinkUri]) expect(codeOf(use)).toBe("Stale");
    }
    const ref = terminal.gridRef({ space: "active", x: 0, y: 0 });
    using state = new RenderState();
    state.update(terminal).clean();
    void [terminal.text(), terminal.vt(), terminal.title, terminal.mode(Mode.INSERT)];
    expect(codeOf(() => ref.cell)).toBe("no error"); // Reading changes nothing.
  });
});

describe("modes and other values", () => {
  test("modes, read and set", () => {
    using terminal = new Terminal(20, 4);
    expect([terminal.mode(Mode.WRAPAROUND), terminal.mode(Mode.BRACKETED_PASTE)]).toEqual([true, false]);
    terminal.vtWrite("\x1b[?2004h\x1b[4h");
    expect([terminal.mode(Mode.BRACKETED_PASTE), terminal.mode(Mode.INSERT)]).toEqual([true, true]);
    terminal.setMode(Mode.BRACKETED_PASTE, false);
    terminal.setDefaultMode(Mode.WRAPAROUND, false);
    expect([terminal.mode(Mode.BRACKETED_PASTE), terminal.mode(Mode.WRAPAROUND)]).toEqual([false, false]);
    terminal.reset();
    expect([terminal.mode(Mode.INSERT), terminal.mode(Mode.WRAPAROUND)]).toEqual([false, false]);
    expect(codeOf(() => terminal.setDefaultMode(Mode.ALT_SCREEN_SAVE, true))).toBe("InvalidValue");
    expect(codeOf(() => terminal.mode(999 as Mode))).toBe("InvalidValue");
  });

  test("Mode has every mode of the library, once", () => {
    expect(Object.values(Mode).sort((a, b) => a - b)).toEqual(Object.values(c.MODE).sort((a, b) => a - b));
  });

  test("the cursor", () => {
    using terminal = new Terminal(4, 3);
    using state = new RenderState();
    terminal.vtWrite("ab\r\n1234");
    expect([terminal.cursorX, terminal.cursorY, terminal.isCursorPendingWrap, terminal.isCursorVisible]).toEqual([3, 1, true, true]);
    expect(state.update(terminal).cursor).toMatchObject({ visible: true, visualStyle: "block" });
    terminal.vtWrite("\x1b[?25l\x1b[5 q\x1b[1;1H\u4f60\x1b[1;2H");
    expect(terminal.isCursorVisible).toBe(false);
    expect(state.update(terminal).cursor).toEqual({ viewport: { x: 1, y: 0, atWideTail: true }, visible: false, blinking: true, visualStyle: "bar" });
    terminal.vtWrite("\x1b[4 q");
    expect(state.update(terminal).cursor).toMatchObject({ visualStyle: "underline", blinking: false });
    expect(CURSOR_STYLES.map((name) => c.CursorStyle[name.replace(/[A-Z]/, "_$&").toUpperCase() as keyof typeof c.CursorStyle])).toEqual([0, 1, 2, 3]);
  });

  test("sizes, screens, and the state of the stream", () => {
    using terminal = new Terminal(20, 4);
    terminal.resize(30, 5, 9, 18);
    expect([terminal.cols, terminal.rows, terminal.widthPx, terminal.heightPx]).toEqual([30, 5, 270, 90]);
    expect([terminal.activeScreen, terminal.isMouseTracking, terminal.isVtGround, terminal.didVtProcessingError]).toEqual(["primary", false, true, false]);
    terminal.vtWrite("\x1b]7;file:///tmp/a%20b\x07\x1b[?1049h\x1b[?1000h\x1b[3");
    expect([terminal.activeScreen, terminal.isMouseTracking, terminal.isVtGround]).toEqual(["alternate", true, false]);
    expect(terminal.pwd).toBe("file:///tmp/a%20b");
    terminal.pwd = "elsewhere";
    expect(terminal.pwd).toBe("elsewhere");
  });

  test("a reset empties the screen and the history, and keeps the settings", () => {
    using terminal = lines(30);
    let bells = 0;
    terminal.onBell(() => bells++);
    terminal.scrollbackMaxLines = 99;
    terminal.vtWrite("\x1b[31m\x1b]2;title\x07");
    terminal.reset();
    terminal.vtWrite("\x07x");
    expect([terminal.text(), terminal.scrollbackRows, terminal.title, terminal.scrollbackMaxLines, terminal.cols, bells]).toEqual(["x", 0, "", 99, 20, 1]);
    expect(terminal.gridRef({ space: "active", x: 0, y: 0 }).style.fgColor).toBeNull();
  });

  test("a reset ends a sequence or character cut off in the middle", () => {
    for (const start of ["\x1b[3", "\x1b]2;tit", "\x1b]52;c;aGk", "\x1bP+q544e", "\x1b_Ga=q,i=1;AAAA", new Uint8Array([0xe4, 0xbd])]) {
      using terminal = new Terminal(20, 4);
      const calls: string[] = [];
      terminal.onTitleChanged(() => calls.push("title"));
      terminal.onPtyWrite((_, data) => calls.push(text(data)));
      terminal.vtWrite(start);
      expect(terminal.isVtGround).toBe(false);
      terminal.reset();
      expect(terminal.isVtGround).toBe(true);
      terminal.vtWrite("1mred");
      expect([terminal.text(), terminal.title, calls]).toEqual(["1mred", "", []]);
    }
  });

  test("a reset drops the program's colors and keeps the theme's", () => {
    using terminal = new Terminal(20, 4);
    terminal.defaultFgColor = { r: 1, g: 1, b: 1 };
    terminal.vtWrite("\x1b]10;#020202\x07\x1b]11;#020202\x07\x1b]12;#020202\x07");
    terminal.reset();
    expect([terminal.fgColor, terminal.bgColor, terminal.cursorColor]).toEqual([{ r: 1, g: 1, b: 1 }, null, null]);
  });

  test("colors: the theme's, and the program's over them", () => {
    using terminal = new Terminal(20, 4);
    using state = new RenderState();
    const color = (r: number, g: number, b: number): Rgb => ({ r, g, b });
    expect([terminal.fgColor, terminal.bgColor, terminal.cursorColor, terminal.defaultFgColor]).toEqual([null, null, null, null]);
    expect(state.update(terminal).colors.cursor).toBeNull();
    terminal.defaultFgColor = color(1, 2, 3);
    terminal.defaultBgColor = color(4, 5, 6);
    terminal.defaultCursorColor = color(7, 8, 9);
    const palette = Array.from({ length: 256 }, (_, i) => color(i, 255 - i, 7));
    terminal.defaultColorPalette = palette;
    terminal.vtWrite("\x1b]11;#ffeedd\x07\x1b]4;1;#010203\x07\x1b[31mx");
    expect([terminal.fgColor, terminal.bgColor, terminal.defaultBgColor, terminal.cursorColor]).toEqual([color(1, 2, 3), color(255, 238, 221), color(4, 5, 6), color(7, 8, 9)]);
    expect([terminal.colorPalette[1], terminal.defaultColorPalette[1], terminal.colorPalette[2]]).toEqual([color(1, 2, 3), palette[1]!, palette[2]!]);
    const { colors, rows } = state.update(terminal);
    expect([colors.foreground, colors.background, colors.cursor, colors.palette[1]]).toEqual([color(1, 2, 3), color(255, 238, 221), color(7, 8, 9), color(1, 2, 3)]);
    expect(rows[0]!.cell(0).fgColor).toEqual(color(1, 2, 3));
    for (const sequence of ["\x1b]10;#111111\x07", "\x1b]11;#222222\x07", "\x1b]12;#333333\x07"]) terminal.vtWrite(sequence);
    expect(state.update(terminal).colors).toMatchObject({ foreground: color(17, 17, 17), background: color(34, 34, 34), cursor: color(51, 51, 51) });
    state.update(terminal).clean();
    terminal.vtWrite("\x1b]11;#444444\x07");
    const changed = state.update(terminal);
    expect([changed.dirty, changed.dirtyRows().length, colors.background]).toEqual(["full", 0, color(255, 238, 221)]);
    terminal.defaultFgColor = null;
    terminal.vtWrite("\x1b]110\x07");
    expect(terminal.fgColor).toBeNull();
  });

  test("a snapshot has the text and background colors when only one is set, and after they are gone", () => {
    using terminal = new Terminal(20, 4);
    using state = new RenderState();
    const black = { r: 0, g: 0, b: 0 }, white = { r: 255, g: 255, b: 255 }, color = { r: 1, g: 2, b: 3 };
    const read = () => {
      const snapshot = state.update(terminal), { background, foreground } = snapshot.colors, { dirty } = snapshot;
      snapshot.clean();
      return [dirty, background, foreground];
    };
    expect(read()).toEqual(["full", black, white]);
    terminal.defaultBgColor = color;
    expect(read()).toEqual(["full", color, white]);
    terminal.defaultBgColor = null;
    expect(read()).toEqual(["full", black, white]);
    terminal.vtWrite("\x1b]10;#010203\x07");
    expect(read()).toEqual(["full", black, color]);
    terminal.vtWrite("\x1b]11;#040506\x07");
    expect(read()).toEqual(["full", { r: 4, g: 5, b: 6 }, color]);
    terminal.vtWrite("\x1b]110\x07\x1b]111\x07");
    expect(read()).toEqual(["full", black, white]);
    expect(read()).toEqual(["clean", black, white]);
    terminal.vtWrite("\x1b[?5h");
    expect(read()).toEqual(["full", white, black]);
  });

  test("a snapshot says how much changed", () => {
    using terminal = new Terminal(20, 4);
    using state = new RenderState();
    const first = state.update(terminal);
    expect([first.dirty, first.cols]).toEqual(["full", 20]);
    first.clean();
    expect(first.dirty).toBe("clean");
    expect(state.update(terminal).dirty).toBe("clean");
    terminal.vtWrite("x");
    expect(state.update(terminal).dirty).toBe("partial");
    terminal.resize(10, 4);
    state.update(terminal);
    terminal.vtWrite("y");
    expect(state.update(terminal).dirty).toBe("full"); // Until it is cleaned.
  });
});

describe("export", () => {
  test("text() is the screen, a line for each row", () => {
    using terminal = new Terminal(10, 5);
    expect(terminal.text()).toBe("");
    terminal.vtWrite("a  \r\n\r\n\x1b[1mbold\x1b[0m wraps on\r\n");
    expect(terminal.text()).toBe("a\n\nbold wraps\n on");
  });

  test("a Formatter has all the history, and its settings", () => {
    using terminal = lines(30);
    terminal.vtWrite("\r\n\x1b[1ma long line that wraps on  ");
    using formatter = new Formatter(terminal);
    expect([formatter.emit, formatter.unwrap, formatter.trim, formatter.extras]).toEqual(["plain", false, true, Extras.DEFAULT]);
    expect(formatter.format()).toStartWith("line 0\nline 1\n");
    expect(formatter.format()).toEndWith("line 29\na long line that wra\nps on");
    formatter.unwrap = true;
    formatter.trim = false;
    expect(formatter.format()).toEndWith("a long line that wraps on  ");
    formatter.emit = "vt";
    expect(formatter.format()).toContain("\x1b[1m");
    expect(formatter.format()).toContain("\x1b]4;0;");
    formatter.extras = Extras.NONE;
    expect(formatter.format()).not.toContain("\x1b]4;0;");
    formatter.extras = Extras.CURSOR | Extras.MODES;
    expect(formatter.format()).toEndWith("H");
    formatter.emit = "html";
    expect(formatter.format()).toContain("font-weight: bold");
    expect(formatter.extras).toBe(Extras.CURSOR | Extras.MODES);
  });

  test("a large history comes out whole", () => {
    using terminal = new Terminal(100, 24);
    terminal.scrollbackMaxBytes = null;
    terminal.vtWrite(`${"\u4f60".repeat(40)}\r\n`.repeat(20_000));
    using formatter = new Formatter(terminal);
    expect(formatter.format()).toBe(Array(20_000).fill("\u4f60".repeat(40)).join("\n"));
  });
});
