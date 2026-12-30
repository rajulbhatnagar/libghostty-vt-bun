// Times reading and exporting a full 120x40 screen. Run it both ways:
//   bun test/bench.ts
//   bun compile --outfile=build/bench test/bench.ts && build/bench
import { Boundary, color, Formatter, key, mouse, osc, RenderState, Search, sgr, sys, Terminal, unicode, type Snapshot } from "../src/index.ts";
import { writePng } from "./png-writer.ts";

const COLS = 120, ROWS = 40;
let sink = 0;

/** The median time of `run` in microseconds, after a warm-up. `before` runs untimed. */
function median(run: () => void, before: () => void = () => {}): number {
  const times: number[] = [];
  const end = performance.now() + 700;
  for (let i = 0; performance.now() < end || i < 320; i++) {
    before();
    const start = performance.now();
    run();
    if (i >= 300) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return Math.round(times[times.length >> 1]! * 10_000) / 10;
}

const at = (y: number, line: string) => `\x1b[${y + 1};1H${line}`;
const screen = (cell: (x: number, y: number) => string) =>
  Array.from({ length: ROWS }, (_, y) => at(y, Array.from({ length: COLS }, (_, x) => cell(x, y)).join(""))).join("");
const letter = (x: number, y: number) => String.fromCharCode(33 + ((x * 7 + y) % 90));

const ordinary = screen((x, y) => (x % 20 === 0 ? `\x1b[${x % 40 ? 1 : 0};38;5;${((x / 20 + y) % 200) + 16}m` : "") + letter(x, y));
const colorful = screen((x, y) => `\x1b[38;2;${x};${y};${(x * y) % 256}m${letter(x, y)}`);
const emoji = "\x1b[?2027h" + screen((x) => (x % 2 === 0 ? "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}" : ""));

using terminal = new Terminal(COLS, ROWS);
using state = new RenderState();
const full = (content: string) => median(() => { state.update(terminal).clean(); }, () => terminal.vtWrite("\x1b[2J" + content));

const results: Record<string, number> = { "update(), every row changed": full(ordinary) };
const snapshot: Snapshot = state.update(terminal);
results["every cell: text, fgColor, bold"] = median(() => {
  for (const row of snapshot.rows) for (const cell of row.cells()) {
    sink += cell.text.length + (cell.fgColor?.r ?? 0) + (cell.style.bold ? 1 : 0);
  }
});
results["every cell, from row.data"] = median(() => {
  for (const { data } of snapshot.rows) for (let n = 0; n < data.length; n += 4) sink += data[n]! + data[n + 1]! + (data[n + 3]! & 1);
});
// Many at a time, because one is shorter than the clock can tell.
const each = (count: number, run: (i: number) => void): number => Math.round((median(() => { for (let i = 0; i < count; i++) run(i); }) / count) * 1000) / 1000;
results["gridRef() and its text"] = each(200, (i) => { sink += terminal.gridRef({ space: "active", x: i % COLS, y: i % ROWS }).text.length; });
results["gridRef() and its cell's color"] = each(200, (i) => { sink += terminal.gridRef({ space: "active", x: i % COLS, y: i % ROWS }).cell.fgColor?.r ?? 0; });
results["terminal.cursorX"] = each(1000, () => { sink += terminal.cursorX; });
results["text()"] = median(() => { sink += terminal.text().length; });
results["vt()"] = median(() => { sink += terminal.vt().length; });
let i = 0;
results["write a character, update(), read its row"] = median(() => {
  terminal.vtWrite(`\x1b[5;5H${i++ % 10}`);
  const { data } = state.update(terminal).dirtyRows()[0]!;
  sink += data[16]!;
  state.update(terminal).clean();
});
results["update(), nothing changed"] = median(() => { sink += state.update(terminal).rows.length; });
{
  using keys = new key.Encoder();
  using pointer = new mouse.Encoder();
  pointer.setSize({ screenWidth: COLS * 8, screenHeight: ROWS * 16, cellWidth: 8, cellHeight: 16 }).setTrackingMode("any").setFormat("sgr");
  results["a key, with the terminal's modes"] = each(200, () => { sink += keys.setOptionsFromTerminal(terminal).encode({ key: "KeyC", utf8: "c", mods: key.Mods.CTRL, unshiftedCodepoint: 99 }).length; });
  results["a mouse move"] = each(200, (n) => { sink += pointer.encode({ action: "motion", position: { x: n, y: n } }).length; });
}
{
  using parser = new osc.Parser();
  const sequence = new sgr.Parser(), title = new TextEncoder().encode("2;a title of 25 characters");
  const ideographs = "\u4f60\u597d".repeat(60), family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}".repeat(60), ascii = "some words, ".repeat(10);
  const dark = { r: 30, g: 30, b: 30 }, light = { r: 200, g: 210, b: 220 };
  results["osc.Parser, a title"] = each(200, () => { parser.nextBytes(title); sink += parser.end(7).kind.length; });
  results["sgr.Parser, 1;4:3;38;2;255;128;0"] = each(200, () => { for (const { kind } of sequence.setParams("1;4:3;38;2;255;128;0")) sink += kind.length; });
  results["the same with numbers, 1;31"] = each(200, () => { for (const { kind } of sequence.setParams([1, 31])) sink += kind.length; });
  results["codepointWidth(), not ASCII"] = each(1000, (n) => { sink += unicode.codepointWidth(0x4e00 + n); });
  results["graphemes(), 120 of ASCII"] = each(20, () => { for (const { width } of unicode.graphemes(ascii)) sink += width; });
  results["graphemes(), 120 ideographs"] = each(20, () => { for (const { width } of unicode.graphemes(ideographs)) sink += width; });
  results["graphemes(), 60 family emoji"] = each(20, () => { for (const { width } of unicode.graphemes(family)) sink += width; });
  results["contrast()"] = each(1000, (n) => { sink += color.contrast({ r: n & 255, g: 30, b: 30 }, light); });
  results["color.parse()"] = each(200, () => { sink += color.parse("#81a2be").r; });
  results["generatePalette()"] = each(20, () => { sink += color.generatePalette(dark, light).length; });
}
const word = () => terminal.selectWord(terminal.gridRef({ space: "active", x: 30, y: 5 }))!;
results["selectWord()"] = each(200, () => { sink += word().order().length; });
results["selectWord() and its text()"] = each(200, () => { sink += word().text().length; });
results["selectAll() and its text()"] = median(() => { sink += terminal.selectAll()!.text().length; });
results["update(), every row changed and selected"] = median(() => { state.update(terminal).clean(); }, () => {
  terminal.vtWrite("\x1b[2J" + ordinary);
  terminal.selection = terminal.selectAll();
});
terminal.selection = null;
results["update(), a new color in every cell"] = full(colorful);
results["update(), every cell a family emoji"] = full(emoji);
{
  using long = new Terminal(COLS, ROWS);
  long.scrollbackMaxBytes = null;
  for (let line = 0; line < 10_000; line++) long.vtWrite(`\x1b[3${line % 8}m${"some words ".repeat(8)}\r\n`);
  const scrolled = (): void => { sink += state.update(long).rows.length; }, line = (): void => long.vtWrite("another line\r\n");
  results["update(), scrolled by one line"] = median(scrolled, line);
  state.overscan = { above: ROWS, below: ROWS };
  results["the same with 40 rows of overscan each way"] = median(scrolled, line);
  state.overscan = { above: 0, below: 0 };
  results["memoryUsage"] = each(200, () => { sink += long.memoryUsage.primary.residentBytes; });
  using formatter = new Formatter(long);
  results["a Formatter, 10,000 lines of history"] = median(() => { sink += formatter.format().length; });
  using search = new Search(long);
  results["search 10,000 lines, 80,000 matches"] = median(() => { search.needle = "words"; search.run(); sink += search.totalMatches; }, () => { search.needle = null; });
  results["selectNext() among them"] = median(() => { sink += search.selectNext()!.index; });
  results["viewportMatches()"] = median(() => { sink += search.viewportMatches().length; });
  results["search 10,000 lines, no match"] = median(() => { search.needle = "nothing"; search.run(); sink += search.totalMatches; }, () => { search.needle = null; });
}
{
  using told = new Terminal(COLS, ROWS);
  const progress = "\x1b]9;4;1;50\x07", status = "\x1b]7501;state=working:progress=30:id=build\x07", version = "\x1b[>q";
  told.onPtyWrite((_, data) => { sink += data.length; });
  told.onProgressReport((_, report) => { sink += report.progress ?? 0; });
  told.onProgramStatus((_, report) => { sink += report.progress ?? 0; });
  told.onXtversion(() => "bench 1");
  results["onProgressReport"] = each(200, () => told.vtWrite(progress));
  results["onProgramStatus"] = each(200, () => told.vtWrite(status));
  results["onXtversion and its answer"] = each(200, () => told.vtWrite(version));
}
{
  using shown = new Terminal(COLS, ROWS);
  shown.resize(COLS, ROWS, 8, 16);
  using drawn = new RenderState();
  shown.vtWrite(ordinary);
  const send = (keys: string, data: Uint8Array): void => {
    const text = Buffer.from(data).toString("base64");
    for (let from = 0; from < text.length; from += 4096) shown.vtWrite(`\x1b_G${from === 0 ? `${keys},` : ""}m=${from + 4096 < text.length ? 1 : 0};${text.slice(from, from + 4096)}\x1b\\`);
  };
  const [width, height] = [1920, 1080], noise = (n: number): number => (n * 2654435761) >>> 24;
  shown.kittyImageStorageLimit = 64_000_000;
  send(`a=t,f=32,s=${width},v=${height},i=1`, new Uint8Array(width * height * 4).map((_, n) => noise(n)));
  send(`a=t,f=24,s=${width},v=${height},i=2`, new Uint8Array(width * height * 3).map((_, n) => noise(n)));
  const [rgba, rgb] = [shown.kittyGraphics.image(1)!, shown.kittyGraphics.image(2)!];
  results["image.data(), 1920x1080 RGBA"] = median(() => { sink += rgba.data()!.length; });
  results["image.rgba(), 1920x1080 RGB"] = median(() => { sink += rgb.rgba()!.length; });
  // Smooth, with some noise, as a photo is. Plainer pictures take half as long.
  const png = writePng({ width, height, depth: 8, color: 6, sample: (x, y, channel) => (channel === 3 ? 255 : Math.floor(128 + 90 * Math.sin(x / 90 + channel) * Math.cos(y / 70)) + (noise(y * width + x + channel) & 7)) });
  results["decodePng(), a photo of 1920x1080"] = median(() => { sink += sys.decodePng(png).data.length; });
  results["kittyGraphics.image(id)"] = each(200, () => { sink += shown.kittyGraphics.image(1)!.id; });
  for (let n = 0; n < 100; n++) shown.vtWrite(`\x1b[${(n % 30) + 1};${n + 1}H\x1b_Ga=p,i=1,p=${n + 1},c=2,r=2,C=1\x1b\\`);
  results["update(), nothing changed, 100 images"] = median(() => { sink += drawn.update(shown).imagePlacements.length; });
  results["update(), an image added, 100 images"] = median(() => { sink += drawn.update(shown).imagePlacements.length; }, () => { shown.vtWrite("\x1b[1;1H\x1b_Ga=p,i=1,p=1,c=2,r=2,C=1\x1b\\"); });
  results["kittyGraphics.placements(), 100 images"] = median(() => { sink += shown.kittyGraphics.placements().length; });
}
const chunk = new TextEncoder().encode("\x1b[1;32mok\x1b[0m \x1b[38;5;208mpath/to/file\x1b[0m:\x1b[2m12\x1b[22m message text\r\n".repeat(800)).slice(0, 65536);
const perWrite = median(() => terminal.vtWrite(chunk)), perWriteUntil = median(() => { terminal.vtWriteUntil(chunk, Boundary.OSC_START); });
for (const [name, time] of Object.entries(results)) console.log(`${name.padEnd(44)}${time.toFixed(time < 10 ? 2 : 1).padStart(9)} us`);
console.log(`${"vtWrite, colored text in 64 KB pieces".padEnd(44)}${(chunk.length / perWrite).toFixed(0).padStart(6)} MB/s`);
console.log(`${"vtWriteUntil, the same, no stop in it".padEnd(44)}${(chunk.length / perWriteUntil).toFixed(0).padStart(6)} MB/s`);
{
  using idle = new Terminal(COLS, ROWS);
  idle.scrollbackMaxBytes = null;
  for (let line = 0; line < 100_000; line++) idle.vtWrite(`\x1b[3${line % 8}m${"some words ".repeat(8)}${line}\r\n`);
  const before = idle.memoryUsage.primary.residentBytes, times: number[] = [];
  for (let result = "pending"; result !== "complete";) {
    const start = performance.now();
    result = idle.compress("incremental");
    times.push((performance.now() - start) * 1000);
    if (times.length > 100_000) throw new Error("never complete");
  }
  times.sort((a, b) => a - b);
  console.log(`compress("incremental"), 100,000 lines: ${times.length} steps, median ${times[times.length >> 1]!.toFixed(0)} us, 99% under ${times[Math.floor(times.length * 0.99)]!.toFixed(0)} us, longest ${times.at(-1)!.toFixed(0)} us, ${(before / 1e6).toFixed(1)} MB before, ${(idle.memoryUsage.primary.residentBytes / 1e6).toFixed(1)} MB after`);
}
if (sink === 0) console.log("nothing was read");
