import { describe, expect, test } from "bun:test";
import * as c from "../src/generated.ts";
import { Formatter, GhosttyError, RenderState, Search, SelectionGesture, Terminal, type GridRef, type Point, type Selection, type SelectionAdjustment, type SelectionOrder } from "../src/index.ts";
import { madeUpOutput, random, readRecording, RECORDINGS } from "./replay.ts";
import { WasmSelecting, WasmTerminal, type PlainSelection } from "./wasm.ts";

const camel = (name: string): string => name.toLowerCase().replace(/_(.)/g, (_, next: string) => next.toUpperCase());
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof GhosttyError ? error.code : String(error);
  }
  return "no error";
}
function open(output: string, cols = 20, rows = 4): Terminal {
  const terminal = new Terminal(cols, rows);
  terminal.vtWrite(output);
  return terminal;
}
const at = (terminal: Terminal, x: number, y: number, space: Point["space"] = "screen"): GridRef => terminal.gridRef({ space, x, y });
/** Both ends, counted from the oldest row. */
function plain(terminal: Terminal, selection: Selection | null): PlainSelection {
  if (selection === null) return null;
  const end = (ref: GridRef): [number, number] => { const { x, y } = terminal.pointFromGridRef(ref, "screen")!; return [x, y]; };
  return { start: end(selection.start), end: end(selection.end), rectangle: selection.rectangle };
}

