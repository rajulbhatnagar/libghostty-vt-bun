// Every mistake runs in a process of its own, because the failure to look for is the process ending.
// Usage: misuse.ts <library> <case>. Prints what the case came to.
import { dlopen, ptr, type Pointer } from "bun:ffi";
import { GhosttyError, loadLibrary, RenderState, Terminal } from "../src/index.ts";
import { native, type Library } from "../src/library.ts";

const [library, name] = process.argv.slice(-2) as [string, string];

function attempt(run: () => unknown): string {
  try {
    run();
    return "no error";
  } catch (error) {
    return error instanceof GhosttyError ? error.code : `unexpected ${String(error)}`;
  }
}

function open(output = ""): Terminal {
  const terminal = new Terminal(20, 2);
  terminal.vtWrite(output);
  return terminal;
}

function firstLine(terminal: Terminal): string {
  using state = new RenderState();
  return state.update(terminal).rows[0]!.cells().map((cell) => cell.text).join("");
}

function inBell(action: (terminal: Terminal) => unknown): string {
  const terminal = open();
  let result = "the bell did not ring";
  terminal.onBell((from) => { result = attempt(() => action(from)); });
  terminal.vtWrite("ab\x07cd");
  return `${result}, then ${firstLine(terminal)}`;
}

function shrinkDuringWrite(size: number, shrink: (buffer: ArrayBuffer) => unknown): string {
  const terminal = open();
  const buffer = new ArrayBuffer(size, { maxByteLength: size });
  const bytes = new Uint8Array(buffer).fill(0);
  bytes.set(new TextEncoder().encode("ab\x07"));
  bytes.set(new TextEncoder().encode("tail"), size - 4);
  terminal.onBell(() => { shrink(buffer); Bun.gc(true); });
  terminal.vtWrite(bytes);
  return `${bytes.length} left, screen ${firstLine(terminal)}`;
}

const cases: Record<string, () => string> = {
  "use after close": () => {
    const terminal = open();
    terminal.close();
    const state = new RenderState();
    return [() => terminal.vtWrite("x"), () => terminal.resize(5, 5), () => terminal.onBell(null), () => state.update(terminal)].map(attempt).join();
  },
  "double close": () => {
    const terminal = open(), state = new RenderState();
    return [terminal, terminal, state, state].map((object) => attempt(() => object.close())).join();
  },
  "render state after close": () => {
    const terminal = open("kept"), state = new RenderState();
    const snapshot = state.update(terminal);
    state.close();
    terminal.close();
    Bun.gc(true);
    return [attempt(() => state.update(terminal)), attempt(() => snapshot.clean()), snapshot.rows[0]!.cell(3).text].join();
  },
  "bad sizes": () =>
    [[0, 1], [1, 0], [-1, 1], [65536, 1], [1.5, 1], [NaN, 1]].map(([c, r]) => attempt(() => new Terminal(c!, r!))).join(),
  "wrong object": () => {
    const state = new RenderState();
    const wrong = [state, {}, null, undefined, 1234, Object.create(Terminal.prototype), new Proxy(open(), {})];
    return wrong.map((object) => attempt(() => state.update(object as Terminal))).join();
  },
  "lying array": () => {
    const bytes = new Uint8Array(4);
    Object.defineProperty(bytes, "length", { value: -1 });
    return attempt(() => open().vtWrite(bytes));
  },
  "array that closes its terminal": () => {
    const terminal = open(), bytes = new Uint8Array(4);
    Object.defineProperty(bytes, "length", { get: () => { terminal.close(); return 4; } });
    return attempt(() => terminal.vtWrite(bytes));
  },
  "close in bell": () => inBell((terminal) => terminal.close()),
  "write in bell": () => inBell((terminal) => terminal.vtWrite("x")),
  "resize in bell": () => inBell((terminal) => terminal.resize(5, 5)),
  "onBell in bell": () => inBell((terminal) => terminal.onBell(null)),
  "small array shrunk in bell": () => shrinkDuringWrite(1000, (buffer) => buffer.resize(0)),
  "large array shrunk in bell": () => shrinkDuringWrite(1_000_000, (buffer) => buffer.resize(0)),
  "large array given away in bell": () => shrinkDuringWrite(1_000_000, (buffer) => structuredClone(buffer, { transfer: [buffer] })),
  // Shows that these checks would notice a crash: the library itself, freed twice with nothing in between.
  "control: a real crash": () => {
    const raw = dlopen(library, {
      ghostty_terminal_new: { args: ["ptr", "ptr", "u16", "u16"], returns: "i32" },
      ghostty_terminal_free: { args: ["ptr"], returns: "void" },
    }).symbols;
    const slot = new BigUint64Array(new ArrayBuffer(8));
    raw.ghostty_terminal_new(null, ptr(slot), 80, 24);
    raw.ghostty_terminal_free(Number(slot[0]) as Pointer);
    raw.ghostty_terminal_free(Number(slot[0]) as Pointer);
    return "survived";
  },
};

