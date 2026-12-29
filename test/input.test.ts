import { describe, expect, test } from "bun:test";
import * as c from "../src/generated.ts";
import { ConformanceLevel, DeviceAttributeFeature, DeviceType, focus, GhosttyError, key, Mode, mouse, paste, RenderState, Terminal } from "../src/index.ts";
import { random } from "./replay.ts";
import { wasmFocus, WasmKeyEncoder, WasmMouseEncoder, wasmPaste, WasmTerminal } from "./wasm.ts";

const text = (data: Uint8Array): string => new TextDecoder().decode(data);
const utf8 = (data: string): Uint8Array => new TextEncoder().encode(data);
/** The library built for a Mac treats Option and Command as Mac programs do, so some keys differ there. */
const mac = process.platform === "darwin";
const camel = (name: string): string => name.toLowerCase().replace(/_(.)/g, (_, next: string) => next.toUpperCase());
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof GhosttyError ? error.code : String(error);
  }
  return "no error";
}

/** Our name for each of the library's keys, worked out here in another way than in the package. */
const KEYS = Object.entries(c.Key).map(([name, number]) => {
  const words = name.split("_").map((word) => word[0]! + word.slice(1).toLowerCase()).join("");
  return [(name.length === 1 ? `Key${name}` : words) as key.Key, number] as const;
});

