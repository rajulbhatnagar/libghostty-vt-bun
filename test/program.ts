// A whole program, to run as it is, bundled, or compiled, from here or with the package. Prints what is in program.txt, then
// whether it was compiled ahead of time.
import { drainMicrotasks } from "bun:jsc";
import { Boundary, buildInfo, color, Formatter, key, mouse, osc, RenderState, report, Search, sgr, snapshot, sys, Terminal, unicode } from "../src/index.ts";

using terminal = new Terminal(20, 2);
terminal.continuationMaxBytes = 100;
using state = new RenderState();
let bells = 0;
terminal.onBell(() => bells++);
terminal.vtWrite("\x1b[1;32mhello\x1b[0m \u4f60\u597d\x07\r\nfrom a program");
const seen = state.update(terminal);
for (const row of seen.dirtyRows()) console.log(row.cells().map((cell) => cell.text).join(""));
console.log(JSON.stringify({ bells, bold: seen.rows[0]!.cell(0).style.bold, fg: seen.rows[0]!.cell(0).style.fgColor }));
const answers: string[] = [];
terminal.onPtyWrite((_, data) => answers.push(new TextDecoder().decode(data).slice(1)));
terminal.vtWrite("\x1b[6n\r\n\x1b]2;title\x07last");
using formatter = new Formatter(terminal);
const history = formatter.format().split("\n").length;
terminal.scrollViewport("top");
console.log(JSON.stringify({ answers, title: terminal.title, history, top: terminal.gridRef({ space: "viewport", x: 0, y: 0 }).text, view: terminal.text().slice(0, 5) }));
using keys = new key.Encoder();
using pointer = new mouse.Encoder();
using search = new Search(terminal);
const show = (data: Uint8Array): string => new TextDecoder().decode(data).replace("\x1b", "^[");
search.needle = "PROGRAM";
search.run();
answers.length = 0;
terminal.paste("pasted");
console.log(JSON.stringify({
  key: show(keys.setOptionsFromTerminal(terminal).encode({ key: "ArrowUp" })),
  mouse: show(pointer.setTrackingMode("normal").setFormat("sgr").encode({ button: "left", position: { x: 0, y: 0 } })),
  pasted: answers[0], found: search.selectNext()?.selection.text(), word: terminal.selectWord(terminal.gridRef({ space: "screen", x: 0, y: 0 }))?.text(),
}));
const saved = terminal.encodeSnapshot(), loading = new snapshot.Decoder(saved).ready();
using copy = loading.terminal;
while (loading.next() !== null);
copy.scrollViewport("top"); // Where it was scrolled to is not in a snapshot.
console.log(JSON.stringify({ loaded: copy.title, same: copy.text() === terminal.text(), usable: snapshot.readyLength(saved) < saved.length, end: loading.sourceOffset === saved.length }));
const text = [{ mime: "text/plain", data: "copied" }];
let copied = "";
answers.length = 0;
terminal.onClipboardWrite(async (_, { contents }) => { copied += show(contents[0]!.data); return true; });
terminal.onClipboardRead((_, { location }) => (location === "standard" ? { contents: text } : Promise.resolve({ contents: text })));
terminal.vtWrite(`\x1b]52;c;?\x07\x1b]52;p;?\x07\x1b]52;c;${Buffer.from("written").toString("base64")}\x07`);
drainMicrotasks(); // The answer from the promise. An `await` here could not be bundled as CommonJS.
console.log(JSON.stringify({ copied, clipboard: answers }));
using parser = new osc.Parser();
parser.nextBytes("2;parsed");
console.log(JSON.stringify({
  osc: parser.end(0x07), sgr: [...new sgr.Parser().setParams("1;4:3")].map(({ kind }) => kind), widths: [...unicode.graphemes("a\u4f60")].map(({ width }) => width),
  parsed: color.parse("rgb:ff/80/00"), contrast: color.contrast(color.parse("black"), color.parse("white")), made: color.generatePalette(color.parse("white"), color.parse("black")).length, library: buildInfo.versionString(),
}));
const told: unknown[] = [];
answers.length = 0;
terminal.onProgressReport((_, { state, progress }) => told.push(`${state} ${progress}`));
terminal.onEnquiry(() => "here");
terminal.onXtversion(() => "program 1");
const output = new TextEncoder().encode("\r\nnew\x1b]9;4;1;50\x07\x05\x1b[>q\x1b[1"), stop = terminal.vtWriteUntil(output, Boundary.OSC_END);
state.overscan = { above: 1, below: 0 };
terminal.scrollViewport("bottom");
const [line] = state.update(terminal).rows, consumed = stop?.consumed ?? 0;
terminal.vtWrite(output.subarray(consumed));
terminal.paste({ mimes: ["text/html", "text/plain"], read: (mime) => mime });
console.log(JSON.stringify({ told, consumed, answers, rest: show(terminal.continuation()), above: line!.y, compressed: terminal.compress("full"), report: show(report.encodeColorScheme("dark")) }));
sys.setPngDecoder(sys.decodePng);
terminal.resize(20, 2, 10, 20);
// 2 by 2 pixels, as a PNG: red, green, blue, and white that is half clear.
terminal.vtWrite("\x1b[H\x1b_Ga=T,f=100,i=1;iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4nGP4z8DwHwyBNAg0AABJSQl4KKDbdwAAAABJRU5ErkJggg==\x1b\\");
const [placed] = state.update(terminal).imagePlacements;
console.log(JSON.stringify({ at: [placed?.viewportCol, placed?.viewportRow], size: [placed?.pixelWidth, placed?.pixelHeight], rgba: [...(terminal.kittyGraphics.image(1)?.rgba() ?? [])] }));
// Built-in objects are read-only only in a program compiled ahead of time.
let aot = false;
try {
  Math.max = () => 0;
} catch {
  aot = true;
}
console.log(JSON.stringify({ aot }));
