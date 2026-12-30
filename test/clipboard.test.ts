import { describe, expect, test } from "bun:test";
import { GhosttyError, Mode, Terminal, type ClipboardRead, type ClipboardReadReply, type ClipboardWrite } from "../src/index.ts";
import { WasmTerminal } from "./wasm.ts";

const BEL = "\x07", ST = "\x1b\\";
const text = (data: Uint8Array): string => new TextDecoder().decode(data);
const base64 = (data: string): string => Buffer.from(data).toString("base64");
/** What the promises that are done do next. */
const settled = (): Promise<void> => Bun.sleep(0);

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof GhosttyError ? error.code : String(error);
  }
  return "no error";
}

/** A terminal, and everything it answered. */
function open(): { terminal: Terminal; answers: string[]; [Symbol.dispose](): void } {
  const terminal = new Terminal(20, 4), answers: string[] = [];
  terminal.onPtyWrite((from, data) => { expect(from).toBe(terminal); answers.push(text(data)); });
  return { terminal, answers, [Symbol.dispose]: () => terminal.close() };
}

const plain = (data: string | Uint8Array): ClipboardReadReply => ({ contents: [{ mime: "text/plain", data }] });
/** A write with the Kitty clipboard protocol, in as many parts as there are contents. */
const kittyWrite = (contents: Record<string, string>, id = "w1", end = ST): string => [
  `type=write:id=${id}`, ...Object.entries(contents).map(([mime, data]) => `type=wdata:mime=${base64(mime)};${base64(data)}`), "type=wdata",
].map((part) => `\x1b]5522;${part}${end}`).join("");
const kittyRead = (mimes: string, more = ":id=r1", end = ST): string => `\x1b]5522;type=read${more};${base64(mimes)}${end}`;

