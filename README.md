# libghostty-vt-bun

Unofficial [Bun](https://bun.com) bindings for [libghostty-vt](https://lib.ghostty.org/vt/), the terminal library from the [Ghostty](https://ghostty.org) project. Not affiliated with or endorsed by Ghostty.

**Early work.** Until 1.0, a new version may change the interface. What works:

- `Terminal`: feed it a program's output, answer the program, scroll through the history, and read its title, cursor, modes, and colours
- `RenderState`: read the screen as rows and cells, with text, colours, and styles, and see which rows changed
- `GridRef`: look at one cell anywhere, history included
- `Formatter`, `text()`, and `vt()`: export as text, escape sequences, or HTML
- `key`, `mouse`, `focus`, and `paste`: turn what a person does into the bytes a program expects
- `Selection`, `SelectionGesture`, and `Search`: select, copy, and find text, history included
- Callbacks for progress, shell prompts, and what else programs tell a terminal
- `kittyGraphics`, `imagePlacements`, and `sys`: show the images that programs send with the Kitty graphics protocol
- `encodeSnapshot()` and `snapshot`: save a whole terminal as bytes, and load it again. **Experimental**
- `color`, `unicode`, `sgr`, `osc`, and `buildInfo`: colours, text widths, and single escape sequences, without a terminal

**Platforms:** Mac, Linux with glibc or musl, and Windows, each on x64 and arm64. A platform counts as supported once every test passes on it, and [the latest runs](https://github.com/rajulbhatnagar/libghostty-vt-bun/actions/workflows/test.yml) show that for each.

## Install

You need [Bun](https://bun.com) 1.5.

```sh
bun add libghostty-vt-bun
```

The native files are in a package of their own for each platform, and Bun installs only the one that fits, about 1 MB to download. There are no other dependencies, and no script runs when you install it. TypeScript also needs `@types/bun`, as in every Bun project.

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

### Draw it yourself

Most of a screen stays the same from one frame to the next, or only moves. So keep what you drew of each line:

```ts
const drawn = new Map<bigint, { data: Uint32Array; picture: Picture }>();
renderState.overscan = { above: 1, below: 1 }; // more rows than fit, for scrolling by less than a row

function frame() {
  const snapshot = renderState.update(terminal);
  if (snapshot.colors !== colors) drawn.clear(); // the theme changed
  colors = snapshot.colors;
  for (const row of snapshot.rows) {
    let line = drawn.get(row.id); // the id stays with a line when it scrolls
    if (line?.data !== row.data) drawn.set(row.id, (line = { data: row.data, picture: draw(row.data) }));
    place(line.picture, row.y); // -1 is the row above the screen
  }
  snapshot.clean();
}
```

**`row.data` is the same array for as long as nothing in the line changes.** After a scroll by one line, only that line has a new one. `row.selection` is not part of it, and neither is the cursor. Remove from `drawn` what is no longer in `snapshot.rows`.

### Run a program in it

```ts
const terminal = new Terminal(80, 24);
const child = Bun.spawn(["bash"], {
  terminal: { cols: 80, rows: 24, data: (_, data) => terminal.vtWrite(data) },
});
terminal.onPtyWrite((_, data) => child.terminal?.write(data)); // programs ask questions, such as where the cursor is
terminal.onTitleChanged(() => console.log(terminal.title));
terminal.onDesktopNotification((_, { title, body }) => console.log(title, body));
```

### What programs tell the terminal

```ts
terminal.onProgressReport((_, { state, progress }) => tab.setProgress(state, progress)); // a build at 40 %
terminal.onSemanticPrompt((_, event) => console.log(event)); // a command starts, or ends with an exit code. The shell has to be set up for it
terminal.onXtversion(() => "my-terminal 1.0"); // what to call yourself when a program asks
```

There are also `onProgramStatus`, `onResizeWindow`, `onEnquiry`, and `onUnknownSequence`, which needs `unknownMaxBytes` as well. **All of it is only what a program says.** Any program can, so do not act on it without a check.

To stop at the end of a certain kind of sequence, for example to handle it before what comes next:

```ts
let rest = output; // a Uint8Array
for (let stop; (stop = terminal.vtWriteUntil(rest, Boundary.OSC_END)) !== null; rest = rest.subarray(stop.consumed)) look(terminal);
```

To tell a program something it has not asked for now, `report` makes the bytes:

```ts
if (terminal.mode(Mode.COLOR_SCHEME_REPORT)) child.terminal?.write(report.encodeColorScheme("dark"));
```

### Memory

```ts
terminal.memoryUsage.primary.residentBytes;                       // what the main screen and its history take
const step = () => { if (terminal.compress("incremental") === "pending") setTimeout(step, 10); };
step(); // when the terminal is idle
```

This took 100,000 lines from 104 MB to 3 MB, in steps of less than half a millisecond. What is compressed is read as before. More output makes more to compress: `compressionActivity` changes then.

### History

```ts
terminal.scrollbackMaxBytes = 50_000_000;
terminal.scrollbackMaxLines = 10_000;
terminal.resizePullScrollback = false; // a taller window gets empty rows, not rows from the history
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

### Save and load a whole terminal

**Experimental: the bytes may look different in any version of libghostty-vt.** Load them with the version that made them, and do not keep them for a later one.

```ts
import { snapshot } from "libghostty-vt-bun";

terminal.continuationMaxBytes = 1_000_000; // before the first output: see below
const bytes = terminal.encodeSnapshot();   // both screens, history, modes, colours, title, limits

const copy = new snapshot.Decoder(bytes).decode(); // a new Terminal, all at once

// Or the screen first, and the history after it, from the newest to the oldest:
using loading = new snapshot.Decoder(bytes).ready();
draw(loading.terminal);                    // it can be shown, written to, and resized from here on
while (loading.next() !== null);           // or one call at a time, from a timer. null: complete, and undamaged
```

- **To send the screen before the rest,** `snapshot.readyLength(bytes)` says how many bytes `ready()` needs. That is 70 KB of 15 MB for a terminal with 64,000 rows.
- **`encodeSnapshot()` throws a `GhosttyError` with the code `"MidSequence"` when it is not possible right now,** because the output so far ends in the middle of an escape sequence. Try again once `isVtGround` is true. With `continuationMaxBytes` set, the unfinished part is kept and saved too, so this happens only for longer ones.
- **Damaged, cut off, or foreign bytes throw** `"InvalidValue"`. What `next()` loaded before that stays good. The checksums find accidents, not forgeries, so load only what comes from a program you trust.
- **Not saved:** callbacks, how far it is scrolled, the selection, `continuationMaxBytes`, `clipboardWriteMaxBytes`, `resizePullScrollback`, and the settings for images. Set them again. The limit for images is one of the `Decoder` too, because it decides what is loaded.
- The official WebAssembly file of the same version loads these snapshots, and the other way round. **One gap in the library: a snapshot made by WebAssembly loses its links here** where only one or two are close together. The text stays. Snapshots made here keep theirs everywhere.
- A snapshot holds everything that was printed, passwords included.

### Keys, mouse, and paste

```ts
import { key, mouse } from "libghostty-vt-bun";

using keys = new key.Encoder();
using pointer = new mouse.Encoder();
pointer.setSize({ screenWidth: 640, screenHeight: 384, cellWidth: 8, cellHeight: 16 });

// What a program expects changes as it runs, so take over the terminal's modes before each event.
child.terminal?.write(keys.setOptionsFromTerminal(terminal).encode({ key: "ArrowUp" }));
child.terminal?.write(keys.encode({ key: "KeyC", utf8: "c", mods: key.Mods.CTRL, unshiftedCodepoint: 99 }));
child.terminal?.write(pointer.setOptionsFromTerminal(terminal).encode({ button: "left", position: { x: 30, y: 12 } }));

terminal.paste(text); // goes out through onPtyWrite
```

- Keys have the names of `KeyboardEvent.code` in a browser. A key that types something also needs that as `utf8`.
- **On a Mac, Option with a letter sends the character it types,** not Alt and the letter, unless you call `setMacosOptionAsAlt(true)`. Command with a letter sends nothing. A program that asked for more detailed keys, as with the Kitty keyboard protocol, does get Command, and Option too unless it is in `consumedMods`. So keep your own shortcuts from the encoder.
- **`paste` throws a `GhosttyError` with the code `"Rejected"` for text that could run a command**, and sends nothing. That is a line end, unless the program can tell a paste from typing. Ask the person, then use `{ allowUnsafe: true }`.

- **To paste more than text,** such as an image, say what there is: `terminal.paste({ mimes: ["image/png", "text/plain"], read: (mime) => dataOf(mime) })`. A program that turned on paste events is told the kinds, and asks for one through `onClipboardRead`, where `granted` is then true. Every other program gets the text.

### The clipboard

A program can write to the clipboard and ask to read it. **Any program can, also one on another computer, so ask the person before you let it read.** Without these callbacks the answer is no.

```ts
terminal.onClipboardRead(async (_, { location, mimes, name }) => {
  if (location !== "standard" || !mimes.includes("text/plain")) return null; // no
  const allowed = await Promise.race([
    askPerson(`${name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "") || "A program"} wants to read your clipboard. Allow it?`), // true or false, from a window of yours
    Bun.sleep(30_000), // nobody answered: that is a no
  ]);
  return allowed === true ? { contents: [{ mime: "text/plain", data: await readClipboard() }] } : null;
});
terminal.onClipboardWrite(async (_, { contents }) => {
  const text = contents.find(({ mime }) => mime === "text/plain"); // the same content can come in several forms, or none to clear it
  if (text === undefined) return false;
  await writeClipboard(new TextDecoder().decode(text.data));
  return true; // it is there
});
```

- **Return the answer, or a promise for it.** The terminal goes on while you decide, and the answer goes out through `onPtyWrite`, in the form the program asked in. What the program asks in the meantime is answered first.
- **`null`, `false`, an error, and a rejected promise all mean no.** `vtWrite` throws the error of a callback, but nobody hears of a rejected promise, so catch what you want to know.
- **Set a time limit,** as above. A program can give up or end before you answer, and the answer is then typed into whatever runs next. Nothing is sent after `close()` or `reset()`.
- **`name` is whatever the program says.** It can have line ends and escape sequences in it, so take those out before you show it, as above.
- `clipboardWriteMaxBytes` limits what a program may write with the Kitty protocol (OSC 5522). It starts at 64 MiB. With OSC 52 the most is 6 MB, and the library has no setting for that.
- To tell programs that there is a clipboard, return `DeviceAttributeFeature.CLIPBOARD` among the features in `onDeviceAttributes`.

### Select and search

```ts
const word = terminal.selectWord(terminal.gridRef({ space: "viewport", x: 4, y: 0 }));
word?.text();              // to copy it
terminal.selection = word; // to show it: rows of a snapshot then have `selection`

using search = new Search(terminal);
search.needle = "error";
search.run();              // or feed() and tick() from a timer, to stay responsive
search.selectNext();       // goes to the newest match and scrolls to it. Again for the one before
```

`SelectionGesture` turns presses, drags, and double clicks into selections. A `Selection` is for use at once, like a `GridRef`. To keep a place, use `terminal.trackGridRef()`, which follows its cell when the terminal scrolls or changes size.

### Images

A program can send images with the Kitty graphics protocol. The library stores them and works out where they go, and you draw them. This is a frame of an app that draws on a graphics card:

```ts
import { sys } from "libghostty-vt-bun";

sys.setPngDecoder(sys.decodePng);          // once. Without it, PNG images are refused
terminal.resize(cols, rows, cellWidth, cellHeight); // in pixels. Without the last two there are no placements
const textures = new Map<bigint, Texture>();

function frame() {
  const next = terminal.kittyGraphics.tickAnimation(performance.now()); // when the next picture is due, or null
  const snapshot = renderState.update(terminal);
  for (const placement of snapshot.imagePlacements) { // in the order to draw them
    let texture = textures.get(placement.imageGeneration);
    if (texture === undefined) {
      const image = terminal.kittyGraphics.image(placement.imageId)!;
      texture = upload(image.rgba()!, image.width, image.height); // your own copy
      textures.set(placement.imageGeneration, texture);
    }
    drawImage(texture, placement); // its layer, cell, size, and part of the image
  }
}
```

- **What changed:** `snapshot.dirty` does not count images. `snapshot.imagePlacementsGeneration` is another number whenever `imagePlacements` is another list, so you can keep what you made from it. `imageGeneration` is another number whenever the pixels are, and no two images share one, also of different terminals. So one map can serve them all. Remove the textures that no list uses any more.
- **`rgba()` and `data()` return a copy that is yours.** They throw a `GhosttyError` with the code `"Stale"` if the image was replaced or removed since you got it. Ask for it again then.
- **Do not draw the character U+10EEEE.** It stands for a piece of an image, which is in the list.
- **Memory:** `kittyImageStorageLimit` holds for each of a terminal's two screens. It starts at 10 MB, enough for one photo of 1920x1080 and not for two. A program can also send packed data that takes up to 400 MB for a moment, whatever the limit. macOS 26 on Apple silicon can go on counting such memory as used until it needs the room.
- **Images from files are off,** and any program can ask for them, also one on another computer. Read what `isKittyImageFromFileAllowed`, `kittyImageTempFileDir`, and `isKittyImageFromSharedMemAllowed` say before you turn them on.
- **The PNG decoder and `sys.setLogger()` serve all terminals of a thread.** A `Worker` sets its own. A broken image never makes `vtWrite` throw: the logger gets the reason.

### Without a terminal

```ts
import { buildInfo, color, osc, sgr, unicode } from "libghostty-vt-bun";

// 256 colours that go with a theme
const background = color.parse("#1d1f21"), foreground = color.parse("rgb:c5/c8/c6");
terminal.defaultColorPalette = color.generatePalette(background, foreground, { base: themeColors }); // its 16
color.contrast(foreground, background); // 9.8. Quick enough for every cell of every frame

// How many cells text takes, before it is in a terminal
for (const { text, width } of unicode.graphemes("e\u0301\u4f60")) console.log(text, width); // 1, then 2

// What is in ESC[1;4:3m
for (const attribute of new sgr.Parser().setParams("1;4:3")) console.log(attribute); // bold, then a curly underline

// What is between ESC] and its end
using parser = new osc.Parser();
parser.nextBytes("2;hello");
parser.end(0x07); // { kind: "changeWindowTitle", title: "hello" }

buildInfo.versionString(); // "1.1.0", of the library
```

- **`unicode.graphemes` measures as a terminal does with `Mode.GRAPHEME_CLUSTER` on.** With it off, add up `unicode.codepointWidth` of each code point.
- For most OSC sequences the library tells only the `kind`. To read others yourself, set `unknownMaxBytes`: a sequence that the library does not know then comes with its `content`.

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
bun run check:notices      # so are the licences in THIRD-PARTY-NOTICES.txt
bun test/bench.ts          # speed
bun test/bench-snapshot.ts # speed and memory of saving and loading 64 MiB of history
```

`build:library` makes two files in `prebuilds/<platform>/`: the library, and a small helper from [native/helper.c](native/helper.c). Bun cannot pass a C struct by value, and the helper does that for eight functions and three callbacks. It also gives each thread its own PNG decoder and logger. The library is built from the libghostty-vt 1.1.0 source in about 3 minutes, after a check of its signature. For Windows it is the official file from the same signed release. None of these files is in git.

Without a name it builds for the machine it runs on, and one machine can build for all of them:

```sh
bun run build:library darwin-arm64 win32-x64   # or: all
bun run build:library --helper                 # only the helper, in seconds
bun run check:library                          # compares all files with native/checksums.txt
```

The names are `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `linux-arm64-musl`, `linux-x64-musl`, `win32-arm64`, and `win32-x64`. [native/checksums.txt](native/checksums.txt) has the checksum of every file. Zig 0.17.0 on Linux x64 gives exactly those.

[The workflow](.github/workflows/test.yml) builds all of them and the packages, runs every test on each platform, and installs the packages there.

The tests replay [recordings](test/recordings) of a shell, `less`, `vim`, and `tmux`, and compare every cell with the official WebAssembly build of the library, and so do the tests of keys, mouse, paste, selection, and search. Snapshots go from each library to the other. The WebAssembly file has no images, so those are compared with the library called one value at a time. One test drives the real `vim`, and is skipped where there is none, and on Windows. `fetch:wasm` downloads that and checks its signature. `bun scripts/record.ts` makes new recordings.

### The packages

```sh
bun run build:library all   # once, about 20 minutes. Later: bun run build:library --helper all
bun run package             # nine files in build/: the main package, and one for each platform
bun run try:package         # installs them in an empty folder, and runs a program with them in every way
```

`package` turns `src/` into JavaScript with type declarations, and refuses native files that are not the recorded ones. It lists all that is in each package. The same files always give the same packages, byte for byte. Nothing is published.

The main package, `libghostty-vt-bun`, lists the others as optional dependencies of exactly its own version, so all nine always belong together. Their names end in the platform, as in `libghostty-vt-bun-darwin-arm64`.

Each run of the workflow also keeps the packages it made for a week, as the artifact `package`.

To publish them, see [Releasing](docs/RELEASING.md). A version tag has [another workflow](.github/workflows/release.yml) run the same tests and upload the tested packages to npm, where the owner approves them.

## A new version of the library

`src/generated.ts` holds the library's functions, constants, and struct layouts. A script writes it from the library's own source, for the functions marked "First" or "Second" in [Surface](docs/SURFACE.md). Do not edit it by hand.

```sh
bun run compare 1.1.0 1.2.0   # what changed. Fails if anything was removed or changed
```

If only additions show, set `VERSION` in `scripts/source.ts`, mark any new functions in `docs/SURFACE.md`, run `bun run generate`, and bring `THIRD-PARTY-NOTICES.txt` up to date until `bun run check:notices` passes. These commands download the source, check its signature, and need no Zig.

## In a compiled program

`bun compile` and `bun build --compile` put the library and its helper inside your program. There is nothing to add: import these bindings and compile.

**To compile for another platform, install its package first.** Otherwise the program is still made, and stops with an error when it first uses the library. For Alpine, for example:

```sh
bun install --os=linux --cpu=x64 --libc=musl
bun build --compile --target=bun-linux-x64-musl app.ts
```

This adds it next to your own platform's. When a Linux program is compiled with both the glibc and the musl package installed, it holds the files of both, about 2.5 MB more, and uses the right ones.

**On Linux, `bun compile` and `bun --aot` warn that they could not resolve a package,** the one for the other C library, musl or glibc. That is harmless: a program needs only its own. A finished program does not print it.

While you work in this repository, a program can only hold what you have built. On Linux, `bun build --compile` stops unless both `linux-x64` and `linux-x64-musl` are there (or both for arm64).

To use a library of your own, call `loadLibrary(path)` before anything else.

## More

- [The plan](docs/PLAN.md): what to build, in what order, and what is still undecided
- [Releasing](docs/RELEASING.md): how a version gets to npm
- [Surface](docs/SURFACE.md): every library function, marked first, later, or never
- [Trial](docs/trial.md): the measurements behind the plan

## Licence

These bindings are under the [MIT licence](LICENSE).

libghostty-vt is a separate project, also under MIT, with its own copyright notice. That notice, and those of the projects compiled into the library, are in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt). It is in every package, and must go along whenever the native files are shipped, also inside a compiled program. This repository contains none of those files.
