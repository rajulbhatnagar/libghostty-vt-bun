import { test } from "bun:test";
import { Terminal } from "../src/index.ts";
import { pair } from "./pair.ts";
import { madeUpOutput, random, readRecording, RECORDINGS } from "./replay.ts";
import { WasmTerminal } from "./wasm.ts";

test.each(RECORDINGS)("every cell matches the official WebAssembly file while replaying %s", (name) => {
  const { cols, rows, events } = readRecording(name);
  const both = pair(new Terminal(cols, rows), new WasmTerminal(cols, rows));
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
    const next = random(seed), cols = 20 + next(30), rows = 5 + next(10), both = pair(new Terminal(cols, rows), new WasmTerminal(cols, rows));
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