describe("a program writes to the clipboard", () => {
  test("with each of the three sequences, to each clipboard", () => {
    using opened = open();
    const { terminal, answers } = opened, writes: ClipboardWrite[] = [];
    terminal.onClipboardWrite((from, write) => { expect(from).toBe(terminal); writes.push(write); return true; });
    for (const which of ["c", "p", "s", "", "7"]) terminal.vtWrite(`\x1b]52;${which};${base64("caf\u00e9 \u4f60")}${BEL}`);
    terminal.vtWrite(`\x1b]1337;Copy=:${base64("from iTerm2")}${BEL}`);
    terminal.vtWrite(kittyWrite({ "text/plain": "plain", "text/html": "<b>rich</b>" }));
    Bun.gc(true);
    expect(writes.map(({ location, contents }) => [location, ...contents.map(({ mime, data }) => `${mime}: ${text(data)}`)])).toEqual([
      ["standard", "text/plain: caf\u00e9 \u4f60"], ["primary", "text/plain: caf\u00e9 \u4f60"], ["selection", "text/plain: caf\u00e9 \u4f60"],
      ["standard", "text/plain: caf\u00e9 \u4f60"], ["standard", "text/plain: caf\u00e9 \u4f60"], ["standard", "text/plain: from iTerm2"],
      ["standard", "text/plain: plain", "text/html: <b>rich</b>"],
    ]);
    expect(writes[0]).toMatchObject({ name: "" });
    expect(answers).toEqual([`\x1b]5522;type=write:status=DONE:id=w1${ST}`]); // The older two have no answer.
    expect(terminal.text()).toBe("");
  });

  test("the contents are copies, in memory of their own", () => {
    using opened = open();
    const kept: Uint8Array[] = [];
    opened.terminal.onClipboardWrite((_, { contents }) => { kept.push(contents[0]!.data); return true; });
    for (let i = 0; i < 50; i++) opened.terminal.vtWrite(`\x1b]52;c;${base64(`number ${i} `.repeat(500))}${BEL}`);
    expect(kept.map(text)).toEqual(Array.from({ length: 50 }, (_, i) => `number ${i} `.repeat(500)));
    expect(new Set(kept.map(({ buffer }) => buffer)).size).toBe(50);
    expect(kept.every(({ buffer, byteLength }) => buffer.byteLength === byteLength)).toBe(true);
  });

  test("nothing in it clears the clipboard, and bytes need not be text", () => {
    using opened = open();
    const writes: ClipboardWrite[] = [];
    opened.terminal.onClipboardWrite((_, write) => { writes.push(write); return true; });
    opened.terminal.vtWrite(`\x1b]52;p;${BEL}${kittyWrite({})}\x1b]52;c;/wCAAA==${BEL}`);
    expect(writes.map(({ location, contents }) => [location, contents.map(({ data }) => [...data])])).toEqual([["primary", []], ["standard", []], ["standard", [[255, 0, 128, 0]]]]);
  });

  test("the program gives its name, and hears what became of it", () => {
    using opened = open();
    const { terminal, answers } = opened, names: string[] = [];
    const write = `\x1b]5522;type=write:id=n:name=${base64("caf\u00e9")}:pw=${base64("secret")}${BEL}\x1b]5522;type=wdata${BEL}`;
    for (const answer of [true, false, null, undefined, "yes"]) {
      terminal.onClipboardWrite((_, { name }) => { names.push(name); return answer as boolean; });
      terminal.vtWrite(write);
    }
    expect(names).toEqual(Array(5).fill("caf\u00e9"));
    expect(answers).toEqual(["DONE", ...Array(4).fill("EPERM")].map((status) => `\x1b]5522;type=write:status=${status}:id=n${BEL}`));
  });

  test("not if the base64 is broken", () => {
    using opened = open();
    const { terminal, answers } = opened, writes: string[] = [];
    terminal.onClipboardWrite((_, { contents }) => { writes.push(text(contents[0]!.data)); return true; });
    terminal.vtWrite(`\x1b]52;c;aGVs*G8=${BEL}\x1b]52;c;aGVsb${BEL}\x1b]5522;type=write${ST}\x1b]5522;type=wdata:mime=${base64("text/plain")};a*b=${ST}\x1b]5522;type=wdata${ST}`);
    expect([writes, answers]).toEqual([[], [`\x1b]5522;type=write:status=EINVAL${ST}`]]);
    terminal.vtWrite(`\x1b]52;c;aGVsbG8${BEL}after`); // Only the padding is missing, which the library lets pass.
    expect([writes, terminal.text()]).toEqual([["hello"], "after"]);
  });

  test("not if it is over the limit, which is for the Kitty protocol", () => {
    using opened = open();
    const { terminal, answers } = opened, lengths: number[] = [];
    terminal.onClipboardWrite((_, { contents }) => { lengths.push(contents[0]!.data.length); return true; });
    expect(terminal.clipboardWriteMaxBytes).toBe(64 * 1024 * 1024);
    terminal.clipboardWriteMaxBytes = 100;
    expect(terminal.clipboardWriteMaxBytes).toBe(100);
    terminal.vtWrite(kittyWrite({ "text/plain": "x".repeat(100) }, "a"));
    terminal.vtWrite(kittyWrite({ "text/plain": "x".repeat(101) }, "b"));
    terminal.vtWrite(kittyWrite({ "text/plain": "x".repeat(60), "text/html": "x".repeat(60) }, "c"));
    terminal.vtWrite(`\x1b]52;c;${base64("x".repeat(200))}${BEL}`);
    expect(lengths).toEqual([100, 200]);
    expect(answers).toEqual([["DONE", "a"], ["EFBIG", "b"], ["EFBIG", "c"]].map(([status, id]) => `\x1b]5522;type=write:status=${status}:id=${id}${ST}`));
    terminal.clipboardWriteMaxBytes = null;
    expect(terminal.clipboardWriteMaxBytes).toBeNull();
    for (const bad of [-1, 0.5, "1", undefined]) expect(codeOf(() => { terminal.clipboardWriteMaxBytes = bad as number; })).toBe("InvalidValue");
    // The library reads no more than 8 MiB of one sequence.
    for (const size of [6_000_000, 7_000_000]) terminal.vtWrite(`\x1b]52;c;${base64("x".repeat(size))}${BEL}`);
    expect(lengths).toEqual([100, 200, 6_000_000]);
  });

  test("and the answer can wait for a person", async () => {
    using opened = open();
    const { terminal, answers } = opened, decide: ((yes: boolean) => void)[] = [];
    terminal.onClipboardWrite(() => new Promise((resolve) => decide.push(resolve)));
    terminal.vtWrite(kittyWrite({ "text/plain": "one" }, "1") + kittyWrite({ "text/plain": "two" }, "2", BEL) + kittyWrite({}, "3"));
    await settled();
    expect(answers).toEqual([]);
    decide[1]!(true);
    await settled();
    decide[0]!(false);
    decide[2]!("yes" as unknown as boolean);
    await settled();
    expect(answers).toEqual([`\x1b]5522;type=write:status=DONE:id=2${BEL}`, `\x1b]5522;type=write:status=EPERM:id=1${ST}`, `\x1b]5522;type=write:status=EPERM:id=3${ST}`]);
  });
});

