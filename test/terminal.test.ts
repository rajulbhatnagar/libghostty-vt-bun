import { expect, test } from "bun:test";
import { GhosttyError, RenderState, Terminal } from "../src/index.ts";

function screen(terminal: Terminal): string[] {
  using state = new RenderState();
  return state.update(terminal).rows.map((row) => row.cells().map((cell) => cell.text || " ").join("").trimEnd());
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof GhosttyError ? error.code : String(error);
  }
  return "no error";
}

test("takes strings and bytes, and a sequence split between writes", () => {
  using terminal = new Terminal(20, 3);
  terminal.vtWrite("caf\u00e9 \u{1F600}\r\n");
  terminal.vtWrite(new TextEncoder().encode("bytes \x1b["));
  terminal.vtWrite(Buffer.from("1mbold"));
  terminal.vtWrite("");
  terminal.vtWrite(new Uint8Array(0));
  expect(screen(terminal)).toEqual(["caf\u00e9 \u{1F600}", "bytes bold", ""]);
});

test("takes input larger than the shared buffer", () => {
  using terminal = new Terminal(10, 2);
  terminal.vtWrite("x".repeat(100_000) + "\r\nend");
  expect(screen(terminal)).toEqual(["xxxxxxxxxx", "end"]);
});

test("resize wraps text again", () => {
  using terminal = new Terminal(10, 3);
  terminal.vtWrite("abcdefgh");
  terminal.resize(4, 3);
  expect(screen(terminal)).toEqual(["abcd", "efgh", ""]);
  terminal.resize(10, 2, 8, 16);
  expect(screen(terminal)).toEqual(["abcdefgh", ""]);
});

test("the bell passes its terminal, can be replaced, and can be removed", () => {
  using terminal = new Terminal(10, 2);
  const rung: string[] = [];
  terminal.vtWrite("\x07");
  terminal.onBell((from) => rung.push(from === terminal ? "first" : "wrong terminal"));
  terminal.vtWrite("a\x07b\x07");
  terminal.onBell(() => rung.push("second"));
  terminal.vtWrite("\x07\x1b]0;a bell that ends a title\x07");
  terminal.onBell(null);
  terminal.vtWrite("\x07");
  expect(rung).toEqual(["first", "first", "second"]);
});

test("a callback may read its own terminal and feed another", () => {
  using outer = new Terminal(10, 1);
  using inner = new Terminal(10, 1);
  const seen: string[] = [];
  inner.onBell((terminal) => seen.push(`inner ${screen(terminal)[0]}`));
  outer.onBell((terminal) => {
    seen.push(`outer ${screen(terminal)[0]}`);
    inner.vtWrite("in\x07");
  });
  outer.vtWrite("ab\x07cd");
  expect(seen).toEqual(["outer ab", "inner in"]);
  expect(screen(outer)).toEqual(["abcd"]);
});

test("an error in a callback comes out of vtWrite after all input is used", () => {
  using terminal = new Terminal(10, 1);
  const error = new Error("from the callback");
  terminal.onBell(() => { throw error; });
  expect(() => terminal.vtWrite("a\x07b")).toThrow(error);
  expect(() => terminal.vtWrite("\x07c\x07")).toThrow(AggregateError);
  terminal.onBell(null);
  terminal.vtWrite("d");
  expect(screen(terminal)).toEqual(["abcd"]);
});

test("bad sizes and input are refused", () => {
  for (const size of [0, -1, 1.5, NaN, Infinity, 65536, "80" as unknown as number, 80n as unknown as number]) {
    expect(codeOf(() => new Terminal(size, 24))).toBe("InvalidValue");
    expect(codeOf(() => new Terminal(80, size))).toBe("InvalidValue");
  }
  using terminal = new Terminal(10, 1);
  expect(codeOf(() => terminal.resize(0, 1))).toBe("InvalidValue");
  expect(codeOf(() => terminal.resize(10, 1, -1, 0))).toBe("InvalidValue");
  expect(codeOf(() => terminal.resize(10, 1, 0, 2 ** 32))).toBe("InvalidValue");
  for (const input of [5, null, undefined, [65], new ArrayBuffer(3), new Uint16Array(3)]) {
    expect(codeOf(() => terminal.vtWrite(input as unknown as string))).toBe("InvalidValue");
  }
  expect(codeOf(() => terminal.onBell({} as unknown as () => void))).toBe("InvalidValue");
});
