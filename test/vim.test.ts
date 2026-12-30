// Drives the real vim through a terminal process, with nothing but this package: it encodes what a person does, and reads
// the screen after each step.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { focus, key, Mode, mouse, Search, SelectionGesture, Terminal } from "../src/index.ts";

const COLS = 60, ROWS = 12, CELL = { width: 8, height: 16 };
// Not on Windows: there a program's output goes through the system's console, which draws the screen again in its own way.
const vim = process.platform === "win32" ? null : Bun.which("vim");
const home = mkdtempSync(join(tmpdir(), "libghostty-vt-bun-vim-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test.skipIf(vim === null)("vim: type, move, select, search, paste, and quit", async () => {
  const file = join(home, "notes.txt");
  using terminal = new Terminal(COLS, ROWS);
  using keys = new key.Encoder();
  using pointer = new mouse.Encoder();
  using gesture = new SelectionGesture(terminal);
  using search = new Search(terminal);
  terminal.onSize(() => ({ rows: ROWS, columns: COLS, cellWidth: CELL.width, cellHeight: CELL.height }));
  pointer.setSize({ screenWidth: COLS * CELL.width, screenHeight: ROWS * CELL.height, cellWidth: CELL.width, cellHeight: CELL.height });

  // The encoding is set here, because not every system has the same UTF-8 locale. The file is given by its name alone, because
  // a Mac's temporary folder has a path longer than a line.
  const settings = "set encoding=utf-8 mouse=a ttymouse=sgr showmode ruler hlsearch nomore t_ut= shortmess+=I";
  const child = Bun.spawn([vim!, "-N", "-u", "NONE", "-i", "NONE", "-n", "--cmd", settings, "notes.txt"], {
    cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin", TERM: "xterm-256color", LC_ALL: "C" },
    terminal: { cols: COLS, rows: ROWS, name: "xterm-256color", data: (_, data) => { terminal.vtWrite(data); } },
  });
  await using pty = child.terminal!;
  terminal.onPtyWrite((_, data) => { pty.write(data); });

  const line = (y: number): string => terminal.text().split("\n")[y] ?? "";
  /** Waits until the screen is as it should be. */
  async function shows(what: string, ready: () => boolean): Promise<void> {
    for (const end = performance.now() + 10_000; !ready(); await Bun.sleep(5)) {
      if (performance.now() > end) throw new Error(`vim never showed ${what}. The cursor is at ${terminal.cursorX}, ${terminal.cursorY}:\n${terminal.text()}`);
    }
  }
  const cursorAt = (x: number, y: number) => (): boolean => terminal.cursorX === x && terminal.cursorY === y;
  const press = (event: key.Event): void => { pty.write(keys.setOptionsFromTerminal(terminal).encode(event)); };
  const type = (text: string): void => {
    for (const letter of text) {
      if (letter === "\n") press({ key: "Enter" });
      else press({ utf8: letter, unshiftedCodepoint: letter.toLowerCase().codePointAt(0)! });
    }
  };
  const middle = (x: number, y: number): mouse.Position => ({ x: (x + 0.5) * CELL.width, y: (y + 0.5) * CELL.height });
  const click = (action: mouse.Action, x: number, y: number): void => { pty.write(pointer.setOptionsFromTerminal(terminal).encode({ action, button: "left", position: middle(x, y) })); };
  const on = (x: number, y: number) => terminal.gridRef({ space: "viewport", x, y });

  try {
    await shows("its empty screen", () => terminal.activeScreen === "alternate" && line(1) === "~" && terminal.isMouseTracking && terminal.mode(Mode.BRACKETED_PASTE));

    // Type.
    type("i");
    await shows("insert mode", () => line(ROWS - 1).includes("-- INSERT --"));
    type("the first line\nneedle in the middle\n\u4f60\u597d wide, and a needle\nthe last line");
    await shows("the text", () => line(3) === "the last line");
    expect(terminal.text().split("\n").slice(0, 5)).toEqual(["the first line", "needle in the middle", "\u4f60\u597d wide, and a needle", "the last line", "~"]);
    press({ key: "Escape" });
    await shows("normal mode", () => !line(ROWS - 1).includes("INSERT"));

    // Move, with keys that depend on the modes vim set, and with the mouse.
    expect(terminal.mode(Mode.DECCKM)).toBe(true);
    press({ key: "ArrowUp" });
    press({ key: "Home" });
    await shows("the cursor on the wide line", cursorAt(0, 2));
    press({ key: "ArrowRight" });
    await shows("the cursor past a wide character", cursorAt(2, 2));
    press({ key: "Home", mods: key.Mods.CTRL });
    await shows("the cursor at the top", cursorAt(0, 0));
    click("press", 10, 1);
    click("release", 10, 1);
    await shows("the cursor under the mouse", cursorAt(10, 1));

    // Select: a drag in vim's own visual mode, and then a double click that this package turns into a selection.
    click("press", 4, 0);
    click("motion", 8, 0);
    click("release", 8, 0);
    await shows("visual mode", () => line(ROWS - 1).includes("-- VISUAL --") && terminal.cursorX === 8);
    type("U");
    await shows("the selected word in capitals", () => line(0) === "the FIRST line");
    const double = { position: middle(2, 1), repeatInterval: 500, repeatDistance: CELL.width };
    expect(gesture.press(on(2, 1), { ...double, time: 1000 })).toBeNull();
    gesture.release(on(2, 1));
    const word = gesture.press(on(2, 1), { ...double, time: 1100 })!;
    expect([word.text(), gesture.clickCount]).toEqual(["needle", 2]);
    terminal.selection = word;
    const copied = terminal.selection!.text();

    // Search: in vim, and on its screen.
    type(`/${copied}\n`);
    await shows("the first match", cursorAt(0, 1));
    type("n");
    await shows("the second match", cursorAt(17, 2));
    search.needle = "NEEDLE";
    search.run();
    const places = search.matches().map((match) => terminal.pointFromGridRef(match.start, "viewport"));
    expect(places).toEqual([...(line(ROWS - 1).includes("needle") ? [{ x: 1, y: ROWS - 1 }] : []), { x: 17, y: 2 }, { x: 0, y: 1 }]);

    // Paste. Vim asked for bracketed paste, so the line end is safe, and the text is not taken for commands.
    type("Go");
    await shows("insert mode again", () => line(ROWS - 1).includes("-- INSERT --") && terminal.cursorY === 4);
    expect(terminal.paste("pasted: dd :q!\nand a second line")).toBe(true);
    await shows("the paste", () => line(5) === "and a second line");
    expect(line(4)).toBe("pasted: dd :q!");
    press({ key: "Escape" });
    await shows("normal mode after the paste", () => !line(ROWS - 1).includes("INSERT"));
    if (terminal.mode(Mode.FOCUS_EVENT)) pty.write(focus.encode("lost")); // Which must not show up as text.

    // Quit.
    type(":wq\n");
    expect(await Promise.race([child.exited, Bun.sleep(10_000).then(() => "vim did not quit")])).toBe(0);
    await shows("the shell's screen again", () => terminal.activeScreen === "primary");
    expect(readFileSync(file, "utf8")).toBe("the FIRST line\nneedle in the middle\n\u4f60\u597d wide, and a needle\nthe last line\npasted: dd :q!\nand a second line\n");
  } finally {
    child.kill("SIGKILL"); // Only this vim. It has a session of its own.
    await child.exited;
  }
}, 60_000);