describe("a program asks to read the clipboard", () => {
  test("what it asks for", () => {
    using opened = open();
    const reads: ClipboardRead[] = [];
    opened.terminal.onClipboardRead((from, read) => { expect(from).toBe(opened.terminal); reads.push(read); return null; });
    opened.terminal.vtWrite(`\x1b]52;c;?${BEL}\x1b]52;p;?${BEL}\x1b]52;s;?${BEL}`);
    opened.terminal.vtWrite(kittyRead("text/html image/png", `:loc=primary:name=${base64("vim")}`) + kittyRead(".") + kittyRead(". text/plain"));
    Bun.gc(true);
    const text = { mimes: ["text/plain"], list: false, name: "", granted: false };
    expect(reads).toEqual([
      { ...text, location: "standard" }, { ...text, location: "primary" }, { ...text, location: "selection" },
      { location: "primary", mimes: ["text/html", "image/png"], list: false, name: "vim", granted: false },
      { ...text, location: "standard", mimes: [], list: true }, { ...text, location: "standard", list: true },
    ]);
  });

  test("allowed, refused, and refused by saying nothing", () => {
    using opened = open();
    const { terminal, answers } = opened;
    for (const answer of [plain("hello"), plain(new Uint8Array([255, 0])), plain(""), { contents: [] }, null, undefined]) {
      terminal.onClipboardRead(() => answer as ClipboardReadReply | null);
      terminal.vtWrite(`\x1b]52;p;?${BEL}`);
    }
    expect(answers).toEqual(["aGVsbG8=", "/wA=", "", "", "", ""].map((data) => `\x1b]52;p;${data}${BEL}`));
    answers.length = 0;
    for (const answer of [{ contents: [{ mime: "text/html", data: "<b>" }, { mime: "text/plain", data: "b" }, { mime: "image/png", data: "not asked for" }], available: ["text/plain", "text/html"] }, null]) {
      terminal.onClipboardRead(() => answer);
      terminal.vtWrite(kittyRead(". text/plain text/html"));
    }
    const part = (status: string, more = ""): string => `\x1b]5522;type=read:status=${status}:id=r1${more}${ST}`;
    const data = (mime: string, content: string): string => part("DATA", `:mime=${base64(mime)};${base64(content)}`);
    expect(answers).toEqual([part("OK") + data(".", "text/plain text/html\n") + data("text/plain", "b") + data("text/html", "<b>") + part("DONE"), part("EPERM")]);
  });

  test("the answer can wait for a person, and nothing goes out before", async () => {
    using opened = open();
    const { terminal, answers } = opened, decide: ((reply: ClipboardReadReply | null) => void)[] = [];
    terminal.onClipboardRead(() => new Promise((resolve) => decide.push(resolve)));
    terminal.vtWrite(`\x1b]52;c;?${BEL}\x1b[5n\x1b]52;p;?${ST}${kittyRead("text/plain")}\x1b[5n`);
    terminal.vtWrite("more output\x1b[5n\x1b[3");
    await settled();
    expect(answers).toEqual(Array(3).fill("\x1b[0n")); // Only the answers to something else.
    answers.length = 0;
    decide[1]!(plain("second"));
    decide[1]!(plain("again")); // A second answer.
    await settled();
    decide[0]!(plain("first"));
    decide[2]!(null);
    await settled();
    decide[0]!(null);
    await settled();
    expect(answers).toEqual([`\x1b]52;p;${base64("second")}${ST}`, `\x1b]52;c;${base64("first")}${BEL}`, `\x1b]5522;type=read:status=EPERM:id=r1${ST}`]);
    terminal.vtWrite("1mbold"); // The sequence that was cut off goes on.
    expect(terminal.text()).toBe("more outputbold");
  });

  test("only the refusal of the request itself is held back", async () => {
    using opened = open();
    const { terminal, answers } = opened;
    let now = false;
    terminal.onClipboardWrite(() => (now ? false : new Promise(() => {})));
    terminal.vtWrite(`\x1b]52;c;${base64("x")}${BEL}${kittyRead("text/plain")}`); // This one has no answer to hold back, and the next has no callback.
    expect(answers.splice(0)).toEqual([`\x1b]5522;type=read:status=EPERM:id=r1${ST}`]);
    terminal.onClipboardWrite(() => {
      now = !now;
      return now ? new Promise(() => {}) : false;
    });
    terminal.vtWrite(`\x1b]52;c;${base64("x")}${BEL}${kittyWrite({})}`);
    expect(answers.splice(0)).toEqual([`\x1b]5522;type=write:status=EPERM:id=w1${ST}`]);
    terminal.vtWrite(`\x1b]52;c;${base64("x")}${BEL}\x1b[5n`);
    expect(answers.splice(0)).toEqual(["\x1b[0n"]);
  });

  test("a paste is typed as before, also for a program that wants to hear of it as an event", () => {
    using opened = open();
    opened.terminal.onClipboardRead(() => plain("clipboard"));
    opened.terminal.vtWrite(`\x1b[?${Mode.PASTE_EVENTS}h\x1b[?${Mode.BRACKETED_PASTE}h`);
    expect(opened.terminal.paste("typed")).toBe(true);
    expect(opened.answers.join("")).toBe("\x1b[200~typed\x1b[201~");
  });
});

