// Times saving and loading a terminal with 64 MiB of history at 120x40, and shows what it does to memory. Run it both ways:
//   bun test/bench-snapshot.ts
//   bun compile --outfile=build/bench-snapshot test/bench-snapshot.ts && build/bench-snapshot
import { snapshot, Terminal } from "../src/index.ts";

const COLS = 120, ROWS = 40;
const megabytes = () => { Bun.gc(true); return Math.round(process.memoryUsage.rss() / 1024 / 1024); };
const show = (name: string, value: string) => console.log(`${name.padEnd(56)}${value.padStart(20)}`);

/** The first time, and the median of ten more. `after` runs untimed. */
function time<T>(name: string, run: () => T, after: (result: T) => void = () => {}): void {
  const times: number[] = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now(), result = run();
    times.push(performance.now() - start);
    after(result);
  }
  const first = times.shift()!, median = times.sort((a, b) => a - b)[5]!;
  show(name, `${first.toFixed(1)} / ${median.toFixed(1)} ms`);
}

const start = megabytes();
const terminal = new Terminal(COLS, ROWS);
terminal.scrollbackMaxBytes = 64 * 1024 * 1024;
for (let i = 0; i < 70; i++) {
  terminal.vtWrite(Array.from({ length: 1000 }, (_, n) => `\x1b[3${n % 8}m${i * 1000 + n}\x1b[0m some \x1b[1mordinary\x1b[0m output of a program, about half a row\r\n`).join(""));
}
const full = megabytes(), bytes = terminal.encodeSnapshot(), saved = megabytes();
// Both stay open until the end, or the second would use the memory of the first.
const loaded = new snapshot.Decoder(bytes).decode(), twice = megabytes();
const compressing = new snapshot.Decoder(bytes);
compressing.compressHistory = true;
const compressed = compressing.decode(), thrice = megabytes();

console.log("first time / median of ten more");
time("encodeSnapshot()", () => terminal.encodeSnapshot());
time("readyLength()", () => snapshot.readyLength(bytes));
const usable = snapshot.readyLength(bytes), first = bytes.slice(0, usable);
time("new Decoder() and ready(), given only the usable part", () => new snapshot.Decoder(first).ready(), (loading) => { loading.close(); loading.terminal.close(); });
let steps: number[] = [];
time("new Decoder(), ready(), and next() to the end", () => {
  const loading = new snapshot.Decoder(bytes).ready();
  steps = [];
  for (let more = true; more;) {
    const from = performance.now();
    more = loading.next() !== null;
    steps.push(performance.now() - from);
  }
  return loading;
}, (loading) => { loading.close(); loading.terminal.close(); });
time("new Decoder() and decode()", () => new snapshot.Decoder(bytes).decode(), (terminal) => terminal.close());
time("the same with compressHistory", () => {
  const decoder = new snapshot.Decoder(bytes);
  decoder.compressHistory = true;
  return decoder.decode();
}, (terminal) => terminal.close());
show("one next(), median / longest", `${steps.sort((a, b) => a - b)[steps.length >> 1]!.toFixed(2)} / ${steps.at(-1)!.toFixed(2)} ms`);
show("rows / calls of next()", `${terminal.totalRows} / ${steps.length}`);
show("bytes / those of the usable part", `${bytes.length} / ${usable}`);
show("memory of the program / with a full terminal", `${start} / ${full} MB`);
show("memory added by its snapshot / by loading that", `${saved - full} / ${twice - saved} MB`);
show("memory added by loading it with compressHistory", `${thrice - twice} MB`);
loaded.close();
compressed.close();
