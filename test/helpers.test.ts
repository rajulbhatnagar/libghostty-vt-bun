// The parsers and helpers that need no terminal: osc, sgr, unicode, color, and buildInfo. Everything is compared with the
// official WebAssembly file, and what is worked out in JavaScript with the native library too, for every value there is.
import { dlopen } from "bun:ffi";
import { describe, expect, test } from "bun:test";
import { buildInfo, color, Mode, osc, RenderState, sgr, Terminal, unicode, type Rgb } from "../src/index.ts";
import { BuildInfo, OscCommandType, SgrAttributeTag } from "../src/generated.ts";
import { nativeFiles } from "../src/platform.ts";
import { random } from "./replay.ts";
import * as wasm from "./wasm-helpers.ts";

const BLACK: Rgb = { r: 0, g: 0, b: 0 }, WHITE: Rgb = { r: 255, g: 255, b: 255 };
const code = (run: () => unknown): string => {
  try {
    run();
    return "no error";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};
const orNull = <T>(run: () => T): T | null => {
  try {
    return run();
  } catch (error) {
    if ((error as { code?: string }).code !== "InvalidValue") throw error;
    return null;
  }
};

describe("color", () => {
  test("reads colors as WebAssembly does, right and wrong ones", () => {
    const texts = ["#abc", "abc", " #AABBCC\t", "0A0B0C", "#aaabbbccc", "#aaaabbbbcccc", "rgb:7f/a0a0/0", "rgbi:1.0/0.5/0", "rgbi:.5/1./+0", "ForestGreen", "forest green", " black ",
      "", " ", "#", "#12345", "notacolor", "rgb:1/2", "rgbi:2/0/0", "#gggggg", "black\0", "\u00e9", "\ud800", "#abc\n", "rgb:", "x".repeat(5000)];
    const next = random(1), alphabet = "#rgbi:/0123456789abcdefABCDEF. \t";
    for (let i = 0; i < 3000; i++) texts.push(["#", "rgb:", "rgbi:", ""][next(4)]! + Array.from({ length: next(14) }, () => alphabet[next(alphabet.length)]).join(""));
    let good = 0;
    for (const text of texts) {
      const found = orNull(() => color.parse(text));
      expect([text, found]).toEqual([text, wasm.parseColor(text)]);
      expect([text, orNull(() => color.parseX11Color(text))]).toEqual([text, wasm.parseX11Color(text)]);
      if (found !== null) good++;
      for (const index of ["7", " 0x1F ", "256", "0b11", "0o17", "-1", "1_0", ""]) {
        const entry = `${index}=${text}`;
        expect([entry, orNull(() => color.parsePaletteEntry(entry))]).toEqual([entry, wasm.parsePaletteEntry(entry)]);
      }
    }
    expect(good).toBeGreaterThan(50);
    expect(color.parse("rgbi:1.0/0.5/0")).toEqual({ r: 255, g: 127, b: 0 });
    expect(color.parsePaletteEntry("4=#81a2be")).toEqual({ index: 4, color: { r: 0x81, g: 0xa2, b: 0xbe } });
    expect(() => color.parse("notacolor")).toThrow('not a color: "notacolor"');
  });

  test("knows every name from X11", () => {
    const names = color.x11ColorNames();
    expect(names).toEqual(wasm.x11ColorNames());
    expect(names.length).toBe(782);
    for (const { name, color: expected } of names) expect([name, color.parse(name), color.parseX11Color(name.toUpperCase())]).toEqual([name, expected, expected]);
  });

  test("makes the same palettes, and a terminal takes them", () => {
    expect(color.defaultPalette()).toEqual(wasm.defaultPalette());
    // The colors in between are mixed with fractions, which the two builds round differently, about once in 200,000 numbers.
    let different = 0;
    const same = (made: readonly Rgb[], expected: readonly Rgb[]): void => {
      expect(made.length).toBe(256);
      made.forEach((color, i) => {
        for (const part of ["r", "g", "b"] as const) {
          const by = Math.abs(color[part] - expected[i]![part]);
          if (by > 0) different++;
          expect(by).toBeLessThanOrEqual(i < 16 ? 0 : 1);
        }
      });
    };
    const next = random(2), any = (): Rgb => ({ r: next(256), g: next(256), b: next(256) });
    for (let i = 0; i < 200; i++) {
      const background = any(), foreground = any(), base = Array.from({ length: 256 }, any), harmonious = i % 2 === 0, skip = Array.from({ length: next(40) }, () => next(256));
      const made = color.generatePalette(background, foreground, { base, skip: new Set(skip), harmonious });
      same(made, wasm.generatePalette(background, foreground, base, skip, harmonious));
      for (const index of skip) expect(made[index]).toEqual(base[index]!);
      const named = base.slice(0, 16);
      same(color.generatePalette(background, foreground, { base: named, skip }), wasm.generatePalette(background, foreground, [...named, ...color.defaultPalette().slice(16)], skip, false));
    }
    expect(different).toBeLessThan(10);
    const palette = color.generatePalette(WHITE, BLACK);
    expect(palette).toEqual(wasm.generatePalette(WHITE, BLACK, null, [], false));
    expect([palette[16], color.generatePalette(WHITE, BLACK, { harmonious: true })[16]]).toEqual([BLACK, WHITE]);
    expect(palette[color.PaletteIndex.BRIGHT_WHITE]).toEqual({ r: 0xea, g: 0xea, b: 0xea });
    using terminal = new Terminal(10, 2);
    expect(terminal.defaultColorPalette).toEqual(color.defaultPalette());
    terminal.defaultColorPalette = palette;
    expect(terminal.colorPalette).toEqual(palette);
  });

  test("luminance and perceivedLuminance are the native library's to the last bit, for all 16,777,216 colors", () => {
    const { symbols } = dlopen(nativeFiles().library, { ghostty_color_luminance: { args: ["ptr"], returns: "f64" }, ghostty_color_perceived_luminance: { args: ["ptr"], returns: "f64" } });
    const bytes = new Uint8Array(new ArrayBuffer(8));
    let different = 0;
    for (let r = 0; r < 256; r++) for (let g = 0; g < 256; g++) for (let b = 0; b < 256; b++) {
      bytes[0] = r;
      bytes[1] = g;
      bytes[2] = b;
      if (color.luminance({ r, g, b }) !== symbols.ghostty_color_luminance(bytes) || color.perceivedLuminance({ r, g, b }) !== symbols.ghostty_color_perceived_luminance(bytes)) different++;
    }
    expect(different).toBe(0);
  }, 120_000);

  test("contrast is the native library's to the last bit, and WebAssembly agrees", () => {
    const { symbols } = dlopen(nativeFiles().library, { ghostty_color_contrast: { args: ["ptr", "ptr"], returns: "f64" } });
    const next = random(3), one = new Uint8Array(new ArrayBuffer(8)), other = new Uint8Array(new ArrayBuffer(8));
    const fill = (bytes: Uint8Array): Rgb => {
      bytes.set([next(256), next(256), next(256)]);
      return { r: bytes[0]!, g: bytes[1]!, b: bytes[2]! };
    };
    for (let i = 0; i < 200_000; i++) {
      const a = fill(one), b = i % 100 === 0 ? a : fill(other);
      if (color.contrast(a, b) !== symbols.ghostty_color_contrast(one, b === a ? one : other)) throw new Error(`contrast of ${JSON.stringify([a, b])}`);
      if (i % 20 !== 0) continue;
      expect(color.contrast(a, b)).toBeCloseTo(wasm.contrast(a, b), 12);
      expect(color.luminance(a)).toBeCloseTo(wasm.luminance(a), 12);
      expect(color.perceivedLuminance(a)).toBe(wasm.perceivedLuminance(a));
    }
    expect([color.contrast(BLACK, WHITE), color.contrast(WHITE, WHITE), color.luminance(WHITE)]).toEqual([21, 1, 1]);
  });
});

describe("unicode", () => {
  test("every code point has the width that WebAssembly gives it", () => {
    let different = 0;
    for (let point = 0; point <= 0x10ffff; point++) if (unicode.codepointWidth(point) !== wasm.codepointWidth(point)) different++;
    expect(different).toBe(0);
  }, 60_000);

  test("any two characters of ASCII are measured as the library does", () => {
    for (let a = 0; a < 0x80; a++) for (let b = 0; b < 0x80; b++) {
      for (const text of [String.fromCharCode(a, b), String.fromCharCode(a)]) expect([a, b, unicode.graphemeWidth(text)]).toEqual([a, b, wasm.graphemeWidth(text)]);
    }
  });

  const PIECES = ["a", "#", "1", " ", "e\u0301", "\u0301", "\u4f60", "\u261d", "\u2764", "\ufe0f", "\ufe0e", "\u200d", "\u{1f468}", "\u{1f469}", "\u{1f3fb}", "\u{1f1e6}", "\u{1f1fa}", "\u0600", "\u1100", "\u1161", "\u11a8", "\uac00", "\u0915", "\u094d", "\u20e3", "\ud83d", "\ude00", "\t"];

  test("made-up text comes apart in the same places", () => {
    const next = random(4);
    for (let i = 0; i < 5000; i++) {
      const text = Array.from({ length: 1 + next(20) }, () => PIECES[next(PIECES.length)]).join("");
      for (let at = 0; at < text.length;) {
        const found = unicode.graphemeWidth(text, at);
        expect([text, at, found]).toEqual([text, at, wasm.graphemeWidth(text.slice(at))]);
        at += found.length;
      }
      expect([...unicode.graphemes(text)].map((grapheme) => grapheme.text).join("")).toBe(text);
    }
  });

  test("a terminal lays text out in exactly these cells", () => {
    // It drops a sign that means nothing where it is, such as half a syllable, and joins what follows to what came before. So none are here.
    const pieces = ["a", "#", "1", "1\ufe0f\u20e3", " ", "e\u0301", "\u0301", "\u4f60", "\u261d", "\u2764\ufe0f", "\u261d\ufe0e", "\u200d", "\u{1f468}", "\u{1f469}", "\u{1f3fb}", "\u{1f1e6}", "\u{1f1fa}", "\u1100\u1161", "\u1100\u1161\u11a8", "\uac00", "\u0915", "\u094d", "\u20e3"];
    using terminal = new Terminal(200, 1);
    using state = new RenderState();
    const next = random(5);
    for (let i = 0; i < 3000; i++) {
      const text = `x${Array.from({ length: next(12) }, () => pieces[next(pieces.length)]).join("")}`;
      terminal.reset();
      terminal.setMode(Mode.GRAPHEME_CLUSTER, true);
      terminal.vtWrite(text);
      let x = 0;
      const row = state.update(terminal).rows[0]!;
      for (const grapheme of unicode.graphemes(text)) {
        expect([text, x, row.cell(x).text || " "]).toEqual([text, x, grapheme.text]);
        x += grapheme.width;
      }
      expect([text, terminal.cursorX]).toEqual([text, x]);
    }
  });

  test("a sign that belongs to the next character takes as many cells in a terminal, which gives a letter its own", () => {
    using terminal = new Terminal(10, 1);
    terminal.setMode(Mode.GRAPHEME_CLUSTER, true);
    terminal.vtWrite("\u0600a");
    expect([unicode.graphemeWidth("\u0600a"), terminal.cursorX]).toEqual([{ length: 2, width: 2 }, 2]);
  });

  test("very long clusters and texts take no more than a moment", () => {
    const long = `e${"\u0301".repeat(200_000)}`;
    expect(unicode.graphemeWidth(long)).toEqual({ length: long.length, width: 1 });
    let width = 0;
    for (const grapheme of unicode.graphemes("\u4f60\u{1f600}a".repeat(50_000))) width += grapheme.width;
    expect(width).toBe(250_000);
    expect([...unicode.graphemes("")]).toEqual([]);
    expect(unicode.graphemeWidth("ab", 2)).toEqual({ length: 0, width: 0 });
  }, 10_000);
});

describe("sgr", () => {
  /** What the package reads, in the form that the WebAssembly side gives. */
  const read = (parser: sgr.Parser): unknown[] => [...parser].map((found) => (found.kind === "unknown" ? { kind: found.kind, full: [...found.full], partial: [...found.partial] } : found));

  test("every single parameter, and every one after 38, 48, 58, and 4, means what it does in WebAssembly", () => {
    const parser = new sgr.Parser(), seen = new Set<string>();
    const check = (params: number[], separators?: string): void => {
      const found = read(parser.setParams(params, separators));
      if (!Bun.deepEquals(found, wasm.attributes(params, separators))) expect([params, separators, found]).toEqual([params, separators, wasm.attributes(params, separators)!]);
      for (const { kind } of found as sgr.Attribute[]) seen.add(kind);
    };
    for (let value = 0; value < 0x10000; value += value < 1200 ? 1 : 97) {
      check([value]);
      check([value], ":");
      for (const first of [4, 38, 48, 58]) for (const separators of [";;;;;;", "::::::", ":;;;;;", "::::;;", ":::::;"]) check([first, value, 1, 2, 3, 4], separators);
      for (const first of [38, 48, 58]) for (const kind of [2, 5]) check([first, kind, value, value, value], value % 2 === 0 ? ":::::" : ";;;;;");
    }
    expect([...seen].sort()).toEqual(Object.keys(SgrAttributeTag).map((name) => name.toLowerCase().replace(/_(.)/g, (_, next: string) => next.toUpperCase())).sort());
  }, 60_000);

  test("made-up lists, of any length and with any separators", () => {
    const parser = new sgr.Parser(), next = random(6), values = [0, 1, 2, 3, 4, 5, 7, 22, 24, 31, 38, 39, 48, 58, 59, 97, 107, 255, 256, 999, 65535];
    for (let i = 0; i < 20_000; i++) {
      const params = Array.from({ length: next(i % 10 === 0 ? 60 : 25) }, () => values[next(values.length)]!);
      const separators = i % 3 === 0 ? undefined : params.map(() => (next(3) === 0 ? ":" : ";")).join("");
      const found = orNull(() => read(parser.setParams(params, separators)));
      if (!Bun.deepEquals(found, wasm.attributes(params, separators))) expect([params, separators, found]).toEqual([params, separators, wasm.attributes(params, separators)]);
      if (separators !== undefined) expect([params, code(() => parser.setParams(params, separators))]).toEqual([params, params.length > 24 ? "InvalidValue" : "no error"]);
    }
  }, 60_000);

  /** What the attributes come to, in the form of a cell's style. */
  function apply(attributes: Iterable<sgr.Attribute>): Record<string, unknown> {
    const plain = { bold: false, italic: false, faint: false, blink: false, inverse: false, invisible: false, strikethrough: false, overline: false, underline: "none", fgColor: null, bgColor: null, underlineColor: null };
    let style: Record<string, unknown> = { ...plain };
    for (const attribute of attributes) {
      const { kind } = attribute;
      if (kind === "unset") style = { ...plain };
      else if (kind === "unknown") continue;
      else if (kind === "underline") style["underline"] = attribute.underline;
      else if (kind === "resetBold") style["bold"] = style["faint"] = false;
      else if ("color" in attribute || "index" in attribute) {
        style[/^underline/.test(kind) ? "underlineColor" : /fg/i.test(kind) ? "fgColor" : "bgColor"] = "color" in attribute ? attribute.color : attribute.index;
      } else if (kind === "resetFg" || kind === "resetBg" || kind === "resetUnderlineColor") style[kind === "resetFg" ? "fgColor" : kind === "resetBg" ? "bgColor" : "underlineColor"] = null;
      else if (kind.startsWith("reset")) style[kind[5]!.toLowerCase() + kind.slice(6)] = false;
      else style[kind] = true;
    }
    return style;
  }

  test("text means what it does in a terminal", () => {
    const parser = new sgr.Parser(), next = random(7), parts = ["", "0", "1", "3", "4", "5", "9", "21", "31", "38", "2", "48", "58", "53", "97", "104", "0010", "300", "70000", "99999999999999999999"];
    using terminal = new Terminal(4, 1);
    using state = new RenderState();
    const texts = ["", ";", "1;", "4:3", "4:", "58:4:", "38;2;1;2;3", "38:2::1:2:3", "1;4:3;38;2;255;128;0", "38;5"];
    for (let i = 0; i < 5000; i++) texts.push(Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]! + (next(4) === 0 ? ":" : ";")).join("").slice(0, next(2) === 0 ? undefined : -1));
    let ignored = 0;
    for (const text of texts) {
      terminal.vtWrite(`\x1bc\x1b[${text}mx`);
      const { style } = state.update(terminal).rows[0]!.cell(0);
      if (text.startsWith(":")) {
        ignored++; // By the terminal too.
        expect([text, code(() => parser.setParams(text)), style.bold || style.overline || style.italic]).toEqual([text, "InvalidValue", false]);
        continue;
      }
      const expected = apply(parser.setParams(text));
      expect([text, expected]).toEqual([text, Object.fromEntries(Object.keys(expected).map((name) => [name, style[name as keyof typeof style]]))]);
    }
    expect(ignored).toBeGreaterThan(20);
    expect(read(parser.setParams("1;4:3;38;2;255;128;0"))).toEqual([{ kind: "bold" }, { kind: "underline", underline: "curly" }, { kind: "directColorFg", color: { r: 255, g: 128, b: 0 } }]);
  });

  test("text with 24 parameters is taken, and with a separator after them ignored, as in a terminal", () => {
    const parser = new sgr.Parser(), many = "1;".repeat(23);
    using terminal = new Terminal(4, 1);
    using state = new RenderState();
    for (const [text, taken] of [[many, true], [`${many}1`, true], [`${many}1;`, false], [`${many}4:`, false], [";".repeat(24), false], [`${many}1;1`, false]] as const) {
      terminal.vtWrite(`\x1bc\x1b[9m\x1b[${text}mx`);
      const { bold, strikethrough } = state.update(terminal).rows[0]!.cell(0).style;
      expect([text, bold, strikethrough]).toEqual([text, taken, true]);
      expect([text, code(() => parser.setParams(text))]).toEqual([text, taken ? "no error" : "InvalidValue"]);
    }
  });

  test("next, reset, and what was read before stay as they are", () => {
    const parser = new sgr.Parser();
    expect([parser.next(), parser.next(), wasm.attributes([])]).toEqual([{ kind: "unset" }, null, [{ kind: "unset" }]]);
    const params = [1, 999, 31];
    parser.setParams(params);
    params[0] = 3;
    const [bold, unknown] = [parser.next(), parser.next()];
    expect(bold).toEqual({ kind: "bold" });
    parser.reset();
    expect([...parser].length).toBe(3);
    expect([parser.next(), parser.next()]).toEqual([null, null]);
    parser.setParams(Uint16Array.of(7));
    expect(unknown).toEqual({ kind: "unknown", full: Uint16Array.of(1, 999, 31), partial: Uint16Array.of(999, 31) });
    for (const wrong of [() => parser.setParams([1], ""), () => parser.setParams("1;".repeat(25)), () => parser.setParams("1;2m"), () => parser.setParams("-1")]) expect(code(wrong)).toBe("InvalidValue");
    expect(parser.next()).toEqual({ kind: "inverse" }); // One that throws changes nothing.
  });
});