describe("either", () => {
  test("without a callback nothing changes", () => {
    using opened = open();
    const { terminal, answers } = opened, all = `\x1b]52;c;?${BEL}\x1b]52;c;${base64("x")}${BEL}${kittyRead("text/plain")}${kittyWrite({})}`;
    const expected = [`\x1b]5522;type=read:status=EPERM:id=r1${ST}`, `\x1b]5522;type=write:status=ENOSYS:id=w1${ST}`];
    terminal.vtWrite(all);
    expect(answers.splice(0)).toEqual(expected);
    terminal.onClipboardRead(() => plain("x"));
    terminal.onClipboardWrite(() => true);
    terminal.onClipboardRead(null);
    terminal.onClipboardWrite(null);
    terminal.vtWrite(all);
    expect(answers).toEqual(expected);
  });

  test("a sequence can be cut in two anywhere", async () => {
    for (const later of [false, true]) {
      for (const sequence of [`\x1b]52;c;?${ST}`, `\x1b]52;p;${base64("hello")}${ST}`, kittyRead("text/plain"), kittyWrite({ "text/plain": "hello" })]) {
        let expected: unknown;
        for (let cut = 0; cut <= sequence.length; cut++) {
          using opened = open();
          const seen: string[] = [];
          opened.terminal.onClipboardWrite((_, { contents }) => { seen.push(text(contents[0]!.data)); return later ? Promise.resolve(true) : true; });
          opened.terminal.onClipboardRead(() => { seen.push("read"); return later ? Promise.resolve(plain("hello")) : plain("hello"); });
          opened.terminal.vtWrite(sequence.slice(0, cut));
          opened.terminal.vtWrite(sequence.slice(cut));
          if (later) await settled();
          expected ??= [seen, opened.answers];
          expect([seen, opened.answers]).toEqual(expected as [string[], string[]]);
          expect(seen.length).toBe(1);
        }
      }
    }
  });

  test("a callback that throws refuses, and vtWrite throws its error once the rest is done", () => {
    using opened = open();
    const { terminal, answers } = opened, error = new Error("mine");
    terminal.onClipboardRead(() => { throw error; });
    terminal.onClipboardWrite(() => { throw error; });
    for (const [sequence, answer] of [
      [`\x1b]52;c;?${BEL}`, `\x1b]52;c;${BEL}`], [kittyRead("text/plain"), `\x1b]5522;type=read:status=EPERM:id=r1${ST}`], [kittyWrite({}), `\x1b]5522;type=write:status=EPERM:id=w1${ST}`],
    ] as const) {
      terminal.vtWrite("\x1bc");
      expect(codeOf(() => terminal.vtWrite(`${sequence}rest`))).toBe("Error: mine");
      expect([answers.splice(0), terminal.text()]).toEqual([[answer], "rest"]);
    }
  });

  test("a promise that is rejected refuses", async () => {
    using opened = open();
    opened.terminal.onClipboardRead(async () => { throw new Error("mine"); });
    opened.terminal.onClipboardWrite(() => Promise.reject(new Error("mine")));
    opened.terminal.vtWrite(`\x1b]52;c;?${BEL}${kittyWrite({})}`);
    await settled(); // An error that nobody handles would fail this test.
    expect(opened.answers).toEqual([`\x1b]52;c;${BEL}`, `\x1b]5522;type=write:status=EPERM:id=w1${ST}`]);
  });

  test("a wrong answer refuses, and what was in it is in no error", async () => {
    const wrong = [
      "secret", 5, true, {}, { contents: "secret" }, { contents: { secret: 1 } }, { contents: ["secret"] }, { contents: [null] }, { contents: [{ mime: "text/plain" }] }, { contents: [{ data: "secret" }] },
      { contents: [{ mime: "text/plain", data: ["secret"] }] }, { contents: [{ mime: 5, data: "secret" }] }, { contents: [], available: "secret" }, { contents: [], available: [5] },
      { contents: Object.assign(new Array(2), { 0: { mime: "text/plain", data: "secret" } }) }, { contents: [], available: new Array(2) },
      { contents: new Array(2 ** 32 - 1) }, { contents: [], available: new Array(2 ** 32 - 1) },
      { get contents() { throw new GhosttyError("InvalidValue", "from a getter"); } },
    ];
    for (const answer of wrong) {
      using opened = open();
      const { terminal, answers } = opened;
      terminal.onClipboardRead(() => answer as ClipboardReadReply);
      let error: unknown;
      try { terminal.vtWrite(`\x1b]52;c;?${BEL}`); } catch (caught) { error = caught; }
      expect((error as GhosttyError).code).toBe("InvalidValue");
      expect(Bun.inspect(error).split("\n").find((line) => line.includes("GhosttyError"))).not.toContain("secret");
      terminal.onClipboardRead(async () => answer as ClipboardReadReply);
      terminal.vtWrite(`\x1b]52;c;?${BEL}`);
      await settled();
      expect(answers).toEqual([`\x1b]52;c;${BEL}`, `\x1b]52;c;${BEL}`]);
    }
  });

  test("an answer that changes while it is read is taken as it was", () => {
    using opened = open();
    const contents: ClipboardReadReply["contents"][number][] = [];
    contents.push({ get mime() { contents.push(...plain("more").contents); return "text/plain"; }, data: "first".repeat(100) });
    opened.terminal.onClipboardRead(() => ({ contents, available: ["text/plain"] }));
    opened.terminal.vtWrite(kittyRead(". text/plain"));
    const part = (status: string, more = ""): string => `\x1b]5522;type=read:status=${status}:id=r1${more}${ST}`;
    expect(opened.answers).toEqual([part("OK") + part("DATA", `:mime=${base64(".")};${base64("text/plain\n")}`) + part("DATA", `:mime=${base64("text/plain")};${base64("first".repeat(100))}`) + part("DONE")]);
  });

  test("an answer after close, after reset, or with nowhere to go is dropped", async () => {
    for (const end of [
      (terminal: Terminal) => terminal.close(), (terminal: Terminal) => terminal.reset(), (terminal: Terminal) => terminal.onPtyWrite(null),
      (terminal: Terminal) => terminal.onPtyWrite(() => { throw new Error("the program is gone"); }),
    ]) for (const reply of [plain("late"), null]) {
      using opened = open();
      let decide!: (reply: ClipboardReadReply | null) => void, confirm!: (yes: boolean) => void;
      opened.terminal.onClipboardRead(() => new Promise((resolve) => { decide = resolve; }));
      opened.terminal.onClipboardWrite(() => new Promise((resolve) => { confirm = resolve; }));
      opened.terminal.vtWrite(`\x1b]52;c;?${BEL}${kittyWrite({})}`);
      end(opened.terminal);
      decide(reply);
      confirm(reply !== null);
      await settled();
      expect(opened.answers).toEqual([]);
    }
  });

  test("a terminal cannot be closed inside, but the answer that comes later may close it", async () => {
    using opened = open();
    const { terminal, answers } = opened, codes: string[] = [];
    terminal.onClipboardRead(async (from) => {
      codes.push(codeOf(() => from.close()));
      await settled();
      codes.push(codeOf(() => from.vtWrite("fine")));
      return plain("x");
    });
    terminal.onPtyWrite((from, data) => { answers.push(text(data)); from.close(); });
    terminal.vtWrite(`\x1b]52;c;?${BEL}`);
    for (let i = 0; i < 5; i++) await settled();
    expect([codes, answers]).toEqual([["InCallback", "no error"], [`\x1b]52;c;eA==${BEL}`]]);
    expect(codeOf(() => terminal.text())).toBe("Closed");
  });

  test("the same as in WebAssembly, and the same late as at once", async () => {
    const contents = [{ mime: "text/plain", data: `caf\u00e9 \u4f60 ${"long ".repeat(3000)}` }, { mime: "image/png", data: new Uint8Array(5000).map((_, i) => i) }, { mime: "text/html", data: "" }];
    const reply = { contents, available: ["text/plain", "image/png", "text/html"] };
    const requests = ["c", "p", "s", "", "q"].flatMap((which) => [BEL, ST].map((end) => `\x1b]52;${which};?${end}`));
    for (const end of [BEL, ST]) for (const more of ["", ":id=a-b_c+1.2", ":loc=primary", ":id=x!y:loc=primary", `:id=${"9".repeat(600)}`]) {
      for (const mimes of ["text/plain", ".", "image/png .", "text/html  text/plain\nimage/png", "", "a b c d text/plain", "none/such"]) requests.push(kittyRead(mimes, more, end));
      requests.push(kittyWrite({ "text/plain": "hello", "x/y": "z" }, "w!1", end));
    }
    let compared = 0;
    for (const allowed of [true, false]) {
      const theirs = new WasmTerminal(20, 4), seen = theirs.withClipboard(allowed ? reply : null);
      using now = open();
      using later = open();
      const ours: unknown[] = [];
      now.terminal.onClipboardRead((_, read) => { ours.push(read); return allowed ? reply : null; });
      now.terminal.onClipboardWrite((_, write) => { ours.push(write); return allowed; });
      later.terminal.onClipboardRead(async () => (allowed ? reply : null));
      later.terminal.onClipboardWrite(async () => allowed);
      for (const request of requests) {
        for (const list of [now.answers, later.answers, ours, seen.answers, seen.requests]) list.length = 0;
        now.terminal.vtWrite(request);
        later.terminal.vtWrite(request);
        theirs.vtWrite(request);
        await settled();
        expect(seen.answers.length).toBe(1);
        expect(now.answers).toEqual(seen.answers);
        expect(later.answers).toEqual(seen.answers);
        expect(ours).toEqual(seen.requests);
        compared++;
      }
      theirs.close();
    }
    expect(compared).toBe(2 * (10 + 2 * 5 * 8));
  });
});