describe("keys", () => {
  test("what a new encoder writes", () => {
    using encoder = new key.Encoder();
    const { CTRL, ALT, SHIFT } = key.Mods;
    const all: [key.Event, string][] = [
      [{ key: "KeyA", utf8: "a" }, "a"], [{ key: "KeyA", utf8: "A", mods: SHIFT, consumedMods: SHIFT, unshiftedCodepoint: 97 }, "A"],
      [{ key: "KeyC", utf8: "c", mods: CTRL, unshiftedCodepoint: 99 }, "\x03"], [{ key: "KeyB", utf8: "b", mods: ALT, unshiftedCodepoint: 98 }, "b"],
      [{ key: "Enter" }, "\r"], [{ key: "Tab" }, "\t"], [{ key: "Tab", mods: SHIFT }, "\x1b[Z"], [{ key: "Backspace" }, "\x7f"], [{ key: "Escape" }, "\x1b"],
      [{ key: "ArrowUp" }, "\x1b[A"], [{ key: "ArrowLeft", mods: CTRL }, "\x1b[1;5D"], [{ key: "Home" }, "\x1b[H"], [{ key: "PageDown" }, "\x1b[6~"], [{ key: "F5" }, "\x1b[15~"],
      [{ utf8: "\u4f60\u597d" }, "\u4f60\u597d"], [{ key: "KeyE", utf8: "e", composing: true }, ""], [{ key: "ShiftLeft", mods: SHIFT }, ""], [{ key: "KeyA", utf8: "a", action: "release" }, ""],
      [{ key: "KeyA", utf8: "a", action: "repeat" }, "a"], [{ key: "KeyA" }, ""], [{}, ""],
    ];
    for (const [event, expected] of all) expect([event, text(encoder.encode(event))]).toEqual([event, expected]);
    encoder.setAltEscPrefix(true); // A terminal has this on.
    const altB: key.Event = { key: "KeyB", utf8: "b", mods: ALT, unshiftedCodepoint: 98 };
    expect(text(encoder.encode(altB))).toBe(mac ? "b" : "\x1bb");
    expect(text(encoder.setMacosOptionAsAlt(true).encode(altB))).toBe("\x1bb");
    expect(text(encoder.encode({ ...altB, mods: key.Mods.SUPER }))).toBe(mac ? "" : "b");
    expect(text(encoder.encode({ utf8: "x".repeat(100_000) })).length).toBe(100_000); // Longer than any buffer to begin with.
  });

  test("follow the terminal's modes", () => {
    using terminal = new Terminal(20, 4);
    using encoder = new key.Encoder();
    const press = (event: key.Event): string => text(encoder.setOptionsFromTerminal(terminal).encode(event));
    const ctrlC: key.Event = { key: "KeyC", utf8: "c", mods: key.Mods.CTRL, unshiftedCodepoint: 99 };
    expect([press({ key: "ArrowUp" }), press(ctrlC), terminal.kittyKeyboardFlags]).toEqual(["\x1b[A", "\x03", 0]);
    terminal.vtWrite("\x1b[?1h\x1b[>1u");
    expect([press({ key: "ArrowUp" }), press(ctrlC), terminal.kittyKeyboardFlags]).toEqual(["\x1b[A", "\x1b[99;5u", key.KittyKeyFlags.DISAMBIGUATE]);
    terminal.vtWrite("\x1b[<u");
    expect([press({ key: "ArrowUp" }), press(ctrlC)]).toEqual(["\x1bOA", "\x03"]);
    terminal.setMode(Mode.DECCKM, false);
    expect(press({ key: "ArrowUp" })).toBe("\x1b[A");
  });

  test("taking over the modes keeps the two settings that are not the terminal's", () => {
    using terminal = new Terminal(20, 4);
    using encoder = new key.Encoder();
    encoder.setWin32Input(true).setMacosOptionAsAlt("left");
    const event: key.Event = { key: "KeyA", utf8: "a", unshiftedCodepoint: 97, win32: { virtualKey: 65, scanCode: 30 } };
    const before = text(encoder.encode(event));
    expect(before).toBe("\x1b[65;30;97;1;0;1_");
    expect(text(encoder.setOptionsFromTerminal(terminal).encode(event))).toBe(before);
    expect(text(encoder.setWin32Input(false).encode(event))).toBe("a");
  });

  test("have the names that browsers use", () => {
    const names = new Set<string>(KEYS.map(([name]) => name));
    expect(names.size).toBe(Object.keys(c.Key).length);
    for (const name of ["KeyA", "KeyZ", "Digit0", "Digit9", "Backquote", "BracketLeft", "IntlBackslash", "ArrowDown", "NumpadAdd", "Numpad7", "NumpadEnter", "ControlLeft", "MetaRight", "F1", "F24", "CapsLock", "ContextMenu", "PrintScreen", "Space", "Unidentified"]) {
      expect([name, names.has(name)]).toEqual([name, true]);
    }
    using encoder = new key.Encoder();
    for (const [name] of KEYS) encoder.encode({ key: name });
  });

  test("the same as the official WebAssembly file, for every key in every mode", () => {
    const next = random(7), one = <T>(choices: readonly T[]): T => choices[next(choices.length)]!;
    const theirs = new WasmKeyEncoder(), theirTerminal = new WasmTerminal(20, 4);
    using ours = new key.Encoder();
    using terminal = new Terminal(20, 4);
    const options = c.KeyEncoderOption, actions = Object.entries(c.KeyAction).map(([name, number]) => [camel(name) as key.Action, number] as const);
    const flags: [number, (value: boolean) => unknown][] = [
      [options.CURSOR_KEY_APPLICATION, (v) => ours.setCursorKeyApplication(v)], [options.KEYPAD_KEY_APPLICATION, (v) => ours.setKeypadKeyApplication(v)],
      [options.IGNORE_KEYPAD_WITH_NUMLOCK, (v) => ours.setIgnoreKeypadWithNumlock(v)], [options.ALT_ESC_PREFIX, (v) => ours.setAltEscPrefix(v)],
      [options.MODIFY_OTHER_KEYS_STATE_2, (v) => ours.setModifyOtherKeysState2(v)], [options.BACKARROW_KEY_MODE, (v) => ours.setBackarrowKeyMode(v)],
      [options.WIN32_INPUT, (v) => ours.setWin32Input(v)],
    ];
    const sent = new Set<string>();
    // The WebAssembly file is not built for a Mac, so there the keys that differ by design are left out.
    const names = mac ? KEYS.filter(([name]) => !name.startsWith("Alt")) : KEYS, everyMod = mac ? 1023 & ~(key.Mods.ALT | key.Mods.SUPER) : 1023;
    let count = 0;
    for (let round = 0; round < 120; round++) {
      if (round % 2 === 0) {
        const modes = one(["\x1b[?1h", "\x1b[?1l", "\x1b=", "\x1b>", "\x1b[?66h", "\x1b[?1035l", "\x1b[?1036l", "\x1b[?67h", "\x1b[>4;2m", "\x1b[>4m", `\x1b[=${next(32)}u`]);
        terminal.vtWrite(modes);
        theirTerminal.vtWrite(modes);
        ours.setWin32Input(false).setMacosOptionAsAlt(false).setOptionsFromTerminal(terminal);
        theirs.setFrom(theirTerminal);
      } else {
        for (const [option, set] of flags) {
          const value = next(option === options.WIN32_INPUT ? 6 : 2) === 0;
          set(value);
          theirs.set(option, Number(value));
        }
        const kitty = next(3) === 0 ? next(32) : 0;
        ours.setKittyFlags(kitty);
        theirs.set(options.KITTY_FLAGS, kitty);
        const [name, number] = one([[false, 0], [true, 1], ["left", 2], ["right", 3]] as const);
        ours.setMacosOptionAsAlt(name);
        theirs.set(options.MACOS_OPTION_AS_ALT, number);
      }
      for (const [name, number] of names) {
        const [action, actionNumber] = one(actions), typed = one(["", "", "a", "A", "\u00e9", "1", "/", "\u4f60\u597d"]);
        const event = {
          mods: next(1024) & everyMod, consumedMods: next(4) === 0 ? next(16) : 0, composing: next(20) === 0, utf8: typed, unshiftedCodepoint: one([0, 97, 49, 47, 0xe9, 0x4f60]),
          win32: { virtualKey: next(256), scanCode: next(256), extended: next(2) === 0, unicodeChar: one([undefined, 0, 97]) },
        };
        const got = ours.encode({ action, key: name, ...event, win32: event.win32 as key.Win32 });
        const want = theirs.encode({ action: actionNumber, key: number, mods: event.mods, consumed: event.consumedMods, composing: event.composing, utf8: typed, unshifted: event.unshiftedCodepoint, win32: event.win32 });
        if (!Buffer.from(got).equals(want)) expect({ round, name, action, ...event, sent: text(got) }).toEqual({ round, name, action, ...event, sent: text(want) });
        sent.add(text(got));
        count++;
      }
    }
    theirs.close();
    theirTerminal.close();
    console.log(`keys: ${count} events, ${sent.size} different answers, no difference`);
    expect(sent.size).toBeGreaterThan(3000);
  });
});

