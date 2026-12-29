# libghostty-vt-bun

Unofficial [Bun](https://bun.com) bindings for [libghostty-vt](https://lib.ghostty.org/vt/), the terminal library from the [Ghostty](https://ghostty.org) project. Not affiliated with or endorsed by Ghostty.

**Early work, not published.** You build the native library yourself, for now. What works:

- `Terminal`: feed it a program's output, answer the program, scroll through the history, and read its title, cursor, modes, and colours
- `RenderState`: read the screen as rows and cells, with text, colours, and styles, and see which rows changed
- `GridRef`: look at one cell anywhere, history included
- `Formatter`, `text()`, and `vt()`: export as text, escape sequences, or HTML

Not there yet: keys, mouse, paste, selection, and search. [The plan](docs/PLAN.md) has the order.

**Platforms:** Mac, Linux with glibc or musl, and Windows, each on x64 and arm64. A platform counts as supported once every test passes on it, and [the latest runs](https://github.com/rajulbhatnagar/libghostty-vt-bun/actions/workflows/test.yml) show that for each.

## Use

```ts
import { RenderState, Terminal } from "libghostty-vt-bun";

using terminal = new Terminal(80, 24);
using renderState = new RenderState();

terminal.onBell(() => console.log("ding"));
terminal.vtWrite("\x1b[1;32mhello\x1b[0m world\x07"); // a string or a Uint8Array

const snapshot = renderState.update(terminal);
for (const row of snapshot.dirtyRows())
  for (const cell of row.cells())
    if (cell.text !== "") console.log(cell.x, row.y, cell.text, cell.fgColor, cell.style.bold);
snapshot.clean(); // drawn: from here on, only new changes are reported
```

- `using` closes both at the end of the block. Without it, call `close()`.
- `snapshot.rows` is every row on screen. Snapshots, rows, and cells never change, so you can keep them.
- For fast drawing, `row.data` has the same row as plain numbers.
- `snapshot.cursor` and `snapshot.colors` have what else a drawing needs.
- Mistakes throw a `GhosttyError`, and its `code` says what kind. A terminal cannot be changed or closed inside its own callback.

### Run a program in it

```ts
const terminal = new Terminal(80, 24);
const child = Bun.spawn(["bash"], {
  terminal: { cols: 80, rows: 24, data: (_, data) => terminal.vtWrite(data) },
});
terminal.onPtyWrite((_, data) => child.terminal?.write(data)); // programs ask questions, such as where the cursor is
terminal.onTitleChanged(() => console.log(terminal.title));
```

### History

```ts
terminal.scrollbackMaxBytes = 50_000_000;
terminal.scrollbackMaxLines = 10_000;
terminal.scrollViewport({ delta: -5 }); // or "top", "bottom", { row: 100 }, { deltaPrompt: -1 }
terminal.gridRef({ space: "screen", x: 0, y: 0 }).text; // the oldest line still kept
```

**Two limits apply, and the smaller one wins.** The one in bytes starts at 10,000, which comes to a few hundred rows, so setting only the lines keeps no more than that. Both are rough: the library drops several hundred rows at once.

A `GridRef` is for use at once. After any call that changes the terminal it throws, because the library would read freed memory. What it returned before stays good.

### Export

```ts
terminal.text(); // what is on screen
other.vtWrite(terminal.vt()); // the same screen in another terminal, for example after a reconnect

using formatter = new Formatter(terminal); // all of it, history included
formatter.emit = "html";
formatter.format();
```

Write `vt()` to a new or reset terminal of the same size. It restores text, styles, links, modes, the cursor's position, and the colours the program changed. It leaves out the history, the shell's screen while a full-screen program runs, the title, and the cursor's shape. If more output is to follow in the new terminal, call it while `isVtGround` is true: output that stops in the middle of an escape sequence would go on as text there.

The names follow the Rust bindings, [libghostty-rs](https://github.com/uzaaft/libghostty-rs), in camelCase.

## Build and test

You need [Bun](https://bun.com) 1.5 and [Zig](https://ziglang.org/download/) 0.17.

```sh
bun install
bun run build:library      # or: bun run build:library --zig /path/to/zig
bun run fetch:wasm         # the tests compare with it
bun run test               # every test, with the JIT and compiled ahead of time
bun run check              # types only
bun run check:generated    # src/generated.ts is what the library's source gives
bun test/bench.ts          # speed
```

`build:library` makes two files in `prebuilds/<platform>/`: the library, and a small helper from [native/helper.c](native/helper.c). Bun cannot pass a C struct by value, and the helper does that for two functions. The library is built from the libghostty-vt 1.1.0 source in about 3 minutes, after a check of its signature. For Windows it is the official file from the same signed release. None of these files is in git.

Without a name it builds for the machine it runs on, and one machine can build for all of them:

```sh
bun run build:library darwin-arm64 win32-x64   # or: all
bun run build:library --helper                 # only the helper, in seconds
bun run check:library                          # compares all files with native/checksums.txt
```

The names are `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `linux-arm64-musl`, `linux-x64-musl`, `win32-arm64`, and `win32-x64`. [native/checksums.txt](native/checksums.txt) has the checksum of every file. Zig 0.17.0 on Linux x64 gives exactly those.

[The workflow](.github/workflows/test.yml) builds all of them and runs every test on each platform.

The tests replay [recordings](test/recordings) of a shell, `less`, `vim`, and `tmux`, and compare every cell with the official WebAssembly build of the library. `fetch:wasm` downloads that and checks its signature. `bun scripts/record.ts` makes new recordings.

## A new version of the library

`src/generated.ts` holds the library's functions, constants, and struct layouts. A script writes it from the library's own source, for the functions marked "First" or "Second" in [Surface](docs/SURFACE.md). Do not edit it by hand.

```sh
bun run compare 1.1.0 1.2.0   # what changed. Fails if anything was removed or changed
```

If only additions show, set `VERSION` in `scripts/source.ts`, mark any new functions in `docs/SURFACE.md`, and run `bun run generate`. These commands download the source, check its signature, and need no Zig.

## In a compiled program

`bun compile` and `bun build --compile` put the library and its helper inside your program. There is nothing to add: import these bindings and compile. The program holds the files of the system and processor it is compiled for. On Linux it holds those for glibc and for musl, about 2.5 MB more, and picks the right ones when it starts.

While you work in this repository, a program can only hold what you have built. On Linux, `bun build --compile` stops unless both `linux-x64` and `linux-x64-musl` are there (or both for arm64).

To use a library of your own, call `loadLibrary(path)` before anything else.

## More

- [The plan](docs/PLAN.md): what to build, in what order, and what is still undecided
- [Surface](docs/SURFACE.md): every library function, marked first, later, or never
- [Trial](docs/trial.md): the measurements behind the plan

## Licence

These bindings are under the [MIT licence](LICENSE).

libghostty-vt is a separate project, also under MIT, with its own copyright notice. That notice, and those of the projects compiled into the library, must go along whenever its files are shipped. This repository contains none of its files.