const megabytes = () => Math.round(process.memoryUsage.rss() / 1024 / 1024);

const settle = async () => { for (let i = 0; i < 5; i++) { Bun.gc(true); await Bun.sleep(5); } };

/** Counts the calls to one of the library's free functions from here on. */
function countCalls(name: "ghostty_terminal_free" | "ghostty_render_state_free"): () => number {
  const library = native() as { symbols: Library["symbols"] };
  const { symbols } = library;
  let calls = 0;
  library.symbols = { ...symbols, [name]: (handle: Pointer) => { calls++; symbols[name](handle); } };
  return () => calls;
}

/** Resident memory after a warm-up, and after `count` more. */
async function memory(count: number, step: (i: number) => void): Promise<string> {
  for (let i = 0; i < 500; i++) step(i);
  await settle();
  const before = megabytes();
  for (let i = 0; i < count; i++) {
    step(i);
    if (i % 100 === 99) await Bun.sleep(0); // Finalizers need the event loop.
  }
  await settle();
  return JSON.stringify({ before, after: megabytes() });
}

const longCases: Record<string, () => Promise<string>> = {
  "5000 cycles": () => memory(5000, (i) => {
    using terminal = new Terminal(80, 24);
    using state = new RenderState();
    let rung = 0;
    terminal.onBell(() => rung++);
    terminal.vtWrite(`\x1b[31mline ${i}\x07\r\n`.repeat(30));
    const snapshot = state.update(terminal);
    if (rung !== 30 || snapshot.rows[0]!.cell(0).text !== "l") throw new Error("wrong result");
    snapshot.clean();
  }),
  "5000 forgotten": async () => {
    const freed = countCalls("ghostty_terminal_free");
    const result = await memory(5000, () => {
      const terminal = new Terminal(80, 24), state = new RenderState();
      terminal.onBell(() => terminal.resize(1, 1)); // Refers to its own terminal.
      terminal.vtWrite("some text\r\n".repeat(30));
      state.update(terminal);
    });
    return JSON.stringify({ ...JSON.parse(result), freed: freed() });
  },
  "forgotten readers of open terminals": async () => {
    const terminals = Array.from({ length: 300 }, () => open("text"));
    const kept = new RenderState();
    kept.update(terminals[0]!);
    const freed = countCalls("ghostty_render_state_free");
    terminals.slice(1).forEach((terminal) => new RenderState().update(terminal));
    const replaced = freed(); // Each update by a new reader replaces the native state it started with.
    await settle();
    return `${freed() - replaced} freed, ${kept.update(terminals[0]!).rows.length} rows in the one kept, ${terminals.map(firstLine).filter((line) => line === "text").length} terminals still fine`;
  },
};

loadLibrary(library);
console.log(await (cases[name] ?? longCases[name])!());