describe("the mouse", () => {
  const size: mouse.EncoderSize = { screenWidth: 210, screenHeight: 90, cellWidth: 10, cellHeight: 20, paddingLeft: 10, paddingTop: 10 };

  test("reports what the program asked for", () => {
    using terminal = new Terminal(20, 4);
    using encoder = new mouse.Encoder();
    encoder.setSize(size);
    const send = (event: mouse.Event): string => text(encoder.setOptionsFromTerminal(terminal).encode(event));
    const press: mouse.Event = { button: "left", position: { x: 35, y: 55 } }, move: mouse.Event = { action: "motion", position: { x: 5, y: 5 } };
    expect(send(press)).toBe("");
    terminal.vtWrite("\x1b[?1000h");
    expect([send(press), send(move)]).toEqual(["\x1b[M ##", ""]);
    terminal.vtWrite("\x1b[?1003h\x1b[?1006h");
    expect([send(press), send({ ...press, action: "release" }), send({ ...press, button: "four", mods: key.Mods.CTRL }), send(move)])
      .toEqual(["\x1b[<0;3;3M", "\x1b[<0;3;3m", "\x1b[<80;3;3M", "\x1b[<35;1;1M"]);
    terminal.vtWrite("\x1b[?1016h");
    expect(send(press)).toBe("\x1b[<0;25;45M");
  });

  test("a far column in the oldest format is not text, so it is bytes", () => {
    using encoder = new mouse.Encoder();
    encoder.setTrackingMode("normal").setFormat("x10").setSize({ screenWidth: 200, screenHeight: 50, cellWidth: 1, cellHeight: 1 });
    expect([...encoder.encode({ button: "left", position: { x: 180, y: 2 } })]).toEqual([0x1b, 0x5b, 0x4d, 32, 213, 35]);
  });

  test("moves within a cell can be left out, until a reset", () => {
    using encoder = new mouse.Encoder();
    encoder.setTrackingMode("any").setFormat("sgr").setSize(size).setTrackLastCell(true);
    const move = (x: number): string => text(encoder.encode({ action: "motion", position: { x, y: 15 } }));
    expect([move(31), move(38), move(41), move(42)]).toEqual(["\x1b[<35;3;1M", "", "\x1b[<35;4;1M", ""]);
    encoder.reset();
    expect(move(42)).toBe("\x1b[<35;4;1M");
  });

  test("a drag that leaves the screen counts while a button is down", () => {
    using encoder = new mouse.Encoder();
    encoder.setTrackingMode("button").setFormat("sgr").setSize(size);
    const drag: mouse.Event = { action: "motion", button: "left", position: { x: -40, y: 500 } };
    expect(text(encoder.encode(drag))).toBe("");
    expect(text(encoder.setAnyButtonPressed(true).encode(drag))).toBe("\x1b[<32;1;4M");
  });

  test("the same as the official WebAssembly file, in every mode and format", () => {
    const next = random(11), one = <T>(choices: readonly T[]): T => choices[next(choices.length)]!;
    const theirs = new WasmMouseEncoder(), theirTerminal = new WasmTerminal(20, 4);
    using ours = new mouse.Encoder();
    using terminal = new Terminal(20, 4);
    const named = <N extends string>(table: Readonly<Record<string, number>>) => Object.entries(table).map(([name, number]) => [camel(name) as N, number] as const);
    const actions = named<mouse.Action>(c.MouseAction), buttons = [...named<mouse.Button>(c.MouseButton), [null, null] as const];
    const modes = named<mouse.TrackingMode>(c.MouseTrackingMode), formats = named<mouse.Format>(c.MouseFormat), option = c.MouseEncoderOption;
    const sent = new Set<string>();
    let count = 0;
    for (let round = 0; round < 400; round++) {
      const cell = [1 + next(30), 1 + next(40)] as const, pads = [next(20), next(20), next(20), next(20)] as const;
      const [width, height] = [cell[0] * (1 + next(300)), cell[1] * (1 + next(80))];
      ours.setSize({ screenWidth: width, screenHeight: height, cellWidth: cell[0], cellHeight: cell[1], paddingTop: pads[0], paddingBottom: pads[1], paddingRight: pads[2], paddingLeft: pads[3] });
      theirs.setSize({ screen_width: width, screen_height: height, cell_width: cell[0], cell_height: cell[1], padding_top: pads[0], padding_bottom: pads[1], padding_right: pads[2], padding_left: pads[3] });
      if (round % 4 === 0) {
        const sequence = `\x1b[?${one(["9", "1000", "1002", "1003", "1005", "1006", "1015", "1016"])}${one(["h", "h", "l"])}`;
        terminal.vtWrite(sequence);
        theirTerminal.vtWrite(sequence);
        ours.setOptionsFromTerminal(terminal);
        theirs.setFrom(theirTerminal);
      } else {
        const [mode, modeNumber] = one(modes), [format, formatNumber] = one(formats), any = next(2) === 0, last = next(4) === 0;
        ours.setTrackingMode(mode).setFormat(format).setAnyButtonPressed(any).setTrackLastCell(last);
        for (const [name, value] of [[option.EVENT, modeNumber], [option.FORMAT, formatNumber], [option.ANY_BUTTON_PRESSED, Number(any)], [option.TRACK_LAST_CELL, Number(last)]] as const) theirs.set(name, value);
      }
      for (let i = 0; i < 40; i++) {
        const [action, actionNumber] = one(actions), [button, buttonNumber] = one(buttons), mods = next(1024);
        const position = { x: next(width * 12) / 10 - width / 10, y: next(height * 12) / 10 - height / 10 };
        const got = ours.encode({ action, button, mods, position }), want = theirs.encode({ action: actionNumber, button: buttonNumber, mods, ...position });
        if (!Buffer.from(got).equals(want)) expect({ round, action, button, mods, position, sent: [...got] }).toEqual({ round, action, button, mods, position, sent: [...want] });
        sent.add(Buffer.from(got).toString("latin1"));
        count++;
      }
    }
    theirs.close();
    theirTerminal.close();
    console.log(`mouse: ${count} events, ${sent.size} different answers, no difference`);
    expect(sent.size).toBeGreaterThan(3000);
  });

  test("the pointer a program asks for", () => {
    using terminal = new Terminal(20, 4);
    expect(terminal.mouseShape).toBe("text");
    const seen = ["pointer", "ew-resize", "not-allowed", "zoom-in"].map((shape) => { terminal.vtWrite(`\x1b]22;${shape}\x1b\\`); return terminal.mouseShape; });
    expect(seen).toEqual(["pointer", "ewResize", "notAllowed", "zoomIn"]);
    terminal.reset(); // The library's own reset would leave it.
    expect(terminal.mouseShape).toBe("text");
  });
});

