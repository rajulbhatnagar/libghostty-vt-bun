// A whole program, to run as it is, bundled, or compiled. Prints a screen, then where the library and its helper came from.
import { Formatter, RenderState, Terminal } from "../src/index.ts";
import { native } from "../src/library.ts";

using terminal = new Terminal(20, 2);
using state = new RenderState();
let bells = 0;
terminal.onBell(() => bells++);
terminal.vtWrite("\x1b[1;32mhello\x1b[0m \u4f60\u597d\x07\r\nfrom a program");
const snapshot = state.update(terminal);
for (const row of snapshot.dirtyRows()) console.log(row.cells().map((cell) => cell.text).join(""));
console.log(JSON.stringify({ bells, bold: snapshot.rows[0]!.cell(0).style.bold, fg: snapshot.rows[0]!.cell(0).style.fgColor }));
const answers: string[] = [];
terminal.onPtyWrite((_, data) => answers.push(new TextDecoder().decode(data).slice(1)));
terminal.vtWrite("\x1b[6n\r\n\x1b]2;title\x07last");
using formatter = new Formatter(terminal);
const history = formatter.format().split("\n").length;
terminal.scrollViewport("top");
console.log(JSON.stringify({ answers, title: terminal.title, history, top: terminal.gridRef({ space: "viewport", x: 0, y: 0 }).text, view: terminal.text().slice(0, 5) }));
// Built-in objects are read-only only in a program compiled ahead of time.
let aot = false;
try {
  Math.max = () => 0;
} catch {
  aot = true;
}
// The folder of files inside a compiled program. On Windows it is on a drive that does not exist.
const embedded = [native().path, native().helperPath].map((path) => /^(\/\$bunfs\/|B:[\\/]~BUN[\\/])/.test(path));
console.log(JSON.stringify({ aot, embedded }));