describe("selections", () => {
  test("words, lines, and everything", () => {
    using terminal = open("one two-three (four)\r\n\r\n  a line that goes on past the edge  \r\nlast");
    expect(terminal.selectWord(at(terminal, 5, 0))!.text()).toBe("two-three");
    expect(terminal.selectWord(at(terminal, 5, 0), { boundaryCodepoints: " -" })!.text()).toBe("two");
    expect(terminal.selectWord(at(terminal, 5, 0), { boundaryCodepoints: "" })!.text()).toBe("one two-three (four)");
    expect(terminal.selectWord(at(terminal, 3, 1))).toBeNull();
    using gap = open("\x1b[1;6Hword");
    expect(gap.selectWordBetween(at(gap, 0, 0), at(gap, 19, 0))!.text()).toBe("word");
    expect(terminal.selectWordBetween(at(terminal, 0, 1), at(terminal, 5, 1))).toBeNull();
    const line = terminal.selectLine(at(terminal, 3, 3))!;
    expect([line.text(), plain(terminal, line)]).toEqual(["a line that goes on past the edge", { start: [2, 2], end: [14, 3], rectangle: false }]);
    expect(terminal.selectLine(at(terminal, 3, 0), { whitespace: "one" })!.text()).toBe(" two-three (four)");
    expect(terminal.selectLine(at(terminal, 3, 1))).toBeNull();
    expect(terminal.selectAll()!.text()).toBe("one two-three (four)\n\n  a line that goes on past the edge\nlast");
    using empty = open("");
    expect(empty.selectAll()).toBeNull();
  });

  test("ranges and blocks, their order, and what is in them", () => {
    using terminal = open("abcdef\r\nghijkl\r\nmnopqr");
    const range = terminal.select(at(terminal, 4, 0), at(terminal, 1, 1)), block = terminal.select(at(terminal, 4, 0), at(terminal, 1, 1), true);
    expect([range.text(), block.text()]).toEqual(["ef\ngh", "bcde\nhijk"]);
    expect([range.rectangle, block.rectangle, range.order(), block.order()]).toEqual([false, true, "forward", "mirroredForward"]);
    expect(range.equals(block)).toBe(false);
    expect(range.equals(terminal.select(at(terminal, 4, 0), at(terminal, 1, 1)))).toBe(true);
    const inside = (selection: Selection, x: number, y: number): boolean => selection.contains({ space: "screen", x, y });
    expect([inside(range, 5, 0), inside(range, 2, 0), inside(range, 0, 1), inside(block, 5, 0), inside(block, 2, 0), inside(block, 0, 1), inside(range, 0, 99)])
      .toEqual([true, false, true, false, true, false, false]);
    const back = terminal.select(at(terminal, 1, 1), at(terminal, 4, 0));
    expect([back.order(), back.text(), back.start.text, back.end.text]).toEqual(["reverse", "ef\ngh", "h", "e"]);
    expect([back.toOrdered("forward").start.text, back.start.text]).toEqual(["e", "h"]);
  });

  test("the end moves, whichever end it is", () => {
    using terminal = open("abcdef\r\nghijkl\r\nmnopqr");
    const selection = terminal.select(at(terminal, 1, 1), at(terminal, 3, 1));
    const moves: [SelectionAdjustment, string][] = [["right", "hijk"], ["endOfLine", "hijkl"], ["beginningOfLine", "gh"], ["down", "hijkl\nm"], ["up", "gh"], ["home", "abcdef\ngh"], ["end", "hijkl\nmnopqr"]];
    expect(moves.map(([move]) => { selection.adjust(move); return [move, selection.text()]; })).toEqual(moves);
  });

  test("the output of a command", () => {
    using terminal = open("\x1b]133;A\x07$ \x1b]133;B\x07ls\r\n\x1b]133;C\x07file 1\r\nfile 2\r\n\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07");
    expect(terminal.selectOutput(at(terminal, 0, 1))!.text()).toBe("file 1\nfile 2");
    expect(terminal.selectOutput(at(terminal, 0, 0))).toBeNull();
    expect(terminal.selectLine(at(terminal, 3, 0), { semanticPromptBoundary: true })!.text()).toBe("ls");
    expect(terminal.selectLine(at(terminal, 3, 0))!.text()).toBe("$ ls");
  });

  test("what the terminal shows as selected follows its text", () => {
    using terminal = open("first\r\nsecond\r\nthird");
    using state = new RenderState();
    const shown = () => state.update(terminal).rows.map(({ selection }) => (selection === null ? null : [selection.startX, selection.endX]));
    expect([terminal.selection, ...shown()]).toEqual([null, null, null, null, null]);
    terminal.selection = terminal.select(at(terminal, 3, 0), at(terminal, 2, 1));
    state.update(terminal).clean();
    expect(shown()).toEqual([[3, 19], [0, 2], null, null]);
    expect(state.update(terminal).dirty).toBe("clean");
    terminal.vtWrite("\r\n4\r\n5");
    expect([terminal.selection!.text(), ...shown()]).toEqual(["st\nsec", [0, 2], null, null, null]);
    state.update(terminal).clean();
    terminal.selection = null;
    expect([terminal.selection, state.update(terminal).dirty !== "clean", ...shown()]).toEqual([null, true, null, null, null, null]);
    terminal.selection = terminal.selectWord(at(terminal, 0, 2));
    terminal.reset();
    expect(terminal.selection).toBeNull();
  });

  test("a snapshot row keeps its selection, and only the rows that change are new", () => {
    using terminal = open("a\r\nb\r\nc\r\nd");
    using state = new RenderState();
    terminal.selection = terminal.select(at(terminal, 0, 1), at(terminal, 0, 2));
    const before = state.update(terminal);
    before.clean();
    terminal.vtWrite("\x1b[4;5Hx");
    const after = state.update(terminal);
    expect([after.dirtyRows().map(({ y }) => y), after.rows[1] === before.rows[1], after.rows[2]!.selection]).toEqual([[3], true, { startX: 0, endX: 0 }]);
    terminal.selection = null;
    state.update(terminal);
    expect(before.rows[2]!.selection).toEqual({ startX: 0, endX: 0 });
  });

  test("a Formatter can write only a selection, and throws once that is stale", () => {
    using terminal = open("\x1b[1mbold\x1b[0m plain\r\nmore");
    using formatter = new Formatter(terminal);
    formatter.selection = terminal.selectWord(at(terminal, 0, 0));
    expect(formatter.format()).toBe("bold");
    formatter.emit = "vt";
    expect(formatter.format()).toContain("\x1b[1mbold");
    expect(formatter.format()).not.toContain("plain");
    formatter.selection!.adjust("endOfLine");
    expect(formatter.format()).toContain("plain");
    terminal.vtWrite("!");
    expect(codeOf(() => formatter.format())).toBe("Stale");
    formatter.selection = null;
    formatter.emit = "plain";
    expect([formatter.format(), formatter.selection]).toEqual(["bold plain\nmore!", null]);
  });

  test("the same as the official WebAssembly file, wherever one starts", () => {
    const orders = Object.fromEntries(Object.entries(c.SelectionOrder).map(([name, number]) => [number, camel(name) as SelectionOrder]));
    const moves = Object.entries(c.SelectionAdjust).map(([name, number]) => [camel(name) as SelectionAdjustment, number] as const);
    let count = 0, found = 0;
    for (let seed = 0; seed < 60; seed++) {
      const next = random(seed), cols = 10 + next(20), rows = 4 + next(6);
      // One in three has a shell that marks its prompts, for selectOutput.
      const shell = "\x1b]133;A\x07$ \x1b]133;B\x07cmd\r\n\x1b]133;C\x07some output\r\nand more\r\n\x1b]133;D\x07".repeat(4);
      const output = `${madeUpOutput(next, 150)}\x1b[0m\x1b[r\r\n${"words (in) a line that wraps, 'quoted' \u4f60\u597d\r\n".repeat(next(6))}${seed % 3 === 0 ? shell : ""}`;
      using ours = open(output, cols, rows);
      const theirTerminal = new WasmTerminal(cols, rows);
      theirTerminal.vtWrite(output);
      const theirs = new WasmSelecting(theirTerminal), total = ours.totalRows;
      const same = (what: string, a: Selection | null, b: PlainSelection, ...from: unknown[]): void => {
        count++;
        if (b !== null) found++;
        const got = plain(ours, a);
        if (!Bun.deepEquals(got, b, true)) expect({ seed, what, from, got }).toEqual({ seed, what, from, got: b });
      };
      same("all", ours.selectAll(), theirs.all());
      for (let i = 0; i < 60; i++) {
        const a: [number, number] = [next(cols), next(total)], b: [number, number] = [next(cols), next(total)], rectangle = next(3) === 0;
        const start = at(ours, ...a), end = at(ours, ...b);
        same("word", ours.selectWord(start), theirs.word(a), a);
        same("line", ours.selectLine(start), theirs.line(a), a);
        same("output", ours.selectOutput(start), theirs.output(a), a);
        same("between", ours.selectWordBetween(start, end), theirs.wordBetween(a, b), a, b);
        const steps = Array.from({ length: next(4) }, () => moves[next(moves.length)]!), point: [number, number] = [next(cols), next(total)];
        const ranged = ours.select(start, end, rectangle), want = theirs.adjusted(a, b, rectangle, steps.map(([, number]) => number), point);
        for (const [name] of steps) ranged.adjust(name);
        same("range", ranged, want.selection, a, b, rectangle, steps);
        expect([ranged.order(), ranged.contains({ space: "screen", x: point[0], y: point[1] })]).toEqual([orders[want.order]!, want.contains]);
      }
      theirTerminal.close();
    }
    console.log(`selections: ${count} compared, ${found} of them not empty, no difference`);
    expect(found).toBeGreaterThan(count / 3);
  });
});