describe("focus and paste", () => {
  test("focus, the same as the official WebAssembly file", () => {
    expect([text(focus.encode("gained")), text(focus.encode("lost"))]).toEqual(["\x1b[I", "\x1b[O"]);
    expect([focus.encode("gained"), focus.encode("lost")].map(text)).toEqual([wasmFocus(0), wasmFocus(1)].map(text));
  });

  test("encoding a paste, the same as the official WebAssembly file", () => {
    const next = random(3), pieces = ["ls -l", "\n", "\r\n", "\r", "\t", "\x1b", "\x1b[201~", "\x1b[200~", "\0", "\x7f", "\u4f60\u597d", "\x03", "caf\u00e9", " "];
    let unsafe = 0;
    for (let i = 0; i < 2000; i++) {
      const data = Array.from({ length: next(8) }, () => pieces[next(pieces.length)]!).join(""), bracketed = next(2) === 0, input = utf8(data), kept = input.slice();
      const want = wasmPaste(input, bracketed);
      expect([data, text(paste.encode(data, bracketed)), paste.isSafe(data)]).toEqual([data, text(want.bytes), want.safe]);
      expect(paste.encode(input, bracketed)).toEqual(new Uint8Array(want.bytes));
      expect(input).toEqual(kept); // The library writes into what it is given, so it gets a copy.
      if (!want.safe) unsafe++;
    }
    expect(unsafe).toBeGreaterThan(500);
    const notText = new Uint8Array([0xff, 0xfe, 0x41]);
    expect(paste.encode(notText, false)).toEqual(notText);
  });

  test("terminal.paste refuses what could run a command, and sends nothing", () => {
    using terminal = new Terminal(20, 4);
    const sent: string[] = [];
    expect(codeOf(() => terminal.paste("ls"))).toBe("InvalidValue"); // There is nowhere to send it.
    terminal.onPtyWrite((from, data) => { expect(from).toBe(terminal); sent.push(text(data)); });
    for (const data of ["rm -rf x\n", "a\r", "a\x1b[201~b", utf8("ls\n")]) expect([data, codeOf(() => terminal.paste(data))]).toEqual([data, "Rejected"]);
    expect(sent).toEqual([]);
    expect([terminal.paste("ls"), terminal.paste("a\nb", { allowUnsafe: true }), terminal.paste("")]).toEqual([true, true, false]);
    expect(sent.splice(0)).toEqual(["ls", "a\rb"]);
    terminal.vtWrite("\x1b[?2004h");
    expect(terminal.paste("one\ntwo")).toBe(true);
    expect(sent.splice(0).join("")).toBe("\x1b[200~one\ntwo\x1b[201~");
    // The end marker would let the rest run as commands even now.
    expect(codeOf(() => terminal.paste("a\x1b[201~\nb"))).toBe("Rejected");
    terminal.paste("a\x1b[201~\nb", { allowUnsafe: true });
    expect(sent.join("")).toBe("\x1b[200~a [201~\nb\x1b[201~");
  });

  test("a large paste arrives whole, and an error in the callback comes out", () => {
    using terminal = new Terminal(20, 4);
    using other = new Terminal(20, 4);
    const data = "0123456789".repeat(100_000);
    let length = 0;
    other.onPtyWrite(() => {});
    terminal.onPtyWrite((_, part) => { length += part.length; other.paste("in between"); other.title = "x"; Bun.gc(true); });
    terminal.paste(data);
    expect(length).toBe(data.length);
    terminal.onPtyWrite(() => { throw new Error("mine"); });
    expect(codeOf(() => terminal.paste("x"))).toBe("Error: mine");
  });
});

