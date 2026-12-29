# libghostty-vt-bun

Unofficial [Bun](https://bun.com) bindings for [libghostty-vt](https://lib.ghostty.org/vt/), the terminal library from the [Ghostty](https://ghostty.org) project. Not affiliated with or endorsed by Ghostty.

**Early work, not published.** It runs on Linux x64 only, and you build the native library yourself. What works now:

- `Terminal`: feed it a program's output, resize it, and hear its bell
- `RenderState`: read the screen as rows and cells, with text, colours, and styles, and see which rows changed

Not there yet: history and scrolling, the cursor and the title, replies to programs, text export, and other platforms. [The plan](docs/PLAN.md) has the order.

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
- Mistakes throw a `GhosttyError`, and its `code` says what kind. A terminal cannot be changed or closed inside its own callback.

The names follow the Rust bindings, [libghostty-rs](https://github.com/uzaaft/libghostty-rs), in camelCase.

## Build and test

You need [Bun](https://bun.com) 1.5 and [Zig](https://ziglang.org/download/) 0.17.

```sh
bun install
bun run build:library      # or: bun run build:library /path/to/zig
bun run test               # every test, with the JIT and compiled ahead of time
bun run check              # types only
bun run check:generated    # src/generated.ts is what the library's source gives
bun test/bench.ts          # speed
```

`build:library` downloads the libghostty-vt 1.1.0 source, checks its signature, and builds `prebuilds/linux-x64/libghostty-vt.so` in about 3 minutes. That file is not in git.

## A new version of the library

`src/generated.ts` holds the library's functions, constants, and struct layouts. A script writes it from the library's own source, for the functions marked "First" or "Second" in [Surface](docs/SURFACE.md). Do not edit it by hand.

```sh
bun run compare 1.1.0 1.2.0   # what changed. Fails if anything was removed or changed
```

If only additions show, set `VERSION` in `scripts/source.ts`, mark any new functions in `docs/SURFACE.md`, and run `bun run generate`. These commands download the source, check its signature, and need no Zig.

## In a compiled program

`bun compile` puts the library inside your program if you import it by a fixed path. Load it before anything else:

```ts
import library from "./prebuilds/linux-x64/libghostty-vt.so" with { type: "file" };
import { loadLibrary } from "libghostty-vt-bun";

loadLibrary(library);
```

[test/program.ts](test/program.ts) is a whole example.

## More

- [The plan](docs/PLAN.md): what to build, in what order, and what is still undecided
- [Surface](docs/SURFACE.md): every library function, marked first, later, or never
- [Trial](docs/trial.md): the measurements behind the plan

## Licence

These bindings are under the [MIT licence](LICENSE).

libghostty-vt is a separate project, also under MIT, with its own copyright notice. That notice, and those of the projects compiled into the library, must go along whenever its files are shipped. This repository contains none of its files.
