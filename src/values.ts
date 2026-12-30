// Reads and writes the values that ghostty_terminal_get and ghostty_terminal_set take by address.
import type { Pointer } from "bun:ffi";
import type { Rgb } from "./cell.ts";
import { check, checkInteger, GhosttyError } from "./error.ts";
import { ColorRgb, Result, String as NativeString, TerminalData, TerminalOption } from "./generated.ts";
import { native } from "./library.ts";
import { copyBytes, decode, nativeString } from "./text.ts";

type Name<T> = Exclude<keyof T, "INVALID"> & string;
export type DataName = Name<typeof TerminalData>;
export type OptionName = Name<typeof TerminalOption>;

export const PALETTE_LENGTH = 256;

// Scratch space, as long as a palette. Safe to share, because no get and no set runs a callback.
const bytes = new Uint8Array(new ArrayBuffer(PALETTE_LENGTH * ColorRgb.SIZE));
const shorts = new Uint16Array(bytes.buffer), ints = new Uint32Array(bytes.buffer), longs = new BigUint64Array(bytes.buffer);

/** Reads a value into the scratch space. Returns false when it is not set. */
function get(terminal: Pointer, name: DataName): boolean {
  const result = native().symbols.ghostty_terminal_get(terminal, TerminalData[name], bytes);
  if (result === Result.NO_VALUE) return false;
  check(result, name);
  return true;
}

/** Reads a value of any size into `into`. */
export const read = (terminal: Pointer, name: DataName, into: Uint8Array): void => check(native().symbols.ghostty_terminal_get(terminal, TerminalData[name], into), name);

/** Whether it is set. For values that fit the scratch space. */
export const hasValue = (terminal: Pointer, name: DataName): boolean => get(terminal, name);
export const getFlag = (terminal: Pointer, name: DataName): boolean => get(terminal, name) && bytes[0] !== 0;
export const getU8 = (terminal: Pointer, name: DataName): number => (get(terminal, name) ? bytes[0]! : 0);
export const getU16 = (terminal: Pointer, name: DataName): number => (get(terminal, name) ? shorts[0]! : 0);
export const getU32 = (terminal: Pointer, name: DataName): number => (get(terminal, name) ? ints[0]! : 0);
export const getSize = (terminal: Pointer, name: DataName): number | null => (get(terminal, name) ? Number(longs[0]) : null);

/** Several sizes that are read together. */
export function getSizes(terminal: Pointer, name: DataName, count: number): number[] {
  get(terminal, name);
  return Array.from(longs.subarray(0, count), Number);
}

export function getString(terminal: Pointer, name: DataName): string {
  if (!get(terminal, name)) return "";
  return decode(copyBytes(Number(longs[NativeString.ptr / 8]) as Pointer, Number(longs[NativeString.len / 8])));
}

const colorAt = (at: number): Rgb => ({ r: bytes[at + ColorRgb.r]!, g: bytes[at + ColorRgb.g]!, b: bytes[at + ColorRgb.b]! });

export const getColor = (terminal: Pointer, name: DataName): Rgb | null => (get(terminal, name) ? colorAt(0) : null);

/** The 256 colors as the library packs them. Good until the next call here. */
export function getPaletteBytes(terminal: Pointer, name: "COLOR_PALETTE" | "COLOR_PALETTE_DEFAULT"): Uint8Array {
  get(terminal, name);
  return bytes;
}

export function getPalette(terminal: Pointer, name: "COLOR_PALETTE" | "COLOR_PALETTE_DEFAULT"): Rgb[] {
  get(terminal, name);
  return Array.from({ length: PALETTE_LENGTH }, (_, i) => colorAt(i * ColorRgb.SIZE));
}

/** `value` is the address of the new value, or `null` for the option's default. */
export function set(terminal: Pointer, name: OptionName, value: NodeJS.TypedArray | Pointer | null): void {
  check(native().symbols.ghostty_terminal_set(terminal, TerminalOption[name], value), name);
}

// These turn a value into what `set` takes. Do that before asking for the terminal's handle: reading a caller's
// object can run the caller's code, and that may close the terminal.

export function packString(value: string, name: string): BigUint64Array {
  if (typeof value !== "string") throw new GhosttyError("InvalidValue", `${name} must be a string`);
  return nativeString(value);
}

/** An int, or a bool, which takes the first byte. */
export function packInt(value: number): Uint32Array {
  const packed = new Uint32Array(new ArrayBuffer(4));
  packed[0] = value;
  return packed;
}

/** `null` is no limit. */
export function packLimit(value: number | null, name: string): BigUint64Array {
  const packed = new BigUint64Array(new ArrayBuffer(8));
  packed[0] = value === null ? 0xffff_ffff_ffff_ffffn : BigInt(checkInteger(value, 0, Number.MAX_SAFE_INTEGER, name));
  return packed;
}

export function packColors(colors: readonly Rgb[], name: string): Uint8Array {
  const packed = new Uint8Array(new ArrayBuffer(colors.length * ColorRgb.SIZE));
  for (let i = 0; i < packed.length; i += ColorRgb.SIZE) {
    const color = colors[i / ColorRgb.SIZE];
    if (typeof color !== "object" || color === null) throw new GhosttyError("InvalidValue", `${name} takes colors like { r: 255, g: 128, b: 0 }`);
    const { r, g, b } = color;
    packed[i + ColorRgb.r] = checkInteger(r, 0, 255, `${name} r`);
    packed[i + ColorRgb.g] = checkInteger(g, 0, 255, `${name} g`);
    packed[i + ColorRgb.b] = checkInteger(b, 0, 255, `${name} b`);
  }
  return packed;
}

export function packPalette(colors: readonly Rgb[], name = "defaultColorPalette"): Uint8Array {
  if (!Array.isArray(colors) || colors.length !== PALETTE_LENGTH) throw new GhosttyError("InvalidValue", `a palette is an array of ${PALETTE_LENGTH} colors`);
  const packed = packColors(colors as readonly Rgb[], name);
  if (packed.length !== PALETTE_LENGTH * ColorRgb.SIZE) throw new GhosttyError("InvalidValue", "the palette changed while it was read");
  return packed;
}

const modeConfig = new Uint16Array(new ArrayBuffer(4)); // GhosttyTerminalModeConfig: the mode, then its value.

export function getMode(terminal: Pointer, mode: number): boolean {
  check(native().symbols.ghostty_terminal_get(terminal, TerminalData.MODE, packMode(mode, false)), "mode");
  return modeConfig[1] !== 0;
}

export function packMode(mode: number, value: boolean): Uint16Array {
  if (typeof value !== "boolean") throw new GhosttyError("InvalidValue", "a mode is set to true or false");
  modeConfig[0] = checkInteger(mode, 0, 0xffff, "mode");
  modeConfig[1] = value ? 1 : 0;
  return modeConfig;
}