describe("osc", () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
  /** One of every kind that there is. */
  const SEQUENCES: Partial<Record<osc.Command["kind"], string>> = {
    changeWindowTitle: "2;hello \u4f60", changeWindowIcon: "1;icon", semanticPrompt: "133;A", clipboardContents: "52;c;aGVsbG8=", reportPwd: "7;file:///tmp", mouseShape: "22;pointer",
    colorOperation: "10;?", kittyColorProtocol: "21;foreground=?", showDesktopNotification: "777;notify;title;body", hyperlinkStart: "8;;https://example.com", hyperlinkEnd: "8;;",
    conemuSleep: "9;1;420", conemuShowMessageBox: "9;2;hello", conemuChangeTabTitle: "9;3;tab", conemuProgressReport: "9;4;1;50", conemuWaitInput: "9;5", conemuGuiMacro: "9;6;a",
    conemuRunProcess: "9;7;cmd", conemuOutputEnvironmentVariable: "9;8;PATH", conemuXtermEmulation: "9;10;1", conemuComment: "9;11;comment", kittyTextSizing: "66;s=2;text",
    kittyClipboardProtocol: "5522;type=read;dGV4dC9wbGFpbg==", kittyDndProtocol: "72;t=a:i=5;text/plain", hierarchicalContext: "3008;start=abc", kittyDesktopNotification: "99;i=1;hello",
    unknown: "7400;status=busy", programStatus: "7501;?", invalid: "",
  };

  test("every kind of sequence is recognized", () => {
    using parser = new osc.Parser();
    parser.unknownMaxBytes = 100;
    const kinds = Object.entries(SEQUENCES).map(([kind, text]) => {
      parser.nextBytes(text);
      const command = parser.end(0x07);
      expect([kind, command]).toEqual([kind, wasm.command(bytes(text), 0x07, 100) as osc.Command]);
      return command.kind;
    });
    expect(kinds).toEqual(Object.keys(SEQUENCES) as typeof kinds);
    expect(kinds.length).toBe(Object.keys(OscCommandType).length);
  });

  test("made-up sequences, whole and in pieces, one after another in the same parser", () => {
    using parser = new osc.Parser();
    const next = random(8), texts = Object.values(SEQUENCES), kinds = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const sequence = bytes(texts[next(texts.length)]!), limit = [0, 1, 5, 100, 5000][next(5)]!;
      for (let changes = next(4); changes-- > 0 && sequence.length > 0;) sequence[next(sequence.length)] = [next(256), 0x3b, 0x30 + next(10)][next(3)]!;
      const whole = i % 50 === 0 ? new Uint8Array([...sequence, ...new Uint8Array(3000).fill(0x61)]) : sequence, end = [0x07, 0x5c, 0x18, 0x1a, next(256)][next(5)]!;
      parser.unknownMaxBytes = limit;
      for (let at = 0; at < whole.length;) {
        const length = 1 + next(whole.length);
        if (length === 1) parser.nextByte(whole[at]!);
        else parser.nextBytes(whole.subarray(at, at + length));
        at += length;
      }
      if (i % 7 === 0) {
        parser.reset(); // In the middle of one: as if there had been nothing.
        parser.nextBytes(whole);
      }
      const command = parser.end(end), expected = wasm.command(whole, end, limit);
      if (!Bun.deepEquals(command, expected)) expect([whole, end, limit, command]).toEqual([whole, end, limit, expected as osc.Command]);
      kinds.add(command.kind);
    }
    expect(kinds.size).toBeGreaterThan(20);
  }, 60_000);

  test("what a command holds stays good, and the title is the terminal's", () => {
    using parser = new osc.Parser();
    using terminal = new Terminal(10, 1);
    for (const title of [bytes("hello"), new Uint8Array([0xff, 0x61]), bytes("\ufeffbom")]) {
      parser.nextBytes("2;");
      parser.nextBytes(title);
      terminal.vtWrite(new Uint8Array([0x1b, 0x5d, 0x32, 0x3b, ...title, 7]));
      const command = parser.end(7);
      if (title[0] !== 0xff) expect<unknown>(command).toEqual({ kind: "changeWindowTitle", title: terminal.title });
      expect<unknown>(command).toEqual({ kind: "changeWindowTitle", title: new TextDecoder("utf-8", { ignoreBOM: true }).decode(title) });
    }
    parser.unknownMaxBytes = 100_000;
    const big = `7400;${"x".repeat(50_000)}`;
    parser.nextBytes(big);
    const first = parser.end(0x5c);
    parser.close();
    Bun.gc(true);
    expect<unknown>(first).toEqual({ kind: "unknown", content: bytes(big), truncated: false, terminator: "st" });
  });
});

test("buildInfo says what the library is", () => {
  const [major, minor, patch] = buildInfo.versionString().split(/[.+-]/).map(Number);
  expect([buildInfo.majorVersion(), buildInfo.minorVersion(), buildInfo.patchVersion()]).toEqual([major!, minor!, patch!]);
  expect([buildInfo.versionString(), buildInfo.preVersion(), buildInfo.buildVersion()]).toEqual(["1.1.0", "", ""]);
  expect([buildInfo.optimizeMode(), buildInfo.supportsSimd(), buildInfo.supportsTmuxControlMode()]).toEqual(["releaseFast", true, wasm.buildFlag(BuildInfo.TMUX_CONTROL_MODE)]);
  const features = ["kittyGraphics", "snapshot", "formatter", "selection", "search", "renderState", "inputEncode", "color", "gridIntrospection", "glyphProtocol"] as const;
  expect<number>(features.length).toBe(Object.keys(BuildInfo).filter((key) => /^FEATURE_|^KITTY/.test(key)).length);
  expect(features.filter((feature) => !buildInfo.isSupported(feature))).toEqual([]);
});
