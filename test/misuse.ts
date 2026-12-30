// Every mistake runs in a process of its own, because the failure to look for is the process ending.
// Usage: misuse.ts <library> <helper> <case>. Prints what the case came to.
import { dlopen, ptr, type Pointer } from "bun:ffi";
import { deflateSync } from "node:zlib";
import { Boundary, buildInfo, color, focus, Formatter, GhosttyError, key, loadLibrary, Mode, mouse, osc, paste, RenderState, Search, SelectionGesture, sgr, snapshot, sys, Terminal, unicode, type GridRef, type Point, type Rgb, type ScrollViewport, type Selection, type ClipboardReadReply } from "../src/index.ts";
import { native, type Library } from "../src/library.ts";

const [library, helper, name] = process.argv.slice(-3) as [string, string, string];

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

function shrinkUntil(size: number, shrink: (buffer: ArrayBuffer) => unknown): string {
  const terminal = open(), buffer = new ArrayBuffer(size, { maxByteLength: size }), bytes = new Uint8Array(buffer);
  bytes.set(new TextEncoder().encode("ab\x07"));
  terminal.onBell(() => { shrink(buffer); Bun.gc(true); });
  const result = attempt(() => terminal.vtWriteUntil(bytes, Boundary.OSC_START));
  terminal.vtWrite("tail");
  return `${result}, ${bytes.length} left, screen ${firstLine(terminal)}`;
}

const COLOR: Rgb = { r: 1, g: 2, b: 3 };
const ACTIVE: Point = { space: "active", x: 0, y: 0 };

/** Everything that uses a snapshot.Decoder. */
const decoding = (decoder: snapshot.Decoder): (() => unknown)[] => [
  () => decoder.decode(), () => decoder.ready(), () => decoder.maxContinuationBytes, () => { decoder.maxContinuationBytes = 1; },
  () => decoder.retainContinuation, () => { decoder.retainContinuation = true; }, () => decoder.compressHistory, () => { decoder.compressHistory = true; },
];

/** A small snapshot with every kind of record: styles, links, clusters, history, two screens, an image, and an unfinished sequence. */
function everyRecord(): Uint8Array {
  using terminal = new Terminal(12, 3);
  terminal.continuationMaxBytes = 64;
  terminal.vtWrite("\x1b]2;title\x07\x1b]7;file:///x\x07\x1b[1;38;5;9mbold\x1b[m e\u0301 \u4f60\r\n\x1b]8;id=a;https://example.com\x07link\x1b]8;;\x07\r\n".repeat(8));
  terminal.vtWrite("\x1b_Ga=T,f=24,s=2,v=1,i=7;AAAAAAAA\x1b\\\x1b[?1049hother\x1b[3");
  return terminal.encodeSnapshot();
}

/** Loads it in one of two ways, and uses the terminal so that anything wrong inside it shows. */
function loadAndUse(bytes: Uint8Array, whole: boolean): void {
  let terminal: Terminal;
  if (whole) terminal = new snapshot.Decoder(bytes).decode();
  else {
    using loading = new snapshot.Decoder(bytes).ready();
    terminal = loading.terminal;
    try {
      while (loading.next() !== null);
    } catch (error) {
      use(terminal);
      throw error;
    }
  }
  use(terminal);
}

function use(terminal: Terminal): void {
  try {
    using state = new RenderState();
    state.update(terminal);
    terminal.vt();
    terminal.selectAll()?.text();
    for (let y = Math.min(terminal.totalRows, 30); y-- > 0;) terminal.gridRef({ space: "screen", x: 0, y }).hyperlinkUri;
    if (terminal.cols * terminal.rows < 1_000_000) terminal.resize(17, 5);
    terminal.vtWrite("m\x1b[?1049l\x1b[1;4mmore\r\n\u4f60\x1b]8;;https://example.com/2\x07x\r\n\n\n\n\n\n");
    terminal.reset();
  } finally {
    terminal.close();
  }
}

/** The same numbers every time, so that a crash can be found again. */
function random(seed: number): (below: number) => number {
  return (below) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
  };
}

/** Everything that changes a terminal. */
const changes = (terminal: Terminal): (() => unknown)[] => [
  () => terminal.vtWrite("x"), () => terminal.resize(5, 5), () => terminal.reset(), () => terminal.scrollViewport("top"),
  () => terminal.onBell(null), () => terminal.onPtyWrite(null), () => terminal.onTitleChanged(null), () => terminal.onSize(null),
  () => terminal.setMode(Mode.INSERT, true), () => terminal.setDefaultMode(Mode.INSERT, true),
  () => { terminal.title = "x"; }, () => { terminal.scrollbackMaxBytes = 1; }, () => { terminal.scrollbackMaxLines = 1; },
  () => { terminal.defaultFgColor = COLOR; }, () => { terminal.pwd = "x"; },
  () => terminal.onPwdChanged(null), () => terminal.onColorScheme(null), () => terminal.onDeviceAttributes(null), () => terminal.onRenderHold(null), () => terminal.onReset(null),
  () => terminal.paste("x"), () => { terminal.selection = null; }, () => { terminal.defaultCursorStyle = "bar"; }, () => { terminal.defaultCursorBlink = true; },
  () => { terminal.continuationMaxBytes = 1; }, () => { terminal.resizePullScrollback = false; }, () => terminal.onDesktopNotification(null),
  () => terminal.onClipboardWrite(null), () => terminal.onClipboardRead(null), () => { terminal.clipboardWriteMaxBytes = 1; },
  () => terminal.vtWriteUntil(new Uint8Array(1), Boundary.GROUND), () => terminal.compress("incremental"),
  () => terminal.onProgressReport(null), () => terminal.onProgramStatus(null), () => terminal.onSemanticPrompt(null), () => terminal.onResizeWindow(null),
  () => terminal.onUnknownSequence(null), () => terminal.onEnquiry(null), () => terminal.onXtversion(null),
  () => { terminal.titleReport = true; }, () => { terminal.terminfoName = "x"; }, () => { terminal.unknownMaxBytes = 1; }, () => { terminal.apcMaxBytes = 1; },
  () => { terminal.xtChecksumReport = true; }, () => { terminal.xtChecksumExtension = 1; },
  () => { terminal.kittyImageStorageLimit = 1; }, () => { terminal.kittyApcMaxBytes = 1; }, () => { terminal.isKittyImageFromFileAllowed = false; },
  () => { terminal.kittyImageTempFileDir = null; }, () => { terminal.isKittyImageFromSharedMemAllowed = false; },
  // These do not change it, but they work on its insides.
  () => terminal.continuation(),
  () => terminal.encodeSnapshot(),
  () => terminal.trackGridRef(ACTIVE), () => new Search(terminal), () => new SelectionGesture(terminal),
];

const PROPERTIES = [
  "cols", "rows", "widthPx", "heightPx", "cursorX", "cursorY", "isCursorVisible", "isCursorPendingWrap", "isCursorAtPrompt", "activeScreen",
  "isMouseTracking", "title", "pwd", "totalRows", "scrollbackRows", "scrollbackMaxBytes", "scrollbackMaxLines", "scrollbar", "viewportActive",
  "isVtGround", "didVtProcessingError", "fgColor", "colorPalette", "selection", "mouseShape", "kittyKeyboardFlags", "defaultCursorStyle", "defaultCursorBlink",
  "continuationMaxBytes", "resizePullScrollback", "clipboardWriteMaxBytes", "titleReport", "terminfoName", "unknownMaxBytes", "apcMaxBytes", "xtChecksumReport", "xtChecksumExtension",
  "cursorSgrStyle", "mouseShiftCapture", "memoryUsage", "compressionActivity",
  "kittyGraphics", "kittyImageStorageLimit", "kittyApcMaxBytes", "isKittyImageFromFileAllowed", "kittyImageTempFileDir", "isKittyImageFromSharedMemAllowed",
] as const satisfies readonly (keyof Terminal)[];

const parts = (ref: GridRef): (() => unknown)[] => [() => ref.cell, () => ref.row, () => ref.style, () => ref.text, () => ref.hyperlinkUri];

const uses = (selection: Selection): (() => unknown)[] => [
  () => selection.text(), () => selection.start, () => selection.end, () => selection.rectangle, () => selection.adjust("left"), () => selection.contains(ACTIVE),
  () => selection.equals(selection), () => selection.order(), () => selection.toOrdered("forward"),
];

