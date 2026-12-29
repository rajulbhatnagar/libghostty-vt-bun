// A whole program with the library inside it, for `bun compile`. Prints a screen, then where the library came from.
import library from "../prebuilds/linux-x64/libghostty-vt.so" with { type: "file" };
import { loadLibrary, RenderState, Terminal } from "../src/index.ts";

loadLibrary(library);
using terminal = new Terminal(20, 2);
using state = new RenderState();
let bells = 0;
terminal.onBell(() => bells++);
terminal.vtWrite("\x1b[1;32mhello\x1b[0m \u4f60\u597d\x07\r\nfrom a program");
const snapshot = state.update(terminal);
for (const row of snapshot.dirtyRows()) console.log(row.cells().map((cell) => cell.text).join(""));
console.log(JSON.stringify({ bells, bold: snapshot.rows[0]!.cell(0).style.bold, fg: snapshot.rows[0]!.cell(0).style.fgColor }));
// Built-in objects are read-only only in a program compiled ahead of time.
let aot = false;
try {
  Math.max = () => 0;
} catch {
  aot = true;
}
console.log(JSON.stringify({ aot, embedded: library.startsWith("/$bunfs/") }));