describe("tracked references", () => {
  test("follow their cell through scrolling and wrapping, until it is gone", () => {
    using terminal = open("abc\r\nlong line with an X in it", 40, 3);
    using tracked = terminal.trackGridRef({ space: "active", x: 18, y: 1 });
    expect([tracked.hasValue, tracked.snapshot()!.text, tracked.point("active")]).toEqual([true, "X", { x: 18, y: 1 }]);
    terminal.resize(10, 3);
    expect([tracked.snapshot()!.text, tracked.point("screen")]).toEqual(["X", { x: 8, y: 2 }]);
    terminal.vtWrite("\r\n".repeat(5));
    expect([tracked.snapshot()!.text, tracked.point("active"), tracked.point("history"), terminal.pointFromGridRef(tracked.snapshot()!, "active")]).toEqual(["X", null, { x: 8, y: 2 }, null]);
    terminal.reset();
    expect([tracked.hasValue, tracked.snapshot(), tracked.point("screen")]).toEqual([false, null, null]);
    terminal.vtWrite("new");
    tracked.set({ space: "active", x: 1, y: 0 });
    expect([tracked.hasValue, tracked.snapshot()!.text]).toEqual([true, "e"]);
  });

  test("stay on their screen, which selections do not mix with the other", () => {
    using terminal = open("shell");
    using tracked = terminal.trackGridRef({ space: "active", x: 1, y: 0 });
    terminal.vtWrite("\x1b[?1049h\x1b[Hprogram");
    const other = tracked.snapshot()!;
    expect([other.text, tracked.point("active"), terminal.pointFromGridRef(other, "active")]).toEqual(["h", { x: 1, y: 0 }, null]);
    expect([codeOf(() => terminal.selectWord(other)), codeOf(() => terminal.select(other, at(terminal, 0, 0)))]).toEqual(["InvalidValue", "InvalidValue"]);
    terminal.vtWrite("\x1b[?1049l");
    expect(terminal.selectWord(tracked.snapshot()!)!.text()).toBe("shell");
  });

  test("outlive their terminal without harm", () => {
    const terminal = open("text"), tracked = terminal.trackGridRef({ space: "active", x: 0, y: 0 });
    terminal.close();
    expect([tracked.hasValue, tracked.snapshot(), tracked.point("screen"), codeOf(() => tracked.set({ space: "active", x: 0, y: 0 }))]).toEqual([false, null, null, "Closed"]);
    tracked.close();
    tracked.close();
    expect(codeOf(() => tracked.hasValue)).toBe("Closed");
  });
});