const cases: Record<string, () => string> = {
  "everything after close": () => {
    const terminal = open();
    terminal.close();
    return [
      ...changes(terminal), ...PROPERTIES.map((name) => () => terminal[name]),
      () => terminal.text(), () => terminal.vt(), () => terminal.gridRef(ACTIVE), () => new Formatter(terminal), () => terminal.selectAll(),
      () => new key.Encoder().setOptionsFromTerminal(terminal), () => new mouse.Encoder().setOptionsFromTerminal(terminal),
    ].map(attempt).join();
  },
  "changes in every callback": () => {
    const terminal = open(), results: string[] = [], called = new Set<string>();
    terminal.unknownMaxBytes = 10;
    const tryAll = (from: Terminal): void => { results.push(...changes(from).map(attempt)); };
    const seen = (name: string) => (from: Terminal): null => { called.add(name); tryAll(from); return null; };
    terminal.onProgressReport(seen("progress"));
    terminal.onProgramStatus(seen("status"));
    terminal.onSemanticPrompt(seen("prompt"));
    terminal.onResizeWindow(seen("window"));
    terminal.onUnknownSequence(seen("unknown"));
    terminal.onEnquiry(seen("enquiry"));
    terminal.onXtversion(seen("version"));
    terminal.onBell(tryAll);
    terminal.onTitleChanged(tryAll);
    terminal.onPtyWrite(tryAll);
    terminal.onSize((from) => { tryAll(from); return null; });
    terminal.onPwdChanged(tryAll);
    terminal.onColorScheme((from) => { tryAll(from); return null; });
    terminal.onDeviceAttributes((from) => { tryAll(from); return null; });
    terminal.onRenderHold(tryAll);
    terminal.onReset(tryAll);
    terminal.onDesktopNotification(tryAll);
    terminal.onClipboardWrite((from) => { tryAll(from); return true; });
    terminal.onClipboardRead((from) => { tryAll(from); return null; });
    terminal.vtWrite("\x1b]52;c;eA==\x07\x1b]5522;type=read;\x07\x1b]9;note\x07\x07\x1b]2;x\x07\x1b[6n\x1b[18t\x1b]7;x\x07\x1b[?996n\x1b[?2026h\x1bc"); // The reset ends the hold that began just before.
    const cut = results.length;
    terminal.onPtyWrite(null);
    terminal.vtWrite("\x1b[c");
    const second = results.length;
    terminal.vtWrite("\x1b]9;4;1;50\x07\x1b]7501;state=working\x07\x1b]133;A\x07\x1b[8;5;5t\x1b_Zx\x1b\\\x05\x1b[>q");
    terminal.onPtyWrite(() => {});
    terminal.paste({ mimes: ["text/plain"], read: () => { seen("paste")(terminal); return "x"; } });
    return `${[cut, second - cut, results.length - second].map((count) => count / changes(terminal).length).join()} times, ${[...called].join()}: ${[...new Set(results)].join()}`;
  },
  "what follows a terminal, in its callbacks": () => {
    const terminal = open("text"), results: string[] = [];
    const tracked = terminal.trackGridRef(ACTIVE), search = new Search(terminal), gesture = new SelectionGesture(terminal), other = open("other"), otherSearch = new Search(other);
    search.needle = "text";
    search.run();
    terminal.onBell(() => {
      results.push(...[
        () => tracked.set(ACTIVE), () => tracked.close(), () => { search.needle = "x"; }, () => search.feed(), () => search.tick(), () => search.run(), () => search.selectNext(), () => search.close(),
        () => gesture.press(terminal.gridRef(ACTIVE), { position: { x: 0, y: 0 } }), () => gesture.release(null), () => gesture.deepPress(), () => gesture.reset(), () => gesture.close(),
        () => search.matches(), () => tracked.snapshot()!.text, () => terminal.selectAll()!.text(), () => gesture.clickCount, () => { otherSearch.needle = "other"; otherSearch.run(); },
      ].map(attempt));
    });
    terminal.vtWrite("\x07");
    return `${results.join()}, then ${tracked.snapshot()!.text}${other.text().length}${otherSearch.totalMatches}`;
  },
  "stale selections": () => {
    const terminal = open("some text"), selection = terminal.selectWord(terminal.gridRef(ACTIVE))!, ref = selection.start;
    const formatter = new Formatter(terminal), gesture = new SelectionGesture(terminal);
    formatter.selection = selection;
    terminal.vtWrite("more");
    return [
      ...uses(selection), () => formatter.format(), () => { formatter.selection = selection; }, () => { terminal.selection = selection; }, () => terminal.selectAll()!.equals(selection),
      () => terminal.selectWord(ref), () => terminal.selectLine(ref), () => terminal.selectOutput(ref), () => terminal.selectWordBetween(ref, ref), () => terminal.select(ref, ref), () => terminal.pointFromGridRef(ref, "active"),
      () => gesture.press(ref, { position: { x: 0, y: 0 } }), () => gesture.release(ref),
    ].map(attempt).join();
  },
  "selection set, and so stale": () => {
    const terminal = open("some text"), selection = terminal.selectAll()!;
    terminal.selection = selection;
    return [() => selection.text(), () => terminal.selection!.text()].map(attempt).join();
  },
  "selection in freed history": () => {
    const terminal = open();
    terminal.scrollbackMaxBytes = null;
    terminal.vtWrite("needle\r\n".repeat(5000));
    const formatter = new Formatter(terminal), search = new Search(terminal), gesture = new SelectionGesture(terminal), first: Point = { space: "screen", x: 0, y: 0 };
    const selection = terminal.selectWord(terminal.gridRef(first))!, tracked = terminal.trackGridRef(first);
    formatter.selection = selection;
    gesture.press(terminal.gridRef(first), { position: { x: 0, y: 0 } });
    search.needle = "needle";
    search.run();
    while (search.selectPrev()!.index !== 4999);
    const matches = search.matches();
    terminal.scrollbackMaxBytes = 0;
    terminal.vtWrite("needle\r\n".repeat(3000));
    const results = [...uses(selection), ...uses(matches.at(-1)!), () => formatter.format(), () => search.matches(), () => search.selectedMatch].map(attempt);
    const next = search.selectNext()!;
    return `${[...new Set(results)].join()}, ${next.selection.text()}, ${tracked.snapshot()?.text ?? "gone"}, ${gesture.anchor?.text ?? "gone"}, ${search.matches().every((match) => match.text() === "needle")}`;
  },
  "search in a screen that went away": () => {
    const terminal = open("needle"), search = new Search(terminal);
    search.needle = "needle";
    for (let i = 0; i < 200; i++) {
      terminal.vtWrite(`\x1b[?1049h\x1b[H${"needle\r\n".repeat(i % 7)}`);
      if (i % 2 === 0) search.run(); else search.feed();
      terminal.vtWrite(i % 3 === 0 ? "\x1bc needle" : "\x1b[?1049l");
      Bun.gc(i % 20 === 0);
      search.tick();
      search.selectNext();
      terminal.resize(5 + (i % 30), 2 + (i % 5));
      search.selectPrev();
    }
    search.run();
    return `${search.matches().every((match) => match.text().replace("\n", "") === "needle")}`;
  },
  "bad selections": () => {
    const terminal = open("some text"), other = open("other"), ref = terminal.gridRef(ACTIVE), foreign = other.gridRef(ACTIVE), selection = terminal.selectAll()!, wrong = (value: unknown) => value as never;
    const formatter = new Formatter(terminal);
    return [
      () => terminal.select(wrong(ACTIVE), ref), () => terminal.select(ref, wrong(null)), () => terminal.select(ref, foreign), () => terminal.select(ref, ref, wrong(1)), () => terminal.selectWord(foreign), () => terminal.selectWord(wrong({})),
      () => terminal.selectWord(ref, { boundaryCodepoints: wrong(5) }), () => terminal.selectLine(ref, { whitespace: wrong([]) }), () => terminal.selectLine(ref, { semanticPromptBoundary: wrong("yes") }), () => terminal.pointFromGridRef(foreign, "active"), () => terminal.pointFromGridRef(ref, wrong("nowhere")),
      () => { terminal.selection = wrong({}); }, () => { terminal.selection = other.selectAll(); }, () => { terminal.selection = wrong(undefined); }, () => { formatter.selection = other.selectAll(); }, () => { formatter.selection = wrong(5); },
      () => selection.adjust(wrong("sideways")), () => selection.toOrdered(wrong("backward")), () => selection.contains(wrong(null)), () => selection.equals(other.selectAll()!), () => selection.equals(wrong({})), () => terminal.trackGridRef({ space: "active", x: 0, y: 99 }),
    ].map(attempt).join();
  },
  "bad events": () => {
    const keys = new key.Encoder(), pointer = new mouse.Encoder(), wrong = (value: unknown) => value as never, position = { x: 0, y: 0 };
    const size = { screenWidth: 10, screenHeight: 10, cellWidth: 1, cellHeight: 1 };
    return [
      () => keys.encode(wrong(null)), () => keys.encode({ key: wrong("A") }), () => keys.encode({ key: wrong("toString") }), () => keys.encode({ action: wrong("hold") }), () => keys.encode({ mods: 1024 }), () => keys.encode({ consumedMods: -1 }), () => keys.encode({ composing: wrong(1) }),
      () => keys.encode({ utf8: wrong(5) }), () => keys.encode({ utf8: "\x03" }), () => keys.encode({ utf8: "a\x7f" }), () => keys.encode({ unshiftedCodepoint: 0x110000 }), () => keys.encode({ win32: wrong(5) }), () => keys.encode({ win32: { virtualKey: 256 } }), () => keys.encode({ win32: { unicodeChar: 65536 } }),
      () => keys.setKittyFlags(32), () => keys.setMacosOptionAsAlt(wrong("both")), () => keys.setWin32Input(wrong(1)), () => keys.setCursorKeyApplication(wrong(undefined)), () => keys.setOptionsFromTerminal(wrong({})),
      () => pointer.encode(wrong({})), () => pointer.encode({ position: { x: NaN, y: 0 } }), () => pointer.encode({ position: { x: 1e9, y: 0 } }), () => pointer.encode({ position: { x: 0, y: -Infinity } }), () => pointer.encode({ position, button: wrong("first") }), () => pointer.encode({ position, action: wrong("click") }), () => pointer.encode({ position, mods: 0.5 }),
      () => pointer.setSize(wrong(null)), () => pointer.setSize({ ...size, cellWidth: 0 }), () => pointer.setSize({ ...size, screenHeight: 100_000 }), () => pointer.setSize({ ...size, paddingLeft: -1 }), () => pointer.setFormat(wrong("text")), () => pointer.setTrackingMode(wrong(3)), () => pointer.setTrackLastCell(wrong(null)), () => pointer.setAnyButtonPressed(wrong("")),
      () => focus.encode(wrong("maybe")), () => paste.encode(wrong(5), true), () => paste.encode("x", wrong(undefined)), () => paste.isSafe(wrong(null)),
    ].map(attempt).join();
  },
  "bad gestures": () => {
    const terminal = open("text"), gesture = new SelectionGesture(terminal), wrong = (value: unknown) => value as never, position = { x: 0, y: 0 }, geometry = { columns: 20, cellWidth: 10, screenHeight: 40 };
    const ref = terminal.gridRef(ACTIVE), foreign = open("x").gridRef(ACTIVE);
    return [
      () => gesture.press(ref, wrong(undefined)), () => gesture.press(ref, wrong({})), () => gesture.press(wrong(null), { position }), () => gesture.press(foreign, { position }), () => gesture.press(ref, { position: { x: NaN, y: 0 } }), () => gesture.press(ref, { position, time: -1 }), () => gesture.press(ref, { position, time: Infinity }),
      () => gesture.press(ref, { position, repeatDistance: wrong("1") }), () => gesture.press(ref, { position, behaviors: wrong(["word"]) }), () => gesture.press(ref, { position, behaviors: wrong(["a", "b", "c"]) }), () => gesture.press(ref, { position, boundaryCodepoints: wrong(1) }),
      () => gesture.drag(ref, wrong({ position })), () => gesture.drag(ref, { position, geometry: { ...geometry, columns: 0 } }), () => gesture.drag(ref, { position, geometry: { ...geometry, cellWidth: 0 } }), () => gesture.drag(ref, { position, geometry, rectangle: wrong(1) }), () => gesture.autoscrollTick(wrong(null), { position, geometry }), () => gesture.autoscrollTick({ x: 0, y: -1 }, { position, geometry }), () => gesture.release(wrong({})),
      // After good ones, whose cells the native events must not fall back to.
      () => { gesture.press(ref, { position }); gesture.press(wrong(undefined), { position }); }, () => { gesture.drag(ref, { position, geometry }); gesture.drag(wrong(undefined), { position, geometry }); }, () => { gesture.release(ref); gesture.release(wrong(undefined)); },
    ].map(attempt).join();
  },
  "other objects after close": () => {
    const terminal = open("text"), keys = new key.Encoder(), pointer = new mouse.Encoder(), tracked = terminal.trackGridRef(ACTIVE), search = new Search(terminal), gesture = new SelectionGesture(terminal);
    const all = [keys, pointer, tracked, search, gesture];
    const closing = [...all, ...all].map((object) => attempt(() => object.close()));
    return [...new Set(closing), ...[
      () => keys.encode({}), () => keys.setOptionsFromTerminal(terminal), () => keys.setKittyFlags(0), () => pointer.encode({ position: { x: 0, y: 0 } }), () => pointer.reset(), () => pointer.setFormat("sgr"), () => pointer.setOptionsFromTerminal(terminal),
      () => tracked.hasValue, () => tracked.snapshot(), () => tracked.point("active"), () => tracked.set(ACTIVE),
      () => { search.needle = "x"; }, () => search.feed(), () => search.tick(), () => search.run(), () => search.status, () => search.totalMatches, () => search.selectNext(), () => search.selectedMatch, () => search.matches(), () => { search.scroll = "none"; },
      () => gesture.release(null), () => gesture.deepPress(), () => gesture.reset(), () => gesture.clickCount, () => gesture.anchor,
    ].map(attempt)].join();
  },
  "helpers after close": () => {
    const parser = new osc.Parser();
    parser.unknownMaxBytes = 10;
    parser.nextBytes("7400;unfinished");
    const closing = [attempt(() => parser.close()), attempt(() => parser.close()), attempt(() => parser[Symbol.dispose]())];
    return [...closing, ...[
      () => parser.nextByte(1), () => parser.nextBytes("x"), () => parser.nextBytes(""), () => parser.end(7), () => parser.reset(), () => parser.unknownMaxBytes, () => { parser.unknownMaxBytes = 1; },
    ].map(attempt)].join();
  },
  "values that close a parser while they are read": () => {
    const closing = (use: (parser: osc.Parser, bytes: Uint8Array) => void): string => {
      const parser = new osc.Parser(), bytes = new Uint8Array(4);
      Object.defineProperty(bytes, "length", { get: () => { parser.close(); return 1e9; } });
      Object.defineProperty(bytes, Symbol.iterator, { value: function* () { parser.close(); yield 1; } });
      use(parser, bytes);
      return attempt(() => parser.end(7));
    };
    return [
      closing((parser, bytes) => parser.nextBytes(bytes)), // Which runs neither of these.
      closing((parser, bytes) => { attempt(() => parser.nextBytes(new Proxy(bytes, {}))); }),
    ].join();
  },
  "bad values for helpers": () => {
    const wrong = (value: unknown) => value as never, parser = new osc.Parser(), sequence = new sgr.Parser();
    return [
      () => parser.nextByte(256), () => parser.nextByte(-1), () => parser.nextByte(wrong("x")), () => parser.nextBytes(wrong(null)), () => parser.nextBytes(wrong([1])), () => parser.end(wrong(undefined)), () => parser.end(300),
      () => { parser.unknownMaxBytes = -1; }, () => { parser.unknownMaxBytes = wrong("1"); }, () => { parser.unknownMaxBytes = Infinity; },
      () => sequence.setParams(wrong(null)), () => sequence.setParams(wrong(5)), () => sequence.setParams([65_536]), () => sequence.setParams([1.5]), () => sequence.setParams(wrong(["1"])), () => sequence.setParams([1], "x"), () => sequence.setParams([1], ";;"),
      () => sequence.setParams([1], wrong(5)), () => sequence.setParams("1", ";"), () => sequence.setParams("1 2"), () => sequence.setParams(":1"),
      () => unicode.codepointWidth(-1), () => unicode.codepointWidth(0x110000), () => unicode.codepointWidth(wrong("a")), () => unicode.graphemeWidth(wrong(undefined)), () => unicode.graphemeWidth("a", 2), () => unicode.graphemeWidth("a", -1), () => [...unicode.graphemes(wrong(5))],
      () => color.parse(wrong(undefined)), () => color.parse("nope"), () => color.parseX11Color("#fff"), () => color.parsePaletteEntry("256=#fff"), () => color.luminance(wrong(null)), () => color.luminance({ r: 256, g: 0, b: 0 }), () => color.perceivedLuminance(wrong({ r: 0 })), () => color.contrast(COLOR, wrong("#fff")),
      () => color.generatePalette(wrong(null), COLOR), () => color.generatePalette(COLOR, wrong(undefined)), () => color.generatePalette(COLOR, COLOR, wrong(null)), () => color.generatePalette(COLOR, COLOR, { base: [] }), () => color.generatePalette(COLOR, COLOR, { base: wrong(null) }), () => color.generatePalette(COLOR, COLOR, { base: Array(255).fill(COLOR) }),
      () => color.generatePalette(COLOR, COLOR, { skip: [256] }), () => color.generatePalette(COLOR, COLOR, { skip: wrong(5) }), () => color.generatePalette(COLOR, COLOR, { harmonious: wrong(1) }), () => buildInfo.isSupported(wrong("everything")), () => buildInfo.isSupported(wrong(undefined)),
    ].map(attempt).join();
  },
  "colors that a library is built without": () => {
    const library = native() as { symbols: Library["symbols"] };
    library.symbols = { ...library.symbols, ghostty_build_info: ((_: number, out: Uint8Array) => { out[0] = 0; return 0; }) as Library["symbols"]["ghostty_build_info"] };
    return [() => color.defaultPalette(), () => color.generatePalette(COLOR, COLOR), () => color.x11ColorNames(), () => color.luminance(COLOR), () => color.contrast(COLOR, COLOR)].map(attempt).join();
  },
  "helpers in every callback": () => {
    const terminal = open(), parser = new osc.Parser(), sequence = new sgr.Parser(), results: string[] = [];
    const tryAll = (): void => {
      parser.nextBytes("2;inside");
      const command = parser.end(7), [first] = sequence.setParams("38;5;9");
      results.push(JSON.stringify([command, first, unicode.graphemeWidth("\u4f60"), color.parse("red"), color.generatePalette(COLOR, COLOR).length, color.contrast(COLOR, COLOR), buildInfo.versionString()]));
    };
    terminal.onBell(tryAll);
    terminal.onTitleChanged(tryAll);
    terminal.onPtyWrite(tryAll);
    terminal.onSize(() => { tryAll(); return null; });
    terminal.onClipboardWrite(() => { tryAll(); return true; });
    terminal.vtWrite("\x07\x1b]2;x\x07\x1b[6n\x1b[18t\x1b]52;c;eA==\x07\x1b[1mend");
    return `${results.length} times ${[...new Set(results)].join()}, then ${firstLine(terminal)}`;
  },
  "events that close things while they are read": () => {
    const position = { x: 0, y: 0 }, closing = (use: (terminal: Terminal, encoder: key.Encoder, pointer: mouse.Encoder) => unknown): string => {
      const terminal = open("text"), encoder = new key.Encoder(), pointer = new mouse.Encoder();
      pointer.setTrackingMode("any");
      return attempt(() => use(terminal, encoder, pointer));
    };
    return [
      closing((_, encoder) => encoder.encode({ get utf8() { encoder.close(); return "x"; } })),
      closing((_, __, pointer) => pointer.encode({ position: { x: 0, get y() { pointer.close(); return 0; } } })),
      closing((terminal) => terminal.select(terminal.gridRef(ACTIVE), terminal.gridRef(ACTIVE)).contains({ space: "active", x: 0, get y() { terminal.close(); return 0; } })),
      closing((terminal) => terminal.selectWord(terminal.gridRef(ACTIVE), { get boundaryCodepoints() { terminal.close(); return "x"; } })),
      closing((terminal) => new SelectionGesture(terminal).press(terminal.gridRef(ACTIVE), { position, get time() { terminal.close(); return 0; } })),
      closing((terminal) => terminal.trackGridRef({ space: "active", x: 0, get y() { terminal.close(); return 0; } })),
      closing((terminal) => { terminal.onPtyWrite(() => {}); return terminal.paste("x", { get allowUnsafe() { terminal.close(); return true; } }); }),
      closing((terminal) => { terminal.onPtyWrite(() => {}); return terminal.paste({ get mimes() { terminal.close(); return ["text/plain"]; }, read: () => "x" }); }),
      closing((terminal) => terminal.vtWriteUntil(Object.defineProperty(new Uint8Array(4), "length", { get: () => { terminal.close(); return 4; } }), Boundary.GROUND)),
    ].join();
  },
  "an event from inside another": () => {
    // Every encoder fills in the same native event, so one used while another is being read must not mix with it.
    const encoder = new key.Encoder(), inner = new key.Encoder();
    let between = "";
    const outer = encoder.encode({ key: "KeyA", utf8: "a", get mods() { between = new TextDecoder().decode(inner.encode({ key: "ArrowUp" })); return 0; } });
    encoder.setWin32Input(true);
    const win32 = encoder.encode({ key: "KeyA", utf8: "a", win32: { get virtualKey() { inner.encode({ key: "KeyZ", win32: { unicodeChar: 122 } }); return 65; } } });
    return `${between.slice(1)} ${new TextDecoder().decode(outer)} ${new TextDecoder().decode(win32).slice(1)}`;
  },
  "stale references": () => {
    const terminal = open("text"), ref = terminal.gridRef(ACTIVE);
    terminal.vtWrite("more");
    const stale = parts(ref).map(attempt), last = terminal.gridRef(ACTIVE);
    terminal.close();
    return [...stale, attempt(() => last.cell)].join();
  },
  "reference to freed history": () => {
    const terminal = open();
    terminal.scrollbackMaxBytes = null;
    terminal.vtWrite("\x1b[1mline\r\n".repeat(50_000));
    const ref = terminal.gridRef({ space: "screen", x: 0, y: 0 });
    terminal.scrollbackMaxBytes = 0;
    return `${[...new Set(parts(ref).map(attempt))].join()}, after the library freed its memory`;
  },
  "reference kept from one callback to the next": () => {
    const terminal = open("l"), results: string[] = [];
    let kept: GridRef | undefined;
    terminal.onBell((from) => {
      if (kept !== undefined) results.push(attempt(() => kept!.cell));
      kept = from.gridRef(ACTIVE);
      if (results.length === 0) results.push(kept.text);
    });
    terminal.vtWrite(`\x07${"line\r\n".repeat(1000)}\x07`);
    results.push(attempt(() => kept!.cell), attempt(() => terminal.gridRef(ACTIVE).cell));
    return results.join();
  },
  "bad points": () => {
    const terminal = open();
    const points: unknown[] = [
      null, undefined, 5, {}, { space: "active", x: 0 }, { space: "nowhere", x: 0, y: 0 }, { space: "active", x: -1, y: 0 }, { space: "active", x: 0.5, y: 0 },
      { space: "active", x: 65536, y: 0 }, { space: "active", x: 20, y: 0 }, { space: "active", x: 0, y: 2 }, { space: "screen", x: 0, y: 0xffffffff },
    ];
    return points.map((point) => attempt(() => terminal.gridRef(point as Point).cell)).join();
  },
  "bad scrolling": () => {
    const terminal = open();
    const all: unknown[] = [undefined, null, "up", {}, { delta: 0.5 }, { delta: Infinity }, { row: -1 }, { delta: 1, row: 1 }, { deltaPrompt: "1" }];
    return all.map((to) => attempt(() => terminal.scrollViewport(to as ScrollViewport))).join();
  },
  "bad values": () => {
    const terminal = open(), wrong = (value: unknown) => value as never;
    return [
      () => { terminal.scrollbackMaxBytes = -1; }, () => { terminal.scrollbackMaxBytes = wrong("5"); }, () => { terminal.scrollbackMaxLines = 1.5; }, () => { terminal.scrollbackMaxLines = wrong(undefined); },
      () => { terminal.title = wrong(5); }, () => { terminal.title = wrong(null); }, () => { terminal.pwd = wrong({}); },
      () => { terminal.defaultFgColor = wrong(undefined); }, () => { terminal.defaultFgColor = { r: 256, g: 0, b: 0 }; }, () => { terminal.defaultBgColor = { r: 0, g: -1, b: 0 }; }, () => { terminal.defaultCursorColor = wrong({ r: 0, g: 0 }); }, () => { terminal.defaultBgColor = wrong("#fff"); },
      () => { terminal.defaultColorPalette = []; }, () => { terminal.defaultColorPalette = Array(255).fill(COLOR); }, () => { terminal.defaultColorPalette = Array(256); }, () => { terminal.defaultColorPalette = wrong(null); },
      () => terminal.mode(wrong(undefined)), () => terminal.mode(wrong(70_000)), () => terminal.mode(wrong(4321)), () => terminal.setMode(wrong(4321), true), () => terminal.setMode(Mode.INSERT, wrong(1)), () => terminal.setDefaultMode(Mode.ALT_SCREEN, true),
      () => terminal.onPtyWrite(wrong("x")), () => terminal.onSize(wrong(5)),
      () => { terminal.continuationMaxBytes = -1; }, () => { terminal.continuationMaxBytes = wrong(null); }, () => { terminal.resizePullScrollback = wrong(1); }, () => terminal.onDesktopNotification(wrong({})),
      () => terminal.onClipboardRead(wrong(true)), () => terminal.onClipboardWrite(wrong(true)), () => { terminal.clipboardWriteMaxBytes = 0.5; }, () => { terminal.clipboardWriteMaxBytes = wrong(undefined); },
      () => terminal.vtWriteUntil(new Uint8Array(1), 0), () => terminal.vtWriteUntil(new Uint8Array(1), 1 << 20), () => terminal.vtWriteUntil(wrong("text"), 1), () => terminal.compress(wrong("some")), () => terminal.onEnquiry(wrong("x")), () => terminal.onProgressReport(wrong({})),
      () => { terminal.titleReport = wrong(1); }, () => { terminal.terminfoName = wrong(null); }, () => { terminal.unknownMaxBytes = -1; }, () => { terminal.unknownMaxBytes = wrong(null); }, () => { terminal.apcMaxBytes = 0.5; },
      () => { terminal.xtChecksumReport = wrong("on"); }, () => { terminal.xtChecksumExtension = -1; },
      () => terminal.paste(wrong(5)), () => terminal.paste("x", wrong(null)), () => terminal.paste("x", { location: wrong("nowhere") }), () => terminal.paste("x", { source: wrong("file") }), () => terminal.paste(wrong({ mimes: "text/plain", read: () => "x" })), () => terminal.paste(wrong({ mimes: ["text/plain"] })),
    ].map(attempt).join();
  },
  "bad answers to a size query": () => {
    const terminal = open();
    return [5, { rows: 1 }, { rows: 1, columns: 70_000, cellWidth: 1, cellHeight: 1 }, undefined].map((size) => {
      terminal.onSize(() => size as never);
      return attempt(() => terminal.vtWrite("\x1b[18t"));
    }).join();
  },
  "values that close the terminal while they are read": () => {
    const closing = (use: (terminal: Terminal, close: () => number) => unknown): string => {
      const terminal = open();
      return attempt(() => use(terminal, () => { terminal.close(); return 0; }));
    };
    return [
      closing((terminal, close) => terminal.gridRef({ space: "active", x: 0, get y() { return close(); } })),
      closing((terminal, close) => terminal.scrollViewport({ get delta() { return close(); } })),
      closing((terminal, close) => { terminal.defaultFgColor = { r: 0, g: 0, get b() { return close(); } }; }),
      closing((terminal, close) => { terminal.defaultColorPalette = Array(256).fill({ r: 0, g: 0, get b() { return close(); } }); }),
    ].join();
  },
  "formatter misuse": () => {
    const terminal = open("text"), closed = new Formatter(terminal), orphan = new Formatter(terminal), formatter = new Formatter(open());
    closed.close();
    const results = [() => closed.format(), () => { closed.emit = "vt"; }, () => { closed.extras = 0; }, () => closed.close()].map(attempt);
    terminal.close();
    results.push(attempt(() => orphan.format()));
    orphan.close();
    const wrong = [
      () => { formatter.emit = "toString" as never; }, () => { formatter.trim = 1 as never; }, () => { formatter.unwrap = null as never; },
      () => { formatter.extras = 4096; }, () => new Formatter({} as Terminal),
    ];
    return [...results, ...wrong.map(attempt)].join();
  },
  "snapshots after close": () => {
    const bytes = everyRecord(), closed = new snapshot.Decoder(bytes), decoded = new snapshot.Decoder(bytes), readied = new snapshot.Decoder(bytes), failed = new snapshot.Decoder(new Uint8Array(9));
    closed.close();
    decoded.decode();
    const loading = readied.ready(), orphan = new snapshot.Decoder(bytes).ready(), complete = new snapshot.Decoder(bytes).ready();
    attempt(() => failed.decode());
    while (complete.next() !== null);
    for (const { terminal } of [orphan, complete]) terminal.close();
    const results = [...[closed, decoded, readied, failed].flatMap(decoding), () => orphan.next(), () => complete.next()].map(attempt);
    loading.close();
    results.push(...[() => loading.next(), () => loading.sourceOffset].map(attempt));
    const closing = [closed, closed, decoded, readied, failed, loading, loading, orphan, orphan, complete].map((object) => attempt(() => object.close()));
    return `${results.length} ${[...new Set(results)].join()}, ${[...new Set(closing)].join()}, ${loading.terminal.activeScreen}`;
  },
  "loading in its own terminal's callbacks": () => {
    const loading = new snapshot.Decoder(everyRecord()).ready(), { terminal } = loading, results: string[] = [];
    terminal.onBell(() => { results.push(attempt(() => loading.next()), attempt(() => loading.sourceOffset)); });
    terminal.vtWrite("m\x07");
    terminal.onBell(() => { loading.close(); });
    results.push(attempt(() => loading.next()));
    terminal.vtWrite("\x07");
    results.push(attempt(() => loading.next()));
    return `${results.join()}, ${terminal.text().trim()}`;
  },
  "bad snapshot values": () => {
    const bytes = everyRecord(), decoder = new snapshot.Decoder(bytes), wrong = (value: unknown) => value as never, given = new Uint8Array(bytes), lying = new Uint8Array(4), long = new Uint8Array(4);
    structuredClone(given.buffer, { transfer: [given.buffer] });
    Object.defineProperty(lying, "length", { value: -1 });
    Object.defineProperty(long, "length", { value: 100_000 });
    return [
      ...[undefined, null, "text", {}, [1, 2], bytes.buffer, 5].flatMap((value) => [() => new snapshot.Decoder(wrong(value)), () => snapshot.readyLength(wrong(value))]),
      () => new snapshot.Decoder(lying).decode(), () => new snapshot.Decoder(long).decode(), () => new snapshot.Decoder(given).decode(), () => snapshot.readyLength(given), () => new snapshot.Decoder(new Uint8Array()).ready(),
      () => { decoder.maxContinuationBytes = -1; }, () => { decoder.maxContinuationBytes = 0.5; }, () => { decoder.maxContinuationBytes = wrong(null); }, () => { decoder.retainContinuation = wrong(1); }, () => { decoder.compressHistory = wrong("yes"); },
    ].map(attempt).join();
  },
  "damaged, cut off, and foreign snapshots": () => {
    const bytes = everyRecord(), results = new Map<string, number>();
    const count = (damaged: Uint8Array): void => {
      for (const whole of [true, false]) {
        const result = attempt(() => loadAndUse(damaged, whole));
        results.set(result, (results.get(result) ?? 0) + 1);
      }
    };
    for (let length = 0; length < bytes.length; length++) count(bytes.subarray(0, length));
    for (let at = 0; at < bytes.length; at++) {
      const damaged = bytes.slice();
      damaged[at]! ^= 1 << at % 8;
      count(damaged);
    }
    const below = random(1);
    for (let i = 0; i < 300; i++) count(Uint8Array.from({ length: below(400) }, () => below(256)));
    for (const text of ["\x1b[31mred\r\n", "GIF89a", "{}", "\x7fELF"]) count(new TextEncoder().encode(text.repeat(100)));
    const tried = 2 * (2 * bytes.length + 304);
    return `${bytes.length > 1000}, ${results.get("InvalidValue") === tried ? "all InvalidValue" : JSON.stringify([...results])}`;
  },
  "a snapshot changed while it is loaded": () => {
    const bytes = everyRecord(), decoder = new snapshot.Decoder(bytes);
    bytes.fill(255);
    const loading = decoder.ready();
    Bun.gc(true);
    while (loading.next() !== null) Bun.gc(true);
    use(loading.terminal);
    return "fine";
  },
  "a terminal changed in every way while it loads": () => {
    const rows = Array.from({ length: 6000 }, (_, i) => `\x1b[3${i % 8}mrow ${i} \x1b]8;;https://example.com/${i % 9}\x07link\x1b]8;;\x07\r\n`).join("");
    let pages = 0;
    for (let seed = 0; seed < 150; seed++) {
      const below = random(seed);
      using from = new Terminal(30, 6);
      from.scrollbackMaxBytes = null;
      from.vtWrite(rows);
      if (below(2)) from.vtWrite("\x1b[?1049hother");
      using loading = new snapshot.Decoder(from.encodeSnapshot()).ready();
      using to = loading.terminal;
      using search = new Search(to);
      search.needle = "row";
      do {
        [
          () => to.reset(), () => to.resize(1 + below(90), 1 + below(40)), () => to.vtWrite("\x1b[3J"), () => to.vtWrite("\x1b[?1049h"), () => to.vtWrite("\x1b[?1049l"), () => to.vtWrite("new\r\n".repeat(below(800))),
          () => { to.scrollbackMaxBytes = below(2) ? 0 : below(500_000); }, () => { to.scrollbackMaxLines = below(3000); }, () => { to.selection = to.selectAll(); }, () => to.scrollViewport("top"), () => search.run(), () => to.encodeSnapshot(), () => Bun.gc(true), () => to.text(),
        ][below(14)]!();
      } while (loading.next() !== null && ++pages);
      search.run();
      use(to);
    }
    return `${pages > 300}`;
  },
  "a second library or helper": () => [() => loadLibrary("/other.so"), () => loadLibrary(undefined, "/other.so"), () => loadLibrary(library, helper)].map(attempt).join(),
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
  "small array shrunk while it is written until a boundary": () => shrinkUntil(1000, (buffer) => buffer.resize(0)),
  "large array given away while it is written until a boundary": () => shrinkUntil(1_000_000, (buffer) => structuredClone(buffer, { transfer: [buffer] })),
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

/**
 * Makes sure that freed memory does not count as used any more. macOS 26 on arm64 keeps the last 64 blocks of more than 2 MB that were
 * freed, and counts them until it needs the room. So this frees more than that, which nobody wrote to. What was never freed still counts.
 */
function forgetFreedBlocks(): void {
  const raw = dlopen(library, { ghostty_alloc: { args: ["ptr", "usize"], returns: "ptr" }, ghostty_free: { args: ["ptr", "ptr", "usize"], returns: "void" } }).symbols;
  const size = 3 * 1024 * 1024, blocks = Array.from({ length: 100 }, () => raw.ghostty_alloc(null, size));
  for (const block of blocks) raw.ghostty_free(null, block, size);
}

const settle = async () => { for (let i = 0; i < 5; i++) { Bun.gc(true); await Bun.sleep(5); } };

/** Counts the calls to one of the library's free functions from here on. */
function countCalls(name: keyof Library["symbols"] & `${string}_free`): () => number {
  const library = native() as { symbols: Library["symbols"] };
  const { symbols } = library;
  let calls = 0;
  library.symbols = { ...symbols, [name]: (handle: Pointer, ...rest: unknown[]) => { calls++; (symbols[name] as (handle: Pointer, ...rest: unknown[]) => void)(handle, ...rest); } };
  return () => calls;
}

/** Resident memory after a warm-up, and after `count` more. */
async function memory(count: number, step: (i: number) => void | Promise<void>): Promise<string> {
  for (let i = 0; i < 500; i++) await step(i);
  await settle();
  const before = megabytes();
  for (let i = 0; i < count; i++) {
    await step(i);
    if (i % 100 === 99) await Bun.sleep(0); // Finalizers need the event loop.
  }
  await settle();
  return JSON.stringify({ before, after: megabytes() });
}

const longCases: Record<string, () => Promise<string>> = {
  "answers that come too late": async () => {
    const ends: ((terminal: Terminal) => unknown)[] = [(terminal) => terminal.close(), (terminal) => terminal.reset(), (terminal) => terminal.onClipboardRead(null), () => {}];
    const answers: string[] = [], secret = new Uint8Array(100_000).fill(65);
    for (let i = 0; i < 400; i++) {
      const terminal = open(), decide: ((reply: ClipboardReadReply | null) => void)[] = [];
      terminal.onPtyWrite((_, data) => { answers.push(`${i % 4}: ${data.length > 100_000}`); });
      terminal.onClipboardRead(() => new Promise((resolve) => { decide.push(resolve); }));
      terminal.vtWrite("\x1b]52;c;?\x07\x1b]5522;type=read;dGV4dC9wbGFpbg==\x07");
      ends[i % 4]!(terminal);
      Bun.gc(i % 50 === 0);
      for (const resolve of [...decide, ...decide]) resolve({ contents: [{ mime: "text/plain", data: secret }] });
      await Bun.sleep(0);
      terminal.close();
    }
    return `${answers.length}: ${[...new Set(answers)].join()}`;
  },
  "5000 clipboard questions": () => memory(5000, async (i) => {
    const text = `clipboard ${i} `.repeat(100), data = Buffer.from(text).toString("base64"), reply = { contents: [{ mime: "text/plain", data: text }], available: ["text/plain"] };
    const all = `\x1b]52;c;${data}\x07\x1b]52;c;?\x07\x1b]5522;type=read;Lg==\x07\x1b]5522;type=write\x07\x1b]5522;type=wdata:mime=dGV4dC9wbGFpbg==;${data}\x07\x1b]5522;type=wdata\x07`;
    using terminal = new Terminal(80, 24), closed = new Terminal(80, 24);
    const answers: Uint8Array[] = [];
    let written = 0, later = false;
    for (const each of [terminal, closed]) {
      each.onPtyWrite((_, data) => { answers.push(data); });
      each.onClipboardWrite((_, { contents }) => { written += contents[0]!.data.length; return later ? Promise.resolve(true) : true; });
      each.onClipboardRead(() => (later ? Promise.resolve(reply) : reply));
    }
    const check = (right: boolean): void => { if (!right) throw new Error("wrong result"); };
    terminal.vtWrite(all);
    check(answers.length === 3);
    later = true;
    terminal.vtWrite(all);
    closed.vtWrite(all);
    closed.close();
    check(answers.length === 3);
    await Bun.sleep(0);
    check(answers.length === 6 && written === 6 * text.length);
  }),
  "5000 of everything a program can tell": () => memory(5000, (i) => {
    using terminal = new Terminal(40, 10), state = new RenderState();
    let told = 0, sent = 0;
    const tell = (_: Terminal, what: object): void => { told += Object.keys(what).length > 0 ? 1 : 0; };
    terminal.unknownMaxBytes = 1000;
    terminal.continuationMaxBytes = 1000;
    terminal.terminfoName = `name-${i}`;
    state.overscan = { above: 3, below: 3 };
    terminal.onPtyWrite((_, data) => { sent += data.length; });
    terminal.onProgressReport(tell);
    terminal.onProgramStatus(tell);
    terminal.onSemanticPrompt(tell);
    terminal.onResizeWindow(tell);
    terminal.onUnknownSequence(tell);
    terminal.onEnquiry(() => `answer ${i}`);
    terminal.onXtversion(() => `version ${i}`);
    const output = new TextEncoder().encode(`${"text\r\n".repeat(20)}\x1b]9;4;1;50\x07\x1b]7501;state=working:id=${i}\x07\x1b]133;A;aid=${i}\x07\x1b[8;5;5t\x1b_Z${"x".repeat(500)}\x1b\\\x05\x1b[>q\x1b[?1;2`);
    const stop = terminal.vtWriteUntil(output, Boundary.OSC_START);
    terminal.vtWrite(output.subarray(stop!.consumed - 2)); // From the ESC ] again.
    const before = sent;
    const pasted = terminal.paste({ mimes: ["text/html", "text/plain"], read: () => "x".repeat(5000) });
    if (told !== 5 || before < 20 || sent - before !== 5000 || !pasted || terminal.continuation().length !== 6 || state.update(terminal).overscan.above !== 3) throw new Error(`wrong result: ${told} ${before} ${sent} ${terminal.continuation().length}`);
    terminal.compress("full");
    if (terminal.memoryUsage.primary.residentBytes === 0 || state.update(terminal).rows[0]!.id === 0n) throw new Error("wrong result");
  }),
  "forgotten with a question open": async () => {
    const freed = countCalls("ghostty_terminal_free");
    const result = await memory(3000, () => {
      const terminal = new Terminal(80, 24);
      terminal.onPtyWrite(() => terminal.cols);
      terminal.onClipboardRead(() => new Promise(() => terminal.cols)); // Which never comes.
      terminal.vtWrite("some text\x1b]52;c;?\x07");
    });
    return JSON.stringify({ ...JSON.parse(result), freed: freed() });
  },
  "forgotten decoders": async () => {
    const freed = countCalls("ghostty_snapshot_decoder_free"), terminals = countCalls("ghostty_terminal_free"), bytes = everyRecord();
    const result = await memory(3000, (i) => {
      const decoder = new snapshot.Decoder(bytes); // One in three is forgotten as it is.
      if (i % 3 === 1) decoder.ready().next();
      if (i % 3 === 2) {
        const loading = decoder.ready();
        while (loading.next() !== null);
      }
    });
    return JSON.stringify({ ...JSON.parse(result), freed: freed(), terminals: terminals() });
  },
  "5000 cycles": () => memory(5000, (i) => {
    using terminal = new Terminal(80, 24);
    using state = new RenderState();
    let rung = 0;
    terminal.onBell(() => rung++);
    terminal.onPtyWrite(() => {});
    terminal.vtWrite(`\x1b[6n\x1b[31mline ${i}\x07\r\n`.repeat(30));
    const seen = state.update(terminal);
    if (rung !== 30 || seen.rows[0]!.cell(0).text !== "l") throw new Error("wrong result");
    seen.clean();
    using formatter = new Formatter(terminal);
    terminal.scrollViewport("top");
    using keys = new key.Encoder();
    using search = new Search(terminal);
    using gesture = new SelectionGesture(terminal);
    using tracked = terminal.trackGridRef(ACTIVE);
    search.needle = "line";
    search.run();
    gesture.press(tracked.snapshot()!, { position: { x: 0, y: 0 } });
    terminal.selection = search.matches()[0]!;
    if (keys.encode({ key: "Enter" }).length !== 1 || search.totalMatches !== 30 || gesture.clickCount !== 1 || !terminal.paste("x") || terminal.selection.text() !== "line") throw new Error("wrong result");
    if (!formatter.format().startsWith("line") || terminal.gridRef(ACTIVE).cell.fgColor === null || terminal.vt() === "") throw new Error("wrong result");
  }),
  "50000 uses of the helpers": () => memory(50_000, (i) => {
    using parser = new osc.Parser();
    parser.unknownMaxBytes = 5000;
    parser.nextBytes(`7400;${"x".repeat(2000)}`);
    const unknown = parser.end(7);
    parser.nextBytes(`2;title ${i}`);
    const title = parser.end(0x5c);
    parser.nextBytes("7400;closed in the middle of this one".repeat(50));
    const found = [...new sgr.Parser().setParams("1;4:3;38;2;1;2;3;999")];
    if (unknown.kind !== "unknown" || unknown.content.length !== 2005 || title.kind !== "changeWindowTitle" || title.title !== `title ${i}` || found.length !== 4) throw new Error("wrong result");
    if ([...unicode.graphemes("e\u0301\u4f60\u{1f468}\u200d\u{1f469}")].length !== 3 || color.parse("#fff").r !== 255 || (i % 50 === 0 && color.x11ColorNames().length < 700)) throw new Error("wrong result");
    if (i % 10 === 0) color.generatePalette(COLOR, COLOR, { skip: [20] });
  }),
  "forgotten parsers": async () => {
    const freed = countCalls("ghostty_osc_free");
    const result = await memory(3000, () => {
      const parser = new osc.Parser();
      parser.unknownMaxBytes = 100_000;
      parser.nextBytes(`7400;${"x".repeat(5000)}`);
    });
    return JSON.stringify({ ...JSON.parse(result), freed: freed() });
  },
  "5000 snapshots": () => memory(5000, (i) => {
    using terminal = open(`\x1b[3${i % 8}mline ${i}\r\n`.repeat(30));
    const bytes = terminal.encodeSnapshot();
    using unused = new snapshot.Decoder(bytes), loading = new snapshot.Decoder(bytes).ready(), loaded = loading.terminal, whole = new snapshot.Decoder(bytes).decode();
    while (loading.next() !== null);
    if (unused.compressHistory || loaded.text() !== terminal.text() || whole.totalRows !== terminal.totalRows) throw new Error("wrong result");
  }),
  "5000 forgotten": async () => {
    const freed = countCalls("ghostty_terminal_free");
    const result = await memory(5000, () => {
      const terminal = new Terminal(80, 24), state = new RenderState();
      terminal.onBell(() => terminal.resize(1, 1)); // Refers to its own terminal.
      terminal.onEnquiry(() => `${terminal.cols}`);
      terminal.onUnknownSequence(() => terminal.reset());
      terminal.onPtyWrite(() => {});
      terminal.paste({ mimes: ["text/plain"], read: () => `${terminal.cols}` });
      terminal.vtWrite("some text\r\n".repeat(30));
      state.update(terminal);
    });
    return JSON.stringify({ ...JSON.parse(result), freed: freed() });
  },
  "3000 forgotten formatters": async () => {
    const freed = countCalls("ghostty_formatter_free");
    const shared = open("shared");
    const result = await memory(3000, (i) => {
      const terminal = i % 2 === 0 ? shared : new Terminal(80, 24);
      if (new Formatter(terminal).format() === "never") throw new Error("wrong result");
    });
    return JSON.stringify({ ...JSON.parse(result), freed: freed() });
  },
  "forgotten input objects": async () => {
    const names = ["key_encoder", "mouse_encoder", "tracked_grid_ref", "search", "selection_gesture"] as const;
    const freed = names.map((name) => countCalls(`ghostty_${name}_free`)), terminals = countCalls("ghostty_terminal_free");
    const shared = open("shared");
    const result = await memory(3000, (i) => {
      const terminal = i % 2 === 0 ? shared : open("some text");
      terminal.trackGridRef(ACTIVE);
      const search = new Search(terminal), gesture = new SelectionGesture(terminal);
      search.needle = "text";
      search.run();
      gesture.press(terminal.gridRef(ACTIVE), { position: { x: 0, y: 0 } });
      if (new key.Encoder().setOptionsFromTerminal(terminal).encode({ key: "Enter" })[0] !== 13 || new mouse.Encoder().encode({ position: { x: 0, y: 0 } }).length !== 0) throw new Error("wrong result");
    });
    if (shared.selectAll()!.text() !== "shared") throw new Error("wrong result");
    return JSON.stringify({ ...JSON.parse(result), freed: freed.map((count) => count()), terminals: terminals() });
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

const image = (keys: string, data: Uint8Array | string = ""): string => `\x1b_G${keys};${Buffer.from(data).toString("base64")}\x1b\\`;
function openForImages(): Terminal {
  const terminal = open();
  terminal.resize(20, 4, 10, 20);
  return terminal;
}
/** 2 by 2 pixels: red, green, blue, and white that is half clear. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4nGP4z8DwHwyBNAg0AABJSQl4KKDbdwAAAABJRU5ErkJggg==", "base64");
/** An image with two pictures that take turns. */
const PLAYING = image("a=T,f=32,s=1,v=1,i=1,z=-1", "abcd") + image("a=f,f=32,s=1,v=1,i=1,z=40", "efgh") + "\x1b_Ga=a,i=1,s=3,v=1,r=1,z=40\x1b\\";

function fromWorker(own: boolean): string {
  if (own) sys.setPngDecoder(() => ({ width: 1, height: 1, data: new Uint8Array(4) }));
  const terminal = openForImages();
  terminal.vtWrite(image("a=T,f=100,i=1", PNG));
  postMessage(terminal.kittyGraphics.image(1)?.data()!.length ?? 0);
  return "";
}

const imageCases: Record<string, () => string | Promise<string>> = {
  "bad image values": () => {
    const terminal = open(), { kittyGraphics } = terminal, decoder = new snapshot.Decoder(everyRecord()), wrong = (value: unknown) => value as never;
    return [
      ...[-1, 0.5, 2 ** 32, NaN, "1", null, undefined].map((id) => () => kittyGraphics.image(wrong(id))),
      ...[-1, NaN, Infinity, 2 ** 60, "1", null, 5n].map((now) => () => kittyGraphics.tickAnimation(wrong(now))),
      ...["aboveText", 5, null, ["nowhere"], [0], Array(1)].map((layers) => () => kittyGraphics.placements(wrong(layers))),
      ...[-1, 0.5, "5", null, undefined, 2 ** 60].flatMap((limit) => [() => { terminal.kittyImageStorageLimit = wrong(limit); }, () => { decoder.kittyImageStorageLimit = wrong(limit); }]),
      ...[-1, "5", undefined].map((limit) => () => { terminal.kittyApcMaxBytes = wrong(limit); }),
      ...["", "relative", "/a\0b", 5, undefined].map((folder) => () => { terminal.kittyImageTempFileDir = wrong(folder); }),
      () => { terminal.isKittyImageFromFileAllowed = wrong(1); }, () => { terminal.isKittyImageFromSharedMemAllowed = wrong("yes"); },
      ...[undefined, 5, {}, "stderr"].map((hook) => () => sys.setPngDecoder(wrong(hook))), ...[undefined, 5, {}, "stdout"].map((hook) => () => sys.setLogger(wrong(hook))),
      ...[undefined, null, "png", [1]].map((data) => () => sys.decodePng(wrong(data))),
    ].map(attempt).join();
  },
  "layers that close the terminal while they are read": () => {
    const terminal = openForImages(), { kittyGraphics } = terminal;
    terminal.vtWrite(PLAYING);
    return attempt(() => kittyGraphics.placements(new Proxy(["aboveText" as const], { get(of, key) { terminal.close(); return Reflect.get(of, key); } })));
  },
  "damaged commands and pictures": () => {
    const next = random(7), alphabet = "aftsvSOximIpqcrzPQUCdXYwhHV=,;0123456789-/+AZ\x1b\\\x9c\x18";
    let seen = 0;
    for (let round = 0; round < 60; round++) {
      const terminal = openForImages(), state = new RenderState();
      sys.setPngDecoder(round % 3 === 0 ? sys.decodePng : round % 3 === 1 ? () => ({ width: next(5), height: next(5), data: new Uint8Array(next(80)) }) : () => { throw new Error("no"); });
      for (let step = 0; step < 150; step++) {
        const parts = [PLAYING, image("a=T,f=100,i=2,U=1,c=2,r=2", PNG) + "\x1b[38;5;2m\u{10EEEE}\u0305\u0305\x1b[m", image(`a=T,f=32,s=${next(2 ** 32)},v=${next(2 ** 32)},i=3`, "x"), image(`a=p,i=${next(4)},c=${next(2 ** 32)},r=${next(2 ** 32)},X=${next(2 ** 32)},w=${next(2 ** 32)},x=${next(2 ** 32)},H=${next(2 ** 32) - 2 ** 31},P=1`), image("a=T,f=32,s=1,v=1,o=z,i=4", PNG)];
        const bytes = Buffer.from(parts[next(parts.length)]!);
        for (let hits = next(4); hits > 0; hits--) bytes[next(bytes.length)] = next(3) === 0 ? next(256) : alphabet.charCodeAt(next(alphabet.length));
        terminal.vtWrite(bytes);
        if (next(9) === 0) terminal.resize(1 + next(30), 1 + next(9), next(3) === 0 ? next(2 ** 32) : next(20), next(20));
        const { imagePlacements } = state.update(terminal);
        terminal.kittyGraphics.tickAnimation(step * 30);
        for (const { imageId } of [...imagePlacements, ...terminal.kittyGraphics.placements()]) seen += terminal.kittyGraphics.image(imageId)?.rgba()?.length ?? 0;
        terminal.kittyGraphics.placements().forEach(({ rect }) => rect?.text());
      }
      if (round % 4 === 0) loadAndUse(terminal.encodeSnapshot(), round % 8 === 0);
      state.close();
      terminal.close();
    }
    return seen > 1000 ? "fine" : `only ${seen} bytes seen`;
  },
  "bombs": () => {
    const terminal = openForImages(), zeros = deflateSync(new Uint8Array(200_000_000));
    sys.setPngDecoder(sys.decodePng);
    Bun.gc(true);
    const before = megabytes(), send = (keys: string, data: Uint8Array): void => {
      const text = Buffer.from(data).toString("base64");
      for (let at = 0; at < text.length; at += 4096) terminal.vtWrite(`\x1b_G${at === 0 ? `${keys},` : ""}m=${at + 4096 < text.length ? 1 : 0};${text.slice(at, at + 4096)}\x1b\\`);
    };
    for (let i = 0; i < 5; i++) {
      send("a=T,f=32,s=1,v=1,i=1,o=z", zeros);
      send("a=T,f=100,i=1,o=z", zeros);
      send("a=T,f=32,s=10000,v=10000,i=1", new Uint8Array(100));
    }
    const small = new Uint8Array(400 * 400 * 4);
    for (let id = 1; id < 300; id++) send(`a=T,f=32,s=400,v=400,i=${id}`, small);
    const kept = Array.from({ length: 300 }, (_, id) => terminal.kittyGraphics.image(id)).filter((one) => one !== null);
    Bun.gc(true);
    forgetFreedBlocks();
    return `${kept.length} kept, ${megabytes() - before < 120 ? "little memory" : `${megabytes() - before} MB`}`;
  },
  "messages on stderr": () => {
    const terminal = openForImages(), wrong = image("a=T,f=100,i=1", PNG.subarray(0, 40));
    sys.setPngDecoder(sys.decodePng);
    sys.setLogger("stderr");
    terminal.vtWrite(wrong);
    sys.setLogger(null);
    terminal.vtWrite(wrong);
    return "done";
  },
  "a logger that throws": async () => {
    const errors: string[] = [], texts: string[] = [];
    process.on("uncaughtException", (error) => { errors.push(error.message); });
    sys.setLogger((_, __, text) => { texts.push(text); throw new Error("mine"); });
    open().vtWrite(image("a=T,f=32,s=5,v=5,i=1", "x"));
    await Bun.sleep(5);
    return `${errors.join()} after ${texts.length}`;
  },
  "5000 terminals with images": () => memory(5000, (i) => {
    sys.setPngDecoder(sys.decodePng);
    sys.setLogger(i % 2 === 0 ? () => {} : null);
    using terminal = openForImages(), state = new RenderState();
    terminal.vtWrite(PLAYING + image("a=T,f=100,i=2", PNG) + image("a=T,f=24,s=60,v=60,i=3", new Uint8Array(10_800)) + image("a=T,f=100,i=4", PNG.subarray(0, 50)));
    const { imagePlacements } = state.update(terminal), { kittyGraphics } = terminal, bytes = imagePlacements.map(({ imageId }) => kittyGraphics.image(imageId)!.rgba()!.length);
    kittyGraphics.tickAnimation(i);
    if (bytes.join() !== "4,16,14400" || kittyGraphics.tickAnimation(i + 50) === null || kittyGraphics.image(1)!.data()![0] !== 101 || kittyGraphics.placements(["belowText"]).length !== 1) throw new Error(`wrong result ${bytes.join()}`);
    using loaded = new snapshot.Decoder(terminal.encodeSnapshot()).decode();
    if (loaded.kittyGraphics.image(3)!.data()!.length !== 10_800) throw new Error("wrong result");
  }),
  // This file again, as a worker. What it sends back comes before what this thread does after it.
  "workers": async () => {
    const seen: string[] = [], pictures = (): number => {
      const terminal = openForImages();
      terminal.vtWrite(image("a=T,f=100,i=1", PNG));
      return terminal.kittyGraphics.image(1)?.data()!.length ?? 0;
    };
    sys.setPngDecoder(sys.decodePng);
    sys.setLogger((_, scope) => { seen.push(scope); });
    for (const own of ["without", "with"]) {
      const worker = new Worker(import.meta.url, { argv: [library, helper, `worker ${own} a decoder`] });
      const answer = await new Promise((resolve) => { worker.onmessage = ({ data }) => resolve(data); worker.onerror = ({ message }) => resolve(message); });
      seen.push(`${own}: ${answer} there, ${pictures()} here`);
      await worker.terminate();
    }
    seen.push(`${pictures()} after both ended`);
    return seen.join("; ");
  },
  "worker without a decoder": () => fromWorker(false),
  "worker with a decoder": () => fromWorker(true),
  "forgotten images": async () => {
    const freed = countCalls("ghostty_terminal_free"), states = countCalls("ghostty_render_state_free");
    const result = await memory(3000, () => {
      const terminal = openForImages();
      terminal.vtWrite(PLAYING);
      if (new RenderState().update(terminal).imagePlacements.length !== 1 || terminal.kittyGraphics.image(1)!.data()!.length !== 4 || terminal.kittyGraphics.placements()[0]!.rect === null) throw new Error("wrong result");
    });
    return JSON.stringify({ ...JSON.parse(result), freed: freed(), states: states() });
  },
};

loadLibrary(library, helper);
const result = await (cases[name] ?? longCases[name] ?? imageCases[name])!();
if (Bun.isMainThread) console.log(result);
