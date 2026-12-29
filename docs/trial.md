# Trial: what was measured

2026-12-29, one shared Linux x64 machine (64 cores, glibc 2.26), Bun 1.5.0, libghostty-vt 1.1.0 built from the release tarball with Zig 0.17.0. The trial code is thrown away. It is not a start on the bindings.

**Not run:** Mac, Windows, ARM or musl. Libraries for them were built here, but never loaded.

## Downloads

- The library's `SHA256SUMS` passed its minisign signature against the published key, and every file matched it.
- Zig matched the sha256 on ziglang.org. npm packages, Bun included, matched the registry's sha512.

## Did it work?

| Step | Result |
|---|---|
| Load the library, read its version | Yes, 1.1.0 |
| Create a terminal, feed bytes, read cells, free it | Yes |
| Bell callback, and the reply to a cursor query | Yes, about 76 ns per callback |
| Create, write and free 5,000 terminals | Memory 34 to 37 MB, 37 us each |
| Forget 300 terminals without freeing them | The finalizer freed all 300 |
| The same, each with a callback that refers to its terminal | 0 of 300 freed. With a weak reference, all 300 |
| Text of the screen only, without history | Yes, by giving the export a selection made from two grid references |
| Copy the input to our own 64 KB buffer before each write | No measurable cost: 182 to 185 MB/s against 183 to 185 |
| Load from a `bun build --compile` program | Yes, if the file is imported by a fixed path. A path worked out at run time was not embedded |

## Reading the screen

Four numbers per cell: character, text colour, background, flags. All methods returned identical data. Each ran in its own process. "First" is the first read, before Bun has optimised the code.

| Method | 120x40 first | 120x40 warm | 300x80 first | 300x80 warm |
|---|---:|---:|---:|---:|
| Cell by cell, two calls a cell | 1.5 ms | 46 us | 2.9 ms | 235 us |
| Cell by cell, `get_multi` | 1.5 ms | 76 us | 2.9 ms | 369 us |
| **Row by row, the library's bulk view** | 1.2 ms | 29 us | 2.8 ms | 133 us |
| One call a frame, in our own C | 0.15 ms | 59 us | 0.46 ms | 298 us |

With a new colour in every cell, the worst case, warm times at 120x40 were 48, 76, 54 and 80 us. So row by row is fastest on ordinary screens, not always. A second run of the worst case gave 70 us by row and 50 us by cell.

- A 60 Hz frame is 16,700 us, so every method fits many times over.
- When one line changes, writing it, updating and reading only the changed rows takes about 1 us.
- Plain text of a full 120x40 terminal (5,300 characters) takes 23 us.
- The row-by-row method's slowest 5% reached about 100 us at 120x40, probably garbage collection.
- The C version asks the library about each cell. One that decoded the bits itself might be faster. That was not tried, since speed is not the problem.
- Joined characters such as family emoji need two more calls each. See the next section.

## An interface shaped like the Rust bindings

A throwaway `Terminal`, `RenderState`, `Row`, `Cell` and `GridRef`, named and split as in libghostty-rs, reading from one copy per frame. Full 120x40 screen, two runs.

| | JIT | AOT |
|---|---:|---:|
| `update()`, every row changed, copy included | 34 us | 105 to 108 us |
| `update()`, every cell a family emoji (2,400 of them) | 695 to 714 us | 974 to 1,074 us |
| Every cell with `for...of`, one object reused | 31 to 49 us | 63 to 65 us |
| Every cell with `for...of`, each cell owning its values | 89 to 95 us | 70 to 77 us |
| Every cell with an index loop | 20 us | 67 to 69 us |
| Every cell as raw numbers, no text | 8 us | 10 to 11 us |
| One grid reference and its text | 0.4 us | 0.6 us |

- The emoji text came back exact, and a cell in history was read correctly.
- A grid reference used after a write threw our error. The library cannot detect this itself: its header says a stale one may read freed memory.

## Ahead of time (AOT) against the JIT

The same TypeScript file, built with `bun compile` (machine code, no JIT when it runs) and run with `bun run`. A separate check confirmed the first is a real AOT program: its built-in objects are read-only, which only AOT does. `bun build --compile` keeps the JIT, and gave the same numbers as `bun run`. Two runs each, in alternating order, at 120x40.

| | JIT | AOT |
|---|---:|---:|
| One small call | 2.2 to 3.0 ns | 38 to 40 ns |
| Screen by row, ordinary | 22 to 24 us | 82 us |
| Screen by row, worst case | 48 us | 459 us |
| Screen by cell, ordinary | 41 to 45 us | 517 us |
| Screen by cell, worst case | 44 us | 540 us |
| Screen in one call to our own C, ordinary | 58 to 61 us | 57 us |
| Screen in one call to our own C, worst case | 77 us | 81 us |
| First read by row | 0.94 to 1.17 ms | 0.41 to 0.48 ms |
| Feeding coloured bytes | 176 to 186 MB/s | 185 MB/s |
| One-byte write | 24 to 27 ns | 57 to 62 ns |
| One callback | 68 to 71 ns | 57 ns |
| Whole program: start, load, read one screen (median of 22) | 19.3 ms | 14.2 ms |
| First line of our code to first screen read | 3.9 ms | 2.1 ms |
| Program size | 161 MB | 73.8 MB |