describe("gestures", () => {
  const position = (x: number, y: number) => ({ x: x * 10 + 5, y: y * 20 + 10 });
  const geometry = { columns: 20, cellWidth: 10, screenHeight: 80 };

  test("a drag selects cells, two clicks a word, and three a line", () => {
    using terminal = open("one two three\r\nfour five");
    using gesture = new SelectionGesture(terminal);
    const on = (x: number, y: number): GridRef => at(terminal, x, y, "viewport");
    const click = (x: number, y: number, time?: number) => gesture.press(on(x, y), { position: position(x, y), repeatInterval: 500, repeatDistance: 10, ...(time === undefined ? {} : { time }) })?.text() ?? null;
    expect([gesture.clickCount, gesture.anchor, gesture.behavior, gesture.autoscroll]).toEqual([0, null, "cell", "none"]);
    expect([click(4, 0, 0), gesture.dragged, gesture.anchor!.text]).toEqual([null, false, "t"]);
    const drag = (x: number, y: number, rectangle = false) => gesture.drag(on(x, y), { position: { x: x * 10 + 9, y: y * 20 + 10 }, geometry, rectangle })?.text() ?? null;
    expect([drag(6, 0), drag(3, 1), drag(6, 1, true), gesture.dragged]).toEqual(["two", "two three\nfour", "two\n fi", true]);
    gesture.release(on(6, 1));
    expect([click(1, 1, 1000), click(1, 1, 1100), gesture.behavior, click(1, 1, 1200), gesture.clickCount]).toEqual([null, "four", "word", "four five", 3]);
    gesture.release(null);
    expect([click(1, 1, 5000), gesture.clickCount]).toEqual([null, 1]); // Too late to count as another click.
    expect([click(1, 1), click(1, 1), gesture.clickCount]).toEqual([null, null, 1]); // Without a time, so never a double click.
    gesture.reset();
    expect([gesture.clickCount, gesture.anchor]).toEqual([0, null]);
  });

  test("other behaviors, other words, and a harder press", () => {
    using terminal = open("one-two three");
    using gesture = new SelectionGesture(terminal);
    const options = { position: position(1, 0), repeatInterval: 500, repeatDistance: 10 }, on = (): GridRef => at(terminal, 1, 0);
    expect(gesture.press(on(), { ...options, behaviors: ["word", "line", "cell"] })!.text()).toBe("one-two");
    expect(gesture.press(on(), { ...options, behaviors: ["word", "line", "cell"], boundaryCodepoints: "-" })!.text()).toBe("one");
    expect(gesture.press(on(), options)).toBeNull(); // Nothing is left over from the call before.
    expect(gesture.deepPress()!.text()).toBe("one-two");
    gesture.press(on(), options);
    expect(gesture.deepPress({ boundaryCodepoints: "-" })!.text()).toBe("one");
  });

  test("a drag past the edge scrolls", () => {
    using terminal = open(Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\r\n"));
    using gesture = new SelectionGesture(terminal);
    gesture.press(at(terminal, 3, 2, "viewport"), { position: position(3, 2) });
    const drag = { position: { x: 5, y: -10 }, geometry };
    gesture.drag(at(terminal, 0, 0, "viewport"), drag);
    expect([gesture.autoscroll, terminal.scrollbar.offset]).toEqual(["up", 6]);
    const before = at(terminal, 0, 0);
    expect(gesture.autoscrollTick({ x: 0, y: 0 }, drag)!.text()).toBe("line 5\nline 6\nline 7\nlin");
    expect([terminal.scrollbar.offset, codeOf(() => before.text)]).toEqual([5, "Stale"]);
    gesture.release(null);
    expect([gesture.autoscrollTick({ x: 0, y: 0 }, drag), terminal.scrollbar.offset]).toEqual([null, 5]);
  });

  test("can be closed after their terminal", () => {
    const terminal = open("text"), gesture = new SelectionGesture(terminal);
    gesture.press(at(terminal, 0, 0), { position: { x: 0, y: 0 } });
    terminal.close();
    expect(codeOf(() => gesture.clickCount)).toBe("Closed");
    gesture.close();
    gesture.close();
    expect(codeOf(() => gesture.reset())).toBe("Closed");
  });
});

test("what is selected stays selected when its text changes, until a reset or another screen", () => {
  using terminal = new Terminal(20, 4);
  const after = (output: string): string | null => {
    terminal.reset();
    terminal.vtWrite("hello world");
    terminal.selection = terminal.selectWord(terminal.gridRef({ space: "active", x: 0, y: 0 }));
    terminal.vtWrite(output);
    return terminal.selection?.text() ?? null;
  };
  expect(["", "\x1b[HJ", "\x1b[2J", "\x1bc", "\x1b[?1049h"].map(after)).toEqual(["hello", "Jello", "", null, null]);
});

describe("search", () => {
  test("finds text in the history too, from the newest to the oldest", () => {
    using terminal = open("Needle one\r\nx\r\ny\r\nz\r\n  a needle here\r\nneedle, needle");
    using search = new Search(terminal);
    expect([search.status, search.totalMatches, search.matches(), search.selectNext(), search.selectedMatch, search.needle]).toEqual(["complete", 0, [], null, null, null]);
    search.needle = "needle";
    expect(search.status).toBe("feedRequired");
    search.run();
    expect([search.status, search.totalMatches]).toEqual(["complete", 4]);
    expect(search.matches().map((match) => [match.text(), plain(terminal, match)!.start])).toEqual([["needle", [8, 5]], ["needle", [0, 5]], ["needle", [4, 4]], ["Needle", [0, 0]]]);
    search.needle = "nothing";
    search.run();
    expect([search.totalMatches, search.selectNext()]).toEqual([0, null]);
    search.needle = "";
    expect<unknown[]>([search.needle, search.status]).toEqual([null, "complete"]);
  });

  test("goes from match to match, and scrolls to it", () => {
    using terminal = open(`hit 0\r\n${"\r\n".repeat(20)}hit 1\r\nhit 2`);
    using search = new Search(terminal);
    search.needle = "hit";
    search.run();
    const place = (match = search.selectedMatch) => (match === null ? null : [match.index, plain(terminal, match.selection)!.start[1], terminal.viewportActive]);
    expect([place(), place(search.selectNext()), place(search.selectNext())]).toEqual([null, [0, 22, true], [1, 21, true]]);
    expect([place(search.selectNext()), search.viewportMatches().length > 0, place()]).toEqual([[2, 0, false], true, [2, 0, false]]);
    expect([place(search.selectNext()), place(search.selectPrev())].map((x) => x!.slice(0, 2))).toEqual([[0, 22], [2, 0]]);
    terminal.scrollViewport("bottom");
    search.scroll = "none";
    expect([place(search.selectNext()), place(search.selectPrev())]).toEqual([[0, 22, true], [2, 0, true]]);
  });

  test("a changed terminal must be read again first", () => {
    using terminal = open("needle 1");
    using search = new Search(terminal);
    search.needle = "needle";
    search.run();
    const [match] = search.matches();
    terminal.vtWrite("\r\nneedle 2");
    expect([codeOf(() => search.matches()), codeOf(() => search.viewportMatches()), codeOf(() => search.selectedMatch), codeOf(() => match!.text()), search.status, search.tick(), search.totalMatches])
      .toEqual(["Stale", "Stale", "Stale", "Stale", "feedRequired", "feedRequired", 1]);
    // Going to a match reads it by itself.
    const next = search.selectNext()!;
    expect([next.index, next.selection.start.row.isWrapped, plain(terminal, next.selection)!.start, search.totalMatches]).toEqual([0, false, [0, 1], 2]);
    terminal.reset();
    expect([search.selectNext(), search.totalMatches]).toEqual([null, 0]);
  });

  test("a search half way through forgets matches that left the history", () => {
    let kept = 0;
    for (const rounds of [2, 3, 4]) {
      for (let lines = 3000; lines < 6000; lines += 200) {
        using terminal = new Terminal(80, 10);
        using search = new Search(terminal);
        terminal.scrollbackMaxBytes = 4_000_000;
        terminal.vtWrite("needle\r\n".repeat(12_000));
        search.needle = "needle";
        search.feed();
        for (let i = 0; i < rounds; i++) { search.tick(); search.feed(); }
        terminal.vtWrite("other!\r\n".repeat(lines)); // Its memory is that of the oldest lines.
        search.feed();
        for (const step of ["feed", "tick"]) {
          const texts = new Set(search.matches().map((match) => match.text()));
          kept += texts.size;
          expect([rounds, lines, step, [...texts].filter((text) => text !== "needle")]).toEqual([rounds, lines, step, []]);
          search.tick();
        }
      }
    }
    expect(kept).toBeGreaterThan(0);
  });

  test("matches on screen, after their memory changed and then became history", () => {
    using terminal = new Terminal(20, 5);
    using search = new Search(terminal);
    terminal.scrollbackMaxBytes = null;
    terminal.vtWrite("x\r\n".repeat(20) + "old\r\nold");
    terminal.scrollViewport({ delta: -1 });
    search.needle = "old";
    search.run();
    expect(search.viewportMatches().map((match) => match.text())).toEqual(["old", "old"]);
    terminal.vtWrite("\x1b[H\x1b[Jnew" + "\r\ny".repeat(3000));
    search.run();
    expect(terminal.viewportActive).toBe(false);
    expect(search.matches()).toEqual([]);
    expect(search.viewportMatches()).toEqual([]);
  });

  test("one step at a time gives the same as all at once", () => {
    using terminal = new Terminal(40, 10);
    terminal.scrollbackMaxBytes = null;
    for (let i = 0; i < 20_000; i++) terminal.vtWrite(`line ${i}${i % 100 === 0 ? " needle" : ""}\r\n`);
    using all = new Search(terminal);
    using steps = new Search(terminal);
    all.needle = steps.needle = "needle";
    all.run();
    let ticks = 0;
    for (let status = steps.status; status !== "complete"; ticks++) {
      if (status === "feedRequired") steps.feed();
      status = steps.tick();
    }
    expect([steps.totalMatches, all.totalMatches, ticks > 10]).toEqual([200, 200, true]);
    const [a, b] = [steps, all].map((search) => search.matches().map((match) => plain(terminal, match)));
    expect(a).toEqual(b!);
  });

  test("the same as the official WebAssembly file, in recordings of real programs", () => {
    let count = 0;
    for (const name of RECORDINGS) {
      const { cols, rows, events } = readRecording(name), theirTerminal = new WasmTerminal(cols, rows);
      using ours = new Terminal(cols, rows);
      using search = new Search(ours);
      search.needle = "e";
      for (const [i, event] of events.entries()) {
        for (const terminal of [ours, theirTerminal]) if ("output" in event) terminal.vtWrite(event.output); else terminal.resize(event.cols, event.rows);
        if (i % 3 !== 0) continue;
        for (const needle of ["the", "e", " ", "\u4f60"]) {
          search.needle = needle;
          search.run();
          const got = search.matches().map((match) => plain(ours, match)), want = new WasmSelecting(theirTerminal).matches(needle);
          if (!Bun.deepEquals(got, want, true)) expect({ name, i, needle, got }).toEqual({ name, i, needle, got: want });
          count += got.length;
        }
      }
      theirTerminal.close();
    }
    console.log(`search: ${count} matches compared, no difference`);
    expect(count).toBeGreaterThan(5000);
  });

  test("can be closed after its terminal", () => {
    const terminal = open("text"), search = new Search(terminal);
    search.needle = "text";
    search.run();
    terminal.close();
    expect([codeOf(() => search.run()), codeOf(() => search.matches()), codeOf(() => search.status), codeOf(() => search.selectNext())]).toEqual(["Closed", "Closed", "Closed", "Closed"]);
    search.close();
    search.close();
    expect(codeOf(() => search.feed())).toBe("Closed");
  });
});
