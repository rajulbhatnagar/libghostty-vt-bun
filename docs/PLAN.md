# Plan: Bun bindings for libghostty-vt

## The answer

**It can be built, and nobody has done it for the stable 1.x library.** Two Bun packages exist, both tied to versions from before 1.0.

**Recommended path:**
1. Bind 38 of the library's 216 functions first: create a terminal, feed it bytes, read the screen or one cell, scroll, export text.
2. Generate the low-level code from the library's own headers and self-description. Write the safe TypeScript layer by hand, shaped like the Rust bindings, [libghostty-rs](https://github.com/uzaaft/libghostty-rs).
3. Copy changed rows into JavaScript once per frame, and draw from that copy.
4. Build the library ourselves for Linux and Mac. Use the official files on Windows.

**First step:** on Linux x64 only, a `Terminal` that takes bytes and reports the bell, a `RenderState` that returns the cells, and safe freeing of both. About 600 lines with tests.

**Does compiling ahead of time (AOT) or using the JIT make a difference? Yes for small calls, no for big ones.**

| | JIT | AOT |
|---|---:|---:|
| One small call | 2 to 3 ns | 38 to 40 ns |
| Screen read by row (120x40) | 22 us | 82 us |
| Screen read cell by cell | 43 us | 517 us |
| Feeding coloured bytes | 180 MB/s | 185 MB/s |
| One callback | 70 ns | 57 ns |
| Start the program and read one screen | 19 ms | 14 ms |

It does not change the public interface, but it settles it: nothing that reads a whole screen may make a library call per cell. The library loads from disk and from inside the program under AOT. Tests must run both ways.

**Settled before publishing:** the name (section 10), and the licence: MIT.

**Done so far:** steps 1 to 12. What building them changed in this plan is marked with the step, such as "step 1", below.

## Choices for the owner

| # | Choice | Default | If chosen otherwise |
|---|---|---|---|
| 1 | Which licence? | **Decided: MIT**, the same as the library | - |
| 2 | FFI or WebAssembly? | FFI, as asked | See below. The TypeScript layer stays, steps 4 and 5 shrink a lot |
| 3 | Start fresh, or extend `libghostty-vt` on npm? | Fresh | Move someone else's code to 1.x, with their agreement |
| 4 | Which platforms first? | Linux x64, Mac arm64, then the rest | Only step 4 moves |
| 5 | One package, or one per platform? | **Decided: one per platform**, and a main one that lists them as optional dependencies (step 5). Most native packages on npm do it this way | - |
| 6 | Package name | **Decided:** `libghostty-vt-bun` | - |

**Choice 2 is closer than it looks.** WebAssembly reads the screen as fast (20 us with the JIT, 48 us under AOT). It is one official file for every platform, needs no C, and a bad pointer is an ordinary error. With FFI, a bad pointer ends the whole Bun process. FFI's gain is feeding bytes: about twice as fast with the JIT and almost three times under AOT. WebAssembly still manages 67 MB/s or more. Pick FFI for heavy output, or WebAssembly if one crash would take down something important. The low-level calls sit behind one small module, so changing later is cheap.

## 1. Who uses it

- **Testing terminal programs:** feed a program's output in, check what the screen shows.
- **A server that remembers the screen,** to send after a reconnect instead of old bytes.
- **A Bun terminal interface** that shows another program in a pane.
- **A native terminal app** that links this package, makes its calls directly, and draws the screen itself (step 11), on a graphics card for example. It may have twenty terminals open. Images (step 12) are made for it.

The first two come first. The others also need keys and selection, which step 7 added. **Out of scope:** the drawing itself, fonts, starting programs (Bun does that), browsers, Node.

**A limit for the second use:** while a full-screen program runs, the export holds only that program's screen. The shell screen behind it is missing after the program quits.

## 2. Is there one already?

| Package | What it is | State |
|---|---|---|
| `libghostty-vt` 0.6.3 | Bun FFI, Apache-2.0 | Closest. Pre-1.0, last published May 2026. No Windows or Intel Mac |
| `libghostty-bun` 0.1.0 | Bun FFI, MIT | Pre-1.0, July 2026. Linux x64 file only |
| `libghostty-vt-node` 0.1.0 | WebAssembly, MIT | Runs in Bun. Pre-1.0, August 2026. Text export, no cells |
| `@victor-software-house/ghostty-wasm` 0.0.3 | WebAssembly, MIT | Official 1.0.2 files, active. Raw calls only, no safe layer |
| `@coder/libghostty-vt-node`, `@termless/ghostty-native` | Node add-ons, MIT | Both before 1.0 of the library. The second is active but uses Ghostty's internals |

None makes this unnecessary. For text only, and if an old version is fine, `libghostty-vt-node` already does the job.

## 3. What to bind

216 functions, 87 enums, 63 structs, 31 callback types. **First 38, second 124, never 54.** [SURFACE.md](SURFACE.md) lists every one with the reason.

- **First:** terminal, screen and cells, single cells anywhere in history, scrolling, export, modes, and four callbacks (replies, bell, title, size).
- **Second:** keys, mouse, paste, selection, search, snapshot (step 8), OSC and SGR parsing, colours, and widths (step 10), the rest of the terminal (step 11), and images (step 12).
- **Never:** custom allocators, streaming writers, WebAssembly-only calls.

## 4. How the code is made

A script, `scripts/generate.ts`, reads the C headers for functions, and the library's JSON description for structs, enums and keys. Its output, `src/generated.ts`, is committed, so changes show in review. It covers every function marked "First" or "Second" in [SURFACE.md](SURFACE.md) (step 2).