- **What it means:** AOT makes each small call about 15 times dearer. Work done inside the library costs the same. Start-up and the first read are faster.
- **Loading:** the library loads from disk by absolute path, and from inside the program. The library and the C helper embedded together also work. A missing file gives a clear error.
- **Tests:** a small test passed under both `bun test` and `bun test --aot`, finalizers included.
- `bun compile` cannot build for another platform, and it stops on TypeScript errors.
- **Profile-guided builds do not help calls.** `--aot-order` only rearranges the program file. With it, a small call took 39 to 40 ns against 38, and start-up 14.5 ms against 14.6.

## WebAssembly, for comparison

The official 1.1.0 file, same screen, same Bun.

| | FFI, JIT | WebAssembly, JIT | FFI, AOT | WebAssembly, AOT |
|---|---:|---:|---:|---:|
| Screen by row | 22 to 24 us | 20 us | 82 us | 48 us |
| One small call | 2.2 to 3.0 ns | 7.3 ns | 38 to 40 ns | 20 ns |
| Feeding coloured bytes | 180 MB/s | 95 MB/s | 185 MB/s | 67 MB/s |
| First read | 0.94 to 1.17 ms | 0.76 ms | 0.41 to 0.48 ms | 0.13 ms |

Loading the WebAssembly file took 10.4 ms with the JIT and 3.7 ms under AOT.

## Feeding bytes

979 MB/s plain and 175 MB/s coloured, in 64 KB pieces. A one-byte write costs about 30 ns.

## What goes wrong, and how

| Mistake | What happened |
|---|---|
| Address that is not a handle | Whole process ended. `try/catch` and `uncaughtException` saw nothing |
| Use after free | Process ended here. An earlier study on 1.0.2 saw it carry on silently. Either can happen |
| Free twice | Process ended |
| Free the terminal inside its own callback | Process ended |
| One kind of handle passed as another | Process ended |
| Callback closed while still registered | Carried on, by luck |
| Null handle, or a size of zero | Clean error code |
| Callback shrinks or gives away the array being written | The library read freed memory: wrong data, or the process ended. Copying the input first prevents it |
| Exception inside a callback | Parsing finished, then the caller of `write` got the exception |

## Surprises

1. **Calls are cheap.** About 14,000 calls take 46 us, near 3 ns each. The study's worry about per-cell calls does not hold with the JIT. Under AOT it does.
2. **Small arrays move.** `new Uint8Array(n)` up to 1,000 bytes changed address after `.buffer` was read. From 1,001 bytes it did not. An array over `new ArrayBuffer(n)` never moved, even after garbage collection.
3. **The library describes itself.** `ghostty_type_json` lists all 217 types with sizes, offsets, enum values, and the type behind every get and set key. Reading and parsing it takes 0.35 ms. It is the same on Linux x64 and Mac arm64. It does not list functions.
4. **The bit layout of a cell is not part of the stability promise.** The header says to read it from that description, not to hard-code it.
5. **17 functions pass a small struct by value**, which `bun:ffi` cannot do. A 6 KB C helper, given the function's address, worked for scrolling, grid references and key text. A register trick also worked, but only for one kind of processor.
6. **Bun leaves the embedded library in the temp folder** (2.5 MB, reused by the next run).

## Builds

All built on the one Linux machine with Zig 0.17.0, offline, one at a time, each on the first try. Every file exports all 211 functions.

| Target | Library | Time | Loaded? |
|---|---:|---:|---|
| Linux x64, glibc 2.17 | 2,491,032 bytes | 183 s | Yes. All results above |
| Linux x64, musl | 2,490,616 bytes | 182 s | No |
| Linux arm64, glibc 2.17 | 2,146,896 bytes | 180 s | No |
| Linux arm64, musl | 2,147,016 bytes | 188 s | No |
| Mac arm64, macOS 11 or later | 1,915,432 bytes | 181 s | No |
| Mac Intel, macOS 11 or later | 2,187,592 bytes | 180 s | No |
| Windows x64 | 2,519,040 bytes | 192 s | No. The official DLL is 2,655,744 bytes |
| Windows arm64 | Not built. The official DLL is 2,150,912 bytes | - | No |

The small C helper also built for all eight targets, 2 to 71 KB. Only the Linux x64 glibc one was run. The Mac arm64 library carries a code signature, which that processor requires. The Intel one does not.
