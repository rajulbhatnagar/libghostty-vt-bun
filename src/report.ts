// The answers a terminal gives about itself, without a terminal. With one, `onSize` and `onColorScheme` do this by themselves.
import { check, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native } from "./library.ts";
import type { Mode } from "./mode.ts";
import { names, type NameOf } from "./names.ts";
import type { ColorScheme, SizeReportSize } from "./terminal.ts";
import { readBytes } from "./text.ts";

/**
 * Which report about the size: `"mode2048"` is what a program gets on every change while `Mode.IN_BAND_RESIZE` is on. The
 * others answer `CSI 14 t` (the text area in pixels), `CSI 16 t` (a cell in pixels), `CSI 18 t` and `CSI 19 t` (rows and columns).
 */
export type SizeReport = "mode2048" | "csi14T" | "csi16T" | "csi18T" | "csi19T";
/** `"notRecognized"` is for a mode that the terminal does not have, and the permanent ones for a mode that cannot be changed. */
export type ModeState = NameOf<typeof c.ModeReportState>;

const SIZES = names<SizeReport>(c.SizeReportStyle), SCHEMES = names<ColorScheme>(c.ColorScheme), STATES = names<ModeState>(c.ModeReportState);
const length = new BigUint64Array(new ArrayBuffer(8));

/** The bytes from one of the library's encoders, which all end with the same three arguments. */
const encoded = (encode: (into: Uint8Array, room: number, written: BigUint64Array) => number): Uint8Array<ArrayBuffer> => readBytes((into) => {
  const result = encode(into, into.length, length);
  if (result !== c.Result.OUT_OF_SPACE) check(result, "encode");
  return Number(length[0]);
});

/** A GhosttySizeReportSize. `what` is where the size came from, for an error about it. */
export function packSize(size: SizeReportSize, what: string): Uint8Array {
  if (typeof size !== "object" || size === null) throw new GhosttyError("InvalidValue", what);
  const { rows, columns, cellWidth, cellHeight } = size, at = c.SizeReportSize;
  const packed = new Uint8Array(new ArrayBuffer(at.SIZE)), view = new DataView(packed.buffer);
  view.setUint16(at.rows, checkInteger(rows, 0, 0xffff, "rows"), true);
  view.setUint16(at.columns, checkInteger(columns, 0, 0xffff, "columns"), true);
  view.setUint32(at.cell_width, checkInteger(cellWidth, 0, 0xffffffff, "cellWidth"), true);
  view.setUint32(at.cell_height, checkInteger(cellHeight, 0, 0xffffffff, "cellHeight"), true);
  return packed;
}

export function encodeSize(report: SizeReport, size: SizeReportSize): Uint8Array<ArrayBuffer> {
  const number = SIZES.number(report, "report"), packed = packSize(size, "expected a size: { rows, columns, cellWidth, cellHeight }");
  return encoded((into, room, written) => native().symbols.ghostty_size_report_encode(number, packed, into, room, written));
}

/** Tells a program that your colors are now light or dark. Send it when they change while `terminal.mode(Mode.COLOR_SCHEME_REPORT)` is true. */
export function encodeColorScheme(scheme: ColorScheme): Uint8Array<ArrayBuffer> {
  const number = SCHEMES.number(scheme, "scheme");
  return encoded((into, room, written) => native().symbols.ghostty_color_scheme_report_encode(number, into, room, written));
}

/** The answer to a program that asks for a mode (DECRQM). A terminal gives it by itself. */
export function encodeMode(mode: Mode, state: ModeState): Uint8Array<ArrayBuffer> {
  checkInteger(mode, 0, 0xffff, "mode");
  const number = STATES.number(state, "state");
  return encoded((into, room, written) => native().symbols.ghostty_mode_report_encode(mode, number, into, room, written));
}