- **Structs and enums:** taken from the description, which is identical on Linux x64 and Mac arm64. The source carries it as a file, so neither the generator nor the comparison needs a build (step 2). A test compares the committed numbers with what the loaded library reports.
- **Modes and flags:** the description does not have the terminal modes, or flags such as the key modifiers. They are `#define`s, and come from the headers (step 2).
- **Cell bits:** read when the library loads, because the library does not promise they stay put.
- **64-bit numbers and strings:** sizes become ordinary numbers after a range check, opaque ids stay `BigInt`, strings are copied at once.
- **Structs passed by value:** Bun cannot do this. A C helper does (5 KB on Linux), for 8 functions and 3 callbacks: the two that return a string (step 11), and the one that `terminal_paste` reads its data from (step 7). It is given the address of the library's function, so it is not tied to one build of the library (step 3).
- **New library version:** `bun run compare 1.0.2 1.1.0` reads the difference. Additions pass, anything removed or changed fails. That one adds 2 functions, 1 struct, 3 keys and 1 mode. Two things are not failures (step 2): cell bits that move, because they are read at load, and a struct that starts with its own size and grows, because the library writes no more than the size it is given.
- **At load:** refuse another major version or an older minor one.

## 5. The TypeScript interface

**Shaped like [libghostty-rs](https://github.com/uzaaft/libghostty-rs), the Rust bindings to the same 1.1.0 release:** the same types, the same names in camelCase, the same order of work. Someone who knows one can use the other. [SURFACE.md](SURFACE.md) has the names side by side.

```ts
import { Formatter, RenderState, Terminal } from "libghostty-vt-bun";

using terminal = new Terminal(80, 24);
terminal.scrollbackMaxBytes = 50_000_000;                     // both limits, or the smaller one wins
terminal.scrollbackMaxLines = 10_000;
terminal.onPtyWrite((terminal, data) => child.write(data));   // answers to the program
terminal.onTitleChanged((terminal) => rename(terminal.title));
terminal.vtWrite(output);                                     // string or Uint8Array
terminal.resize(120, 40);
terminal.scrollViewport({ delta: -5 });

using renderState = new RenderState();
const snapshot = renderState.update(terminal);                // copies the changed rows
for (const row of snapshot.dirtyRows())
  for (const cell of row.cells()) draw(cell.x, row.y, cell.text, cell.fgColor, cell.style);
snapshot.clean();

terminal.gridRef({ space: "screen", x: 4, y: 0 }).text;       // one cell, history included

using formatter = new Formatter(terminal);                    // plain text, VT or HTML
formatter.format();
```

**Where it has to differ:**

| In Rust | Here | Why |
|---|---|---|
| Row and cell iterators call the library for every cell | Plain `for` loops over our copy | Per-cell calls are slow under AOT |
| The compiler rejects a reference used too late | Checked when used, and it throws | A stale grid reference reads freed memory, and the library cannot tell. So every changing call counts, and so does the end of every callback: one kept from a callback is stale after it (step 3) |
| `snapshot.rows()` is the number of rows, and a row dies with the next update | `snapshot.rows` is an array of rows. A snapshot and its rows never change, so they can be kept (step 1) | Each changed row is copied into its own array, so nothing needs to be marked stale |
| Two render states on one terminal miss each other's changes | Each sees every change (step 1) | The library marks a change as seen for everyone. Switching readers copies the whole screen again |
| `Result` values | Exceptions with the same error names | Normal in JavaScript |
| Freed when it goes out of scope | `using` or `close()`, with a finalizer as backstop | JavaScript has no such rule |
| A panic in a callback ends the process | The error is thrown again when the outer call returns | Bun allows it |
| Key and mouse events are objects to create and reuse | Plain objects. One native event of each kind is filled in for every use (step 7) | Nothing to close, and the event cannot point to text that is gone |
| A search takes the terminal in every call | It is bound to one terminal, and throws when that changed since the last `feed()` or `run()`. `selectNext()` reads it again by itself (step 7) | Matches are stale references too |
| `Terminal::paste` takes several kinds of data, which count as pasted from the clipboard unless told otherwise | A string or bytes are always typed as text (step 7). Several kinds of data count as they do in Rust (step 11) | What worked before stays as it was. A program that wants a paste as an event gets one only when there is something to choose from, or when asked for |
| An answer about the version or to an enquiry that is too long is not sent | It is an error (step 11) | A mistake that nobody sees is hard to find |
| `RowId` is a type to compare with `==`, and two screens can have the same ones | `row.id` is a `bigint`, and says also which screen of which terminal (step 11) | JavaScript compares objects by address, so an object could not be the key of a `Map`. A line of `vim` would find what was kept for a line of the shell |
| Rust says which rows are dirty, and a scroll makes all of them so | Also `row.data` stays the same array while the line is the same, wherever it is (step 11) | An app can then keep what it drew. See below |
| Row ids change for every line of a block when lines are inserted into it | A line that stayed where and as it was keeps its id until it next changes or the screen scrolls (step 11) | Reading the ids of unchanged rows would cost a call for each, to have the app draw more |
| A decoder reads the caller's bytes, and lends out its terminal | It copies the bytes, and the terminal belongs to the caller from the start (step 8) | The library reads both until the last piece is loaded, and cannot tell whether they are still there |
| Saving in the middle of an escape sequence is an invalid value | An error of its own, `"MidSequence"` (step 8) | It is the one failure that passes by itself, so a caller has to be able to tell |
| A clipboard request is answered by calling `reply`, before the callback returns | The callback returns the answer, or a promise for it (step 9) | A person needs seconds to say yes, and a terminal server cannot stop for that |
| An OSC command borrows from its parser, which needs a `reset` before the next sequence | A plain object, which stays good. `end()` resets by itself (step 10) | A borrowed one would be a stale reference |
| An SGR parser is freed, and says at each step if it failed | It reads everything in `setParams`, so there is nothing to close (step 10) | A sequence has at most 24 parameters from a terminal |
| Colours, palettes, and masks are types with methods | Functions on `{ r, g, b }` and arrays (step 10) | The rest of this package gives and takes those |
| Custom allocators | Left out | Risk without gain |

**Added:** `terminal.text()` for the visible screen and `terminal.vt()` for the one the program draws on, because a formatter includes all history by default. `row.data` gives the raw numbers for fast drawing.

**An app that draws its own terminal (step 11).** These are the lines it would like to write. The interface was made to fit them, starting from how `ghostling_rs`, the small terminal that comes with the Rust bindings, does it:

```ts
// Once for each terminal. Twenty can be open.
terminal.onPtyWrite((_, data) => pty.write(data));
terminal.onXtversion(() => "my-terminal 1.0");
terminal.onProgressReport((_, { state, progress }) => tab.showProgress(state, progress));
terminal.onSemanticPrompt((_, event) => tab.noteCommand(event));
renderState.overscan = { above: 1, below: 1 };                 // for scrolling by less than a row

// Once for each frame.
const snapshot = renderState.update(terminal);
if (snapshot.colors !== colors) drawn.clear();                 // another theme: nothing drawn so far is right
colors = snapshot.colors;
for (const row of snapshot.rows) {
  let line = drawn.get(row.id);
  if (line?.data !== row.data) drawn.set(row.id, line = { data: row.data, picture: draw(row.data) });
  place(line.picture, row.y * rowHeight - scrolledPixels);     // also when it only moved
}
snapshot.clean();

// Whenever nothing else happens.
if (terminal.compress("incremental") === "pending") whenIdle(again);
```

- **Drawing a frame takes one call, and one for each row that changed or moved.** After a scroll by one line, one line is drawn. The rest is found again by `row.id`, and `row.data` is the same array.
- **Nothing holds up the drawing.** A step of `compress` took 0.4 ms at most. `vtWriteUntil` stops where an app wants to look, and goes on from there.
- **Nothing is set for the whole process.** Every setting belongs to one terminal or one `RenderState`.
- **A snapshot cannot load while its bytes still arrive.** The library's decoder can read from a callback, but the callback has to have the next bytes at once: there is no answer for "not yet". Waiting there would stop every terminal in the process. `ready()` needs only the first part, which is small.

**Compressing (step 11).** `compress` counts as a change of the terminal, as every call does that can move its memory. So references, selections, and matches from before throw when used, and a search finds its place again with the next `feed()`. A tracked reference and `terminal.selection` go on.

**What the callbacks do beyond the library's (step 11):**
- `continuation()` throws `"MidSequence"` when the library did not keep the unfinished sequence, and is empty when there is none. The library calls both a wrong value.
- `title` cannot have control characters while `titleReport` is on, nor can an answer from `onXtversion`. Either goes to the program as part of an escape sequence, and whatever ends that early would be read as typed.

**What `vt()` does beyond the library's export (step 3):**
- It sends only the colours the program changed. The library sends all 256, which would replace the other terminal's theme, and does not send changed default colours.
- It joins the rows of a long line only when the other terminal is sure to wrap it in the same places. Always joining moved text in about 1 of 5 made-up screens, and never joining forgets which rows belong together.
- It always writes the modes that `setDefaultMode` touched, and wrapping. The library writes only those that differ from this terminal's own defaults, which the other one may not share.
- It cannot restore the history, the other screen, the title, or the cursor's shape. Joined emoji can come apart if the program changed how they join after printing them.

**What `reset()` does beyond the library's (step 3):** it ends a sequence cut off in the middle, which would swallow the next output, and drops the default colours that the program chose, and the mouse pointer it asked for (step 7).

**What pasting and the encoders do beyond the library's (step 7):**
- `terminal.paste()` refuses what could run a command, as the library does, and there is no way to change that but for one call.
- The library drops two settings of the key encoder whenever it takes over a terminal's modes: Option as Alt, and Windows key records. A terminal cannot say either, so they are set again.
- Built for a Mac, the library sends what Option and a letter type, not Alt and the letter, unless told to. It sends nothing for Command with a letter. Programs that use the Kitty keyboard protocol get both keys all the same. The bindings leave that as it is, and the README says so.
- Control characters in a key's text throw. The library wants the key and its modifiers instead, and would send wrong bytes.
- Mouse positions and sizes over 32,767 pixels throw. The library turns them into 16-bit cell numbers without a check.

**The clipboard (step 9).** Can an answer come after the callback has returned? In the library, no:
- The request and its `reply` function are on the stack of the call. A late `reply` crashed the process in a trial, with the JIT and AOT. A second one in time is ignored.
- A callback that returns without a reply has refused. The library then writes the refusal at once: an empty clipboard for OSC 52, `EPERM` for the Kitty protocol (OSC 5522). A write with OSC 52 or OSC 1337 has no answer at all.
- So a callback cannot just decline and answer later. The program would get two answers, and take the first. The request also leaves out what an answer must repeat: how the sequence ended, and the program's own number for it.

**So a promise means "later", and these bindings hold back the refusal.** It is the next thing the library writes after the callback, and is checked to be one. It shows the end and the number that the answer needs. A no sends it as it is. A yes has the library itself write the answer, from a terminal made for this one question, so nothing here knows how clipboard contents are encoded. For a write, `EPERM` becomes `DONE`.
- This is the smallest interface that lets a person be asked: one callback each, with no reply objects, no request numbers, and no state to clean up. Other callbacks here return their answers too.
- The library's own answer, one given at once, and one given later are the same bytes in 180 requests, and so are those of the WebAssembly file.
- Whatever is not a clear yes is a no: nothing returned, an error, a rejected promise, a wrong value. The error for a wrong value never says what the value was.
- `reset()` and `close()` drop what is open. Otherwise the next program in that terminal could get what the person allowed the last one.
- An error from `onPtyWrite` is dropped when the answer came late. No call is there to throw it, and it would end the process.

**Without a terminal (step 10).** A native terminal app that draws for itself would write this, so the interface was made from it:

```ts
import { buildInfo, color, osc, sgr, unicode } from "libghostty-vt-bun";

// A theme, once: its 16 colours, and 240 more to go with them.
const background = color.parse(theme.background), foreground = color.parse(theme.foreground);
const base = color.defaultPalette().slice(0, 16);
for (const line of theme.palette) {                          // "4=#81a2be"
  const entry = color.parsePaletteEntry(line);
  base[entry.index] = entry.color;
}
terminal.defaultColorPalette = color.generatePalette(background, foreground, { base });
const isLight = color.perceivedLuminance(background) > 0.5;

// While it draws, for a cell whose text can hardly be seen:
if (color.contrast(text, behind) < 3) text = isLight ? black : white;

// What an input method is composing is not in the terminal yet:
for (const { text, width } of unicode.graphemes(composing)) {
  draw(x, y, text);
  x += width;
}

// A sequence of its own, or a line of a log:
for (const attribute of new sgr.Parser().setParams("1;4:3")) apply(attribute);

log(`libghostty-vt ${buildInfo.versionString()}, ${buildInfo.optimizeMode()}`);
```

- `contrast` is called for every cell, so it must not call the library. It is JavaScript, with the library's own numbers.
- `graphemes` was added beside the Rust names. With `graphemeWidth` alone each caller would write the same loop.
- A cluster of its own that takes up no cell, such as half a syllable, is dropped by a terminal, and what follows joins the cell before. `graphemes` gives it a width of 0. In 3,000 made-up texts without those, every cell was the same as in a terminal.
- A terminal ignores a sequence that starts with a colon, has more than 24 parameters, or has a separator after the 24th. `setParams` throws for that text.
- The other colours of a palette are mixed with fractions, and the native library and WebAssembly round about 1 in 200,000 numbers differently, by 1.

**Images (step 12).** The design started from what a terminal app of its own would write for each frame:

```ts
const next = terminal.kittyGraphics.tickAnimation(now);
const snapshot = renderState.update(terminal);
for (const placement of snapshot.imagePlacements) {
  let texture = textures.get(placement.imageGeneration);
  if (texture === undefined) textures.set(placement.imageGeneration, (texture = upload(terminal.kittyGraphics.image(placement.imageId)!.rgba()!)));
  draw(texture, placement);
}
```

- One `update()` still reads everything for a frame. If no image moved or changed, `imagePlacements` is the very same array.
- The list is sorted as it must be drawn, by layer, then `z`, then the image's number. The library gives it in no order, and says that is the reader's part.
- **Numbers that are never used twice.** The library counts the generations of images for the whole process, so one map of textures serves every terminal. Its count for the list starts again with each native render state, so these bindings count lists themselves.
- **Who owns the pixels:** the library, until `data()` or `rgba()` copies them, once. `Image` keeps what it said about itself, and never an address: the image is looked up again, and must have the same generation. Otherwise it throws `"Stale"`.
- `kittyGraphics` is never stale and has nothing to close, because it asks for the storage each time. In Rust the compiler makes sure of that.
- **Animations do not make references stale.** The pictures change, and no cell does.

**The PNG decoder and the logger (step 12).**
- The library calls them on whatever thread uses it, but a Bun callback only works on the thread that made it. In a trial, a `Worker` that showed a PNG hung for good. So the helper holds a decoder and a logger for each thread, and a thread without one refuses PNGs.
- `sys.decodePng` is written here, on top of the `inflateSync` that Bun has, because `Bun.Image` answers with a promise and the library cannot wait. It reads every kind of PNG, and no more pixels than the header says.
- **Before a decoder runs,** the size in the PNG's header is checked against the terminal's limit. What the decoder returns is checked too. If anything is wrong, the image is refused, the logger gets the reason, and `vtWrite` goes on: otherwise any program could make it throw.
- The logger gets its messages after the call, because the library can write one during any call, also where nothing may call it again. At most 1,000 wait, because a program can cause any number.

**Gaps in the library (step 12):**
- Packed pixels (`o=z`) are unpacked whole, up to 400 MB, before their size is checked. That memory is freed at once. macOS 26 on arm64 still counts it: its `malloc` keeps the last 64 freed blocks of more than 2 MB until the system needs the room. So the test of this frees 100 empty ones before it measures.
- Once a folder for temporary files is set, those in `/tmp` and `/dev/shm` are taken as well, if `tty-graphics-protocol` is in their path.
- A path that a program names is opened before anything is checked, also one outside the folder for temporary files. So the program learns whether it could be opened, and a named pipe without a writer blocks `vtWrite` for good. The comments on the settings warn of it.
- There is no limit on the number of placements.
- The official WebAssembly file is built without images. So the tests compare with the library called one value at a time, without these bindings. A test fails once that file has them.

**Kept, with a trap:** history has a line limit and a byte limit, and the smaller one wins. Raise both. The byte limit starts at 10,000, a few hundred rows. The line limit is rough: the library drops whole blocks, so a limit of 100 kept anywhere from 1 to 573 rows (step 3).

**Gaps in the library (step 3):**
- When a program changes a default colour, nothing is reported as changed. So `update()` compares those colours itself, and `snapshot.dirty` is then `"full"`.
- Its render state takes the text and background colours only when both are set, and keeps them after they are gone. So those two are read from the terminal.
- Its export puts the cursor on the wrong row when origin mode is on and the cursor is outside the scrolling region: about 12 of 9,500 made-up screens. Not worked around.

**Gaps in the library (step 7):**
- A search selects the next match after reading only part of what changed, though its documentation says it catches up. It could go to a match whose memory is gone. So these bindings feed it first.
- One step of a search (`tick`) looks at a place in the terminal, though its documentation says it never does. After a change that place may be gone, so `tick()` asks for a `feed()` instead.
- With a piece of history still to look through, a search keeps matches whose memory the terminal has given to other lines since. So after a change, `feed()` finishes that piece and reads the next one.
- While scrolled up, a search keeps the matches on screen for as long as the same memory is there, though a program can have changed it before its lines became history. So `viewportMatches()` looks with a new search then. That took 1.3 ms for a screen with 3,000 matches near it, against 0.02 ms at the bottom with 336.
- A search drops matches that left the history one by one. When most of the history goes at once, because its limit was cut, the next `feed()` takes 2 s for 20,000 matches and 10 s for 50,000. Clearing, resetting, and resizing are quick. Not worked around.
- A tracked reference can lead to the screen that is not in use, where selecting would go wrong. Those references are marked, and selecting with one throws.

**Snapshots (step 8):**
- They are experimental, because the library may change their format in any release. Nothing here knows that format: the end of the usable part comes from the library too.
- `encodeSnapshot()` estimates the room from the memory that the terminal uses. Asking the library for the size takes as long as saving.
- `vt()` of a loaded terminal also writes every mode that differs from a new terminal's. A snapshot carries default modes, and the library does not say which.
- Loading and working can take turns. After a resize the library leaves out the rest of the history, and `next()` then says 0 rows.
- Snapshots with one bit changed, cut off at every length, or made of other data all throw. So the checksums are sound, but they do not stop a forger. As a trial, 32,000 snapshots were damaged and given correct checksums: 5 in 6 loaded, and none crashed.

**Gaps in the library (step 8):**
- **Links get lost from WebAssembly to native.** A snapshot says how much room each page needs for its links, in bytes, and an entry is smaller in a 32-bit build. A page made there with one or two links asks for 112 bytes where a 64-bit build needs 192. The library then drops the links without an error, and keeps the text. With three links or more it was right, and so was every other direction. Not worked around, because that would mean rewriting the snapshot. A test holds these numbers, and fails once the library is fixed.
- A snapshot restores the default shape and blinking of the cursor, but the library has no call to read them. So both say `null` in a loaded terminal.

| Risk | What stops it |
|---|---|
| Use after free, double free | Pointers are private and cleared on close. Later calls throw, a second close does nothing |
| Bad sizes, wrong kind of handle | Checked before the call. No public function takes a pointer |
| A callback changes the array being written | Input is copied first. Without this the library read freed memory, or crashed. No measurable cost |
| Small arrays that move | Only fixed `ArrayBuffer`s are passed |
| Closing, writing or resizing inside a callback | One guard makes every changing method throw |
| Selections, matches, and the selection of a `Formatter` after a change | They count changes as references do, and throw (step 7) |
| A search, gesture, or tracked reference used in the terminal's own callback, closed after its terminal, or forgotten | The same guard throws. Each can be closed or collected before or after the terminal (step 7) |
| Loading into a terminal that was closed, or from its own callback | `next()` checks both and throws. A decoder can be closed or collected before or after its terminal (step 8) |
| An answer about the clipboard after the callback, after `close()` or `reset()`, or for the second time | The library's `reply` is only called inside its callback. Later answers go around it, and are dropped if the terminal is closed or was reset (step 9) |
| An image that is replaced, removed, or on the other screen while a program holds it | Only its number is kept. It is looked up for each use, and throws if it is another one (step 12) |
| A PNG that is broken, huge, or lies about its size. A decoder that throws, gives a promise, a wrong size, or closes the terminal | Checked before and after, and refused. Inside the decoder the terminal cannot be changed (step 12) |
| A decoder or logger called on another thread | Each thread has its own (step 12) |
| Forgotten terminal with callbacks | One native callback serves every terminal, and finds the right one from the call in progress. So nothing holds a terminal, not even weakly (step 1). Written the obvious way, 0 of 300 were freed, against 300 of 300 |

**Cannot be made safe:** a bug in the bindings or the library, or a wrong file loaded by hand. Bun also calls its FFI experimental.

## 6. Reading the screen

`update()` makes one library call per row, decodes it in TypeScript, and copies changed rows only. A throwaway version of this interface, on a full 120x40 screen:

| | JIT | AOT |
|---|---:|---:|
| `update()`, every row changed | 34 us | 107 us |
| Loop over every cell, reading text, colour and bold | 90 us | 75 us |
| One `gridRef` and its text | 0.4 us | 0.6 us |

**Step 1 as built,** on the same screen and machine:

| | JIT | AOT |
|---|---:|---:|
| `update()`, every row changed | 56 to 62 us | 114 to 116 us |
| Loop over every cell, reading text, colour and bold | 84 to 89 us | 113 to 117 us |
| The same from `row.data` | 8 us | 7 us |
| Write one character, `update()`, read its row | 2 to 3 us | 4 to 5 us |

**What step 3 added:**

| | JIT | AOT |
|---|---:|---:|
| `update()`, nothing changed, with the cursor and colours | 0.3 us | 0.6 us |
| One `gridRef` and its text | 0.5 us | 0.7 us |
| `text()` | 15 us | 15 to 17 us |
| `vt()` | 51 to 54 us | 64 to 66 us |
| A `Formatter` over 10,000 lines of history | 3.2 ms | 3.3 ms |

**What step 7 added:**

| | JIT | AOT |
|---|---:|---:|
| `update()`, every row changed, none selected | 48 us | 110 us |
| The same with every row selected | 51 us | 113 us |
| One key, with the terminal's modes | 0.5 us | 0.8 us |
| One mouse move | 0.2 us | 0.4 us |
| `selectWord()`, then its `text()` | 1.2 us | 1.6 us |
| `selectAll()` on a full screen, then its `text()` | 15 us | 15 us |
| Search 10,000 lines of history, no match | 19 ms | 19 ms |
| The same with 80,000 matches | 31 ms | 30 ms |
| `selectNext()` among those | 2.0 ms | 1.9 ms |

**What step 8 added,** for a terminal with 64 MiB of history, 64,000 rows, whose snapshot is 15 MB:

| | JIT | AOT |
|---|---:|---:|
| `encodeSnapshot()` | 34 to 35 ms | 31 to 35 ms |
| `readyLength()` | 0.4 ms | 0.3 ms |
| `ready()`, given only the usable part, 70 KB | 0.3 ms | 0.3 ms |
| `ready()` and every `next()` | 72 to 74 ms | 73 to 76 ms |
| The longest single `next()`, of 168 | 0.6 ms | 0.5 ms |
| `decode()` | 71 to 72 ms | 72 to 74 ms |
| The same with `compressHistory` | 78 ms | 79 to 80 ms |
| Memory of that terminal | 71 MB | 70 MB |
| Memory of the loaded one | 59 to 60 MB | 59 MB |
| The same with `compressHistory` | 15 MB | 2 MB |

The library itself saves in 20 ms. The rest is making the array, and copying the result into one of the right length. The memory with `compressHistory` is what the process grew by, and it reused some that was free.

**What step 9 added:** one answer to a program that reads the clipboard.

| | JIT | AOT |
|---|---:|---:|
| 30 bytes, at once | 2.7 us | 2.6 us |
| 30 bytes, from a promise | 61 us | 61 us |
| 1 MB, at once | 2.8 ms | 3.0 ms |
| 1 MB, from a promise | 2.8 ms | 3.1 ms |

**What step 10 added:**

| | JIT | AOT |
|---|---:|---:|
| `osc.Parser`, a title of 24 characters | 0.7 us | 1.4 us |
| `sgr.Parser`, `1;4:3;38;2;255;128;0` | 0.9 us | 1.2 us |
| `graphemes()`, 120 characters of ASCII | 2 us | 1.3 us |
| `graphemes()`, 120 ideographs | 7 us | 10 us |
| `graphemes()`, 60 family emoji | 6 us | 10 us |
| `contrast()` | 0.01 to 0.03 us | 0.03 to 0.04 us |
| `color.parse()` | 0.3 us | 0.4 us |
| `generatePalette()` | 29 us | 30 us |

The library takes an OSC sequence one byte at a time, so a long one is slow: about 25 MB/s under AOT. Loading takes as long as before.

**What step 12 added,** with 100 images on screen, and with one of 1920x1080:

| | JIT | AOT |
|---|---:|---:|
| `update()`, nothing changed | 0.5 to 0.6 us | 1.1 us |
| The same after an image was added | 5 us | 6 us |
| `kittyGraphics.placements()` | 29 to 34 us | 57 us |
| `kittyGraphics.image(id)` | 0.1 us | 0.3 us |
| `data()`, 8 MB | 0.6 ms | 0.6 ms |
| `rgba()` of an image without alpha | 3 to 4 ms | 2.8 ms |
| `sys.decodePng()`, a photo | 27 to 40 ms | 29 to 40 ms |

A terminal without images pays less than 0.1 us for each `update()`. A large image is copied once, when it is first drawn, so there is no way to read it in slices. A large PNG takes longer than a frame, inside `vtWrite`. About half of that is unpacking, which `Bun.inflateSync` does no faster, and without a limit on what comes out. The rest is undoing the filters of its rows, which could move into the helper.

Loading the library takes 2.9 ms where it took 2.6 ms, since step 9, because it now looks up more functions.

**What step 11 added:** on a machine that was also doing other work.

| | JIT | AOT |
|---|---:|---:|
| `update()`, scrolled by one line, with 10,000 lines of history | 87 us | 116 us |
| The same with 40 rows of overscan each way | 200 us | 231 us |
| One `onProgressReport` | 0.4 us | 0.5 us |
| One `onProgramStatus` | 1.6 us | 1.8 us |
| One `onXtversion`, with its answer | 1.0 us | 1.1 us |
| `vtWriteUntil`, coloured text in 64 KB pieces, no stop | 153 MB/s | 167 MB/s |
| `vtWrite`, the same | 155 MB/s | 163 MB/s |
| `memoryUsage` | 0.5 us | 0.4 us |
| `compress("incremental")`, 100,000 lines: the longest of 293 steps | 0.34 ms | 0.15 ms |
| Memory of that terminal, before and after | 104 MB, 3.3 MB | the same |

Comparing each row with what it was makes `update()` slower when every row changed or moved: by about 15 us for a full screen, with the JIT and ahead of time. Writing one character takes as long as before. In return an app draws one line after a scroll, not 40.

Step 1 is slower than the throwaway version because it does more: each row gets its own memory so that it never changes, bit positions come from the library, and coloured blanks and underline colours are read too. With those taken out, it was as fast.

A frame at 60 Hz is 16,700 us. The slowest case found was a screen full of family emoji, 1,000 to 1,400 us under AOT. A frame reader in our own C could replace the inside of `update()` later without changing the interface. Numbers are in [trial.md](trial.md).

## 7. The library on each platform

| Platform | Library | Helper |
|---|---|---|
| Linux x64, arm64 (glibc 2.17+ and musl) | Our build. No official file exists | Our build |
| Mac arm64, Intel | Our build. The official file is static, and Bun needs a dynamic one | Our build |
| Windows x64, arm64 | Official DLL, checked against the signed checksums (2.7 and 2.2 MB). Upstream never runs the arm64 one. Our workflow does | Our build |

- **Building:** `scripts/build-library.ts` makes every file on one Linux machine with Zig 0.17, 1.9 to 2.7 MB each and about 3 minutes for each library built from source. The same source and Zig give the same bytes, so `native/checksums.txt` records them and the workflow checks them (step 4).
- **Trust:** check the source's signature before building, and publish our own checksums.
- **Finding it:** a path from the caller, then the file in the package for this platform, then an error that names that package. No download at install.
- **Compiled programs:** both files are embedded without any step by the user (step 4). They must be imported by fixed paths, so each platform has a module of its own, `src/platforms/<name>.ts`, that imports its two files. The bundler drops the branches of other systems and processors. It cannot tell glibc from musl, so a Linux program carries both if both are installed. Normally only one is, and that is enough: Bun itself, inside the program, is made for one of them (step 5). `bun compile` builds only for the machine it runs on. `bun build --compile` can build for others, and then embeds the files of its target.
- **glibc or musl:** Bun's own process report names the glibc version it runs with. None means musl (step 4).
- **Types:** ship JavaScript with declarations. AOT type-checks TypeScript, and an error in our source would stop a user's build. Compiled ahead of time, the JavaScript is as fast as the source (step 5).

## 8. Tests and automation

- **Both ways:** every test under `bun test` and `bun test --aot`, plus one real compiled program per platform, because `bun test --aot` does not cover embedded files.
- **Layout:** the generated file against what the loaded library reports.
- **Same engine, other route:** the same bytes through the official WebAssembly file, for recordings of a shell, `less`, `vim`, and `tmux`, and for made-up output. A different cell is a bindings bug (step 3). Keys, mouse, paste, selections, and matches are compared in the same way (step 7). On a Mac the keys with Option or Command are left out, because the library itself differs there.
- **A real program:** one test drives `vim` through a terminal process with nothing but this package, and checks the screen after each step (step 7). Not on Windows, whose console draws the screen again in its own way.
- **Snapshots:** made by each library and loaded by the other, after every step of the recordings, with a long history, and cut off at any byte of made-up output (step 8).
- **Images:** made-up programs that send, place, move, and remove images, against the library called one value at a time. Damaged commands and PNGs, and ones that unpack to far more than they say (step 12).
- **The clipboard:** every request, allowed and refused, at once and later, against the WebAssembly file, and each kind of sequence cut in two at every byte (step 9).
- **Helpers:** what is JavaScript here against the native library for every value, and the rest against the WebAssembly file, with every SGR parameter and made-up sequences, and against what a terminal does with the same text (step 10).
- **The rest of the terminal:** what programs tell it, stops, unfinished sequences, reports, pastes, and the rows, ids, and overscan of 1,500 steps of made-up output, against the WebAssembly file (step 11).
- **Round trip:** replay `vt()` into a second terminal and compare.
- **Dropped: xterm.js (step 3).** It is another engine, so a difference would say something about Ghostty's engine, not about these bindings. The WebAssembly file finds every bindings bug it could.
- **Memory and misuse:** thousands of terminals with callbacks, closed and forgotten. Each mistake in section 5 runs in its own process and must throw, not crash.

GitHub runners cover all of it: `ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-26`, `macos-15-intel`, `windows-2025`, `windows-11-arm`, with Alpine containers for musl. These are standard runners, free for a public repository. [The workflow](../.github/workflows/test.yml) builds every file on Linux, then runs the same tests on each platform. It has read-only permissions, no secrets, and every action pinned to a commit (step 4). It also makes the packages and installs them on each platform, on Linux in a container that has nothing else and no network (step 5).

## 9. Packaging and versions

Nine packages with the same version. `bun run package` makes them, and stops if a file is missing, is not the recorded one, or does not belong (step 5).

| Package | Holds |
|---|---|
| `libghostty-vt-bun` | `dist/`. Lists the others in `optionalDependencies`, at exactly its own version |
| `libghostty-vt-bun-<platform>`, eight times | The library, the helper, their checksums, and an `index.js` that imports both. Says with `os`, `cpu`, and on Linux `libc` where it belongs |

All have the licence and `THIRD-PARTY-NOTICES.txt`.

- **The eight are published first, the main one last.** An install of the main one in between would lack its native files, with only a warning. With Bun it would stay so: the lockfile remembers that there was none (step 6).
- **A version tag uploads, the owner approves.** [A workflow](../.github/workflows/release.yml) runs the tests for the tag, uploads the very files they ran with as staged releases, and stops there. It signs in with GitHub's own short-lived proof, so there is no npm token. [Releasing](RELEASING.md) has the steps (step 6).
- **The workflow notes what it has uploaded.** It may upload but may not ask npm what is staged, so a second attempt could not tell otherwise (step 6).
- **`package.json` in the repository does not list the eight.** `bun install` would look for a version that is not published yet. The build adds them.
- **Each `require` of a platform package is inside a `try`.** Otherwise the bundler stops at those that are not installed. Ahead of time, Bun still warns about the one for the other C library on Linux, and no way around that was found.

- **One JavaScript file for each source file.** A single bundle would look for every platform's package at once.
- **Bun converts `src/` and writes the declarations,** so no other tool is needed. It converts for "node": for "bun" it turns `require` into a variable, and then `bun build --compile` leaves the native files out of the program without a word.
- **The same bytes each time,** so packages from the workflow can be compared with one made here.

Our own version numbers, from 0.1.0. A new library version is at least a minor release, and `buildInfo.versionString()` reports it. 1.0 waits for tests on every platform and one real user.

## 10. Before it can be public

**Licence:** libghostty-vt is MIT, so its notice must ship with the files. So must the notices of the five projects compiled into it (Highway, simdutf, uucode, wuffs, translate-c), all permissive. Building showed more (step 5): parts of Zig, LLVM's C++ headers, and, on Windows, mingw-w64, and inside those projects Unicode data, a UTF-8 decoder, X.Org's colour names, key tables from Chromium and foot, and a piece of PyTorch. All are permissive too, and all are in [THIRD-PARTY-NOTICES.txt](../THIRD-PARTY-NOTICES.txt). A script checks the five against the list in the library's own source. Our own code is MIT too, in [LICENSE](../LICENSE).

**Name:** the MIT licence does not cover it. The Ghostty name and marks [belong to Hack Club](https://mitchellh.com/writing/ghostty-non-profit), its non-profit home. No published rule on using the name was found. The owner decided to keep `libghostty-vt-bun`: the README says "unofficial" first, and there is no logo (step 6).

## 11. Steps

Sizes are rough lines with tests, not counting generated code.

| # | Step | Proof it is done | Size |
|---|---|---|---:|
| 1 | **Done.** Linux x64, by hand: `Terminal` and `RenderState`: create, write, read cells, bell, free | Passes with the JIT and AOT. Misuse throws. 5,000 cycles do not grow memory | 600 planned, 1,600 as built |
| 2 | **Done.** Generator replaces the hand-written tables | Step 1 still passes. 1.0.2 to 1.1.0 shows only additions | 500 planned, 800 as built |
| 3 | **Done.** Rest of the first release, with the helper | Every cell matches WebAssembly on recorded programs, and the round trip passes. Stale references throw | 1,000 planned, 2,800 as built |
| 4 | **Done.** Other platforms, Mac arm64 first | Same tests on all eight, and a compiled program runs on each | 700 planned, 500 as built |
| 5 | **Done.** Automation and packaging, nothing published | The packages install and work on a clean machine | 300 planned, 350 as built |
| 6 | **Done** once 0.1.0 is approved on npm: the release workflow, and section 10 settled | Every refusal is a test. The library's notices ship with its files, the name is settled, and the owner approves on npm | 550 as built |
| 7 | **Done, before 5 and 6.** Keys, mouse, paste, selection, search | A test drives `vim` using only this package. Every encoder matches WebAssembly. Stale selections throw | 900 planned, 3,000 as built |
| 8 | **Done.** Snapshots, notifications, and two settings: `continuationMaxBytes`, `resizePullScrollback` | Snapshots load in WebAssembly and back, with every cell the same but for the links named in section 5. Damaged ones throw | 1,100 as built |
| 9 | **Done.** The clipboard: `onClipboardWrite`, `onClipboardRead`, `clipboardWriteMaxBytes` | A person can be asked first. The answers are the same bytes as WebAssembly's. Late, second, and wrong answers do no harm | 850 as built |
| 10 | **Done.** Without a terminal: `osc`, `sgr`, `unicode`, `color`, `buildInfo` | The same answers as WebAssembly. What is JavaScript is the same as the library to the last bit | 1,150 as built |
| 11 | **Done.** The rest of the terminal: seven callbacks, `vtWriteUntil`, `continuation`, `compress`, `memoryUsage`, `report`, pastes of several kinds, `overscan`, and `row.id` | The same as WebAssembly wherever it has the call. An app can keep what it drew: after a scroll, only new lines have another array | 2,200 as built |
| 12 | **Done.** Images: `imagePlacements`, `kittyGraphics`, the PNG decoder, and the logger | Every placement, scrolled, animated, and in placeholders, is what the library says without these bindings. Hostile images neither crash nor fill the memory. A `Worker` does not hang | 1,900 as built |

Stop after step 1 if the interface feels wrong.