describe("the other callbacks", () => {
  test("the folder, resets, and drawing in one go", () => {
    using terminal = new Terminal(20, 4);
    const seen: unknown[] = [];
    terminal.onPwdChanged((from) => seen.push(from.pwd));
    terminal.onReset((from) => seen.push(["reset", from.pwd, from.text()]));
    terminal.onRenderHold((_, held) => seen.push(held));
    terminal.vtWrite("text\x1b]7;file:///tmp\x07\x1b[?2026h\x1b[?2026h\x1b[?2026l\x1b[?2026h\x1bc");
    expect(seen.splice(0)).toEqual(["file:///tmp", true, false, true, false, ["reset", "", ""]]);
    terminal.pwd = "file:///mine";
    terminal.vtWrite("\x1b[?2026h");
    terminal.resize(10, 4);
    terminal.vtWrite("\x1b[?2026h");
    terminal.reset();
    expect(seen).toEqual([true, false, true, false]);
  });

  test("light or dark, and what terminal this is", () => {
    using terminal = new Terminal(20, 4);
    const sent: string[] = [];
    terminal.onPtyWrite((_, data) => sent.push(text(data)));
    const ask = (query: string): string => { terminal.vtWrite(query); return sent.splice(0).join(""); };
    expect(ask("\x1b[?996n")).toBe("");
    const answers = (["dark", "light", null] as const).map((scheme) => { terminal.onColorScheme(() => scheme); return ask("\x1b[?996n"); });
    expect(answers).toEqual(["\x1b[?997;1n", "\x1b[?997;2n", ""]);
    expect([ask("\x1b[c"), ask("\x1b[>c"), ask("\x1b[=c")]).toEqual(["\x1b[?62;22c", "\x1b[>1;0;0c", "\x1bP!|00000000\x1b\\"]);
    terminal.onDeviceAttributes(() => ({
      primary: { conformanceLevel: ConformanceLevel.VT420, features: [DeviceAttributeFeature.ANSI_COLOR, DeviceAttributeFeature.CLIPBOARD] },
      secondary: { deviceType: DeviceType.VT420, firmwareVersion: 10 },
      tertiary: { unitId: 0xabcd },
    }));
    expect([ask("\x1b[c"), ask("\x1b[>c"), ask("\x1b[=c")]).toEqual(["\x1b[?64;22;52c", "\x1b[>41;10;0c", "\x1bP!|0000ABCD\x1b\\"]);
    terminal.onDeviceAttributes(() => null);
    expect(ask("\x1b[c")).toBe("\x1b[?62;22c");
  });

  test("the cursor a program gets when it asks for yours", () => {
    using terminal = new Terminal(20, 4);
    using state = new RenderState();
    const cursor = () => { terminal.vtWrite("\x1b[0 q"); const { visualStyle, blinking } = state.update(terminal).cursor; return [visualStyle, blinking]; };
    expect([terminal.defaultCursorStyle, terminal.defaultCursorBlink, ...cursor()]).toEqual([null, null, "block", false]);
    terminal.defaultCursorStyle = "bar";
    terminal.defaultCursorBlink = true;
    expect([terminal.defaultCursorStyle, terminal.defaultCursorBlink, ...cursor()]).toEqual(["bar", true, "bar", true]);
    terminal.defaultCursorStyle = "underline";
    terminal.defaultCursorBlink = false;
    expect(cursor()).toEqual(["underline", false]);
    terminal.defaultCursorStyle = null;
    terminal.defaultCursorBlink = null;
    expect(cursor()).toEqual(["block", false]);
  });
});
