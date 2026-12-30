// Compares a terminal of this package with one of the official WebAssembly file, cell by cell.
import { expect } from "bun:test";
import { Extras, Formatter, Mode, RenderState, type Terminal } from "../src/index.ts";
import { FormatterFormat } from "../src/generated.ts";
import { describe, plain, type WasmTerminal } from "./wasm.ts";

/**
 * Both libraries side by side. `check` compares the whole screen, and returns how many cells it looked at.
 * `linksMayBeLost` is for a terminal that the native library loaded from a snapshot of the WebAssembly file: see the test
 * "a snapshot from WebAssembly loses the links of a page". `lost` counts them, and a wrong link is still a failure.
 */
export function pair(ours: Terminal, theirs: WasmTerminal, linksMayBeLost = false) {
  const state = new RenderState();
  const screens = () => [state.update(ours).rows.map((row) => row.cells().map(plain)), theirs.screen()] as const;
  return {
    ours, theirs, lost: 0,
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
        if (linksMayBeLost && a.link === null && b.link !== null) {
          this.lost++;
          b.link = null;
        }
        if (!Bun.deepEquals(a, b, true)) expect({ x, y, ...a }).toEqual({ x, y, ...b });
      }
      using formatter = new Formatter(ours);
      formatter.extras = Extras.ALL;
      for (const [emit, theirEmit] of [["plain", FormatterFormat.PLAIN], ["vt", FormatterFormat.VT], ["html", FormatterFormat.HTML]] as const) {
        formatter.emit = emit;
        const both = [formatter.format(), theirs.format(theirEmit, Extras.ALL)];
        const [a, b] = this.lost === 0 ? both : both.map((text) => text.replace(/\x1b\]8;[^\x1b]*\x1b\\|<\/?a\b[^>]*>/g, ""));
        expect(a).toBe(b!);
      }
      for (const mode of Object.values(Mode)) expect([mode, ours.mode(mode)]).toEqual([mode, theirs.mode(mode)]);
      return total * width;
    },
    close(): void { state.close(); ours.close(); theirs.close(); },
  };
}
