import { expect, test } from "bun:test";
import { Extras, Formatter, Mode, RenderState, Terminal } from "../src/index.ts";
import { FormatterFormat } from "../src/generated.ts";
import { madeUpOutput, random, readRecording, RECORDINGS } from "./replay.ts";
import { describe, plain, WasmTerminal } from "./wasm.ts";

/** Both libraries side by side. `check` compares the whole screen, and returns how many cells it looked at. */
function pair(cols: number, rows: number) {
  const ours = new Terminal(cols, rows), theirs = new WasmTerminal(cols, rows), state = new RenderState();
  const screens = () => [state.update(ours).rows.map((row) => row.cells().map(plain)), theirs.screen()] as const;
  return {
    ours, theirs,
    check(): number {
      const [a, b] = screens();
      if (!Bun.deepEquals(a, b, true)) expect(a).toEqual(b); // Which prints the difference, but is slow.
      const { cursor, colors } = state.update(ours);
      // The library's render state takes these two only when both are set, so otherwise there is nothing to compare with.
      const both = ours.fgColor !== null && ours.bgColor !== null, { foreground, background } = colors;
      expect({ cursor, colors }).toEqual({ cursor: theirs.cursor(), colors: { ...theirs.colors(), ...(both ? {} : { foreground, background }) } });
      expect([ours.title, ours.pwd, ours.totalRows, ours.activeScreen === "alternate"])
        .toEqual([theirs.string("TITLE"), theirs.string("PWD"), theirs.number("TOTAL_ROWS"), theirs.number("ACTIVE_SCREEN") === 1]);
      return a.length * a[0]!.length;
    },
    /** All rows from the oldest, one GridRef for every cell, then both exports and every mode. */
    checkHistory(): number {
      const width = ours.cols, total = ours.totalRows;
      for (let y = 0; y < total; y++) for (let x = 0; x < width; x++) {
        const a = describe(ours.gridRef({ space: "screen", x, y })), b = theirs.gridCell(x, y);
        if (!Bun.deepEquals(a, b, true)) expect({ x, y, ...a }).toEqual({ x, y, ...b });
      }
      using formatter = new Formatter(ours);
      formatter.extras = Extras.ALL;
      for (const [emit, theirEmit] of [["plain", FormatterFormat.PLAIN], ["vt", FormatterFormat.VT], ["html", FormatterFormat.HTML]] as const) {
        formatter.emit = emit;
        expect(formatter.format()).toBe(theirs.format(theirEmit, Extras.ALL));
      }
      for (const mode of Object.values(Mode)) expect([mode, ours.mode(mode)]).toEqual([mode, theirs.mode(mode)]);
      return total * width;
    },
    close(): void { state.close(); ours.close(); theirs.close(); },
  };
}

test.each(RECORDINGS)("every cell matches the official WebAssembly file while replaying %s", (name) => {
  const { cols, rows, events } = readRecording(name);
  const both = pair(cols, rows);
  let cells = 0;
  for (const event of events) {
    if ("output" in event) {
      both.ours.vtWrite(event.output);
      both.theirs.vtWrite(event.output);
    } else {
      both.ours.resize(event.cols, event.rows);
      both.theirs.resize(event.cols, event.rows);
    }
    cells += both.check();
  }
  const old = both.checkHistory();
  both.ours.scrollViewport("top");
  both.theirs.scrollTop();
  both.check();
  both.close();
  console.log(`${name}: ${events.length} steps, ${cells} cells on screen and ${old} with history, no difference`);
}, 60_000);

test("every cell matches after output that no program would write", () => {
  for (let seed = 0; seed < 150; seed++) {
    const next = random(seed), both = pair(20 + next(30), 5 + next(10));
    try {
      for (let i = 0; i < 4; i++) {
        const output = madeUpOutput(next, 60);
        both.ours.vtWrite(output);
        both.theirs.vtWrite(output);
        both.check();
      }
      both.checkHistory();
    } catch (cause) {
      throw new Error(`seed ${seed}`, { cause });
    }
    both.close();
  }
}, 60_000);
