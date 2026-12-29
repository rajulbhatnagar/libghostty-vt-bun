// Plays recordings of real programs, and makes up output of its own.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const RECORDINGS = ["shell", "less", "vim", "tmux"] as const;

export type Event = { readonly output: string } | { readonly cols: number; readonly rows: number };

/** An asciicast v2 file: its first size, then what happened. */
export function readRecording(name: (typeof RECORDINGS)[number]): { cols: number; rows: number; events: Event[] } {
  const [header, ...lines] = readFileSync(join(import.meta.dir, "recordings", `${name}.cast`), "utf8").trimEnd().split("\n");
  const { width, height } = JSON.parse(header!) as { width: number; height: number };
  const events = lines.map((line): Event => {
    const [, kind, data] = JSON.parse(line) as [number, "o" | "r", string];
    if (kind === "o") return { output: data };
    const [cols, rows] = data.split("x").map(Number) as [number, number];
    return { cols, rows };
  });
  return { cols: width, rows: height, events };
}

/** The same numbers for the same seed, each from 0 up to `below`. */
export function random(seed: number): (below: number) => number {
  let state = seed + 1;
  return (below) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5 | 0;
    const mixed = Math.imul(state ^ (state >>> 12), 0x297a2d39);
    return ((mixed ^ (mixed >>> 15)) >>> 0) % below;
  };
}

/** Output that no program would write: text of every kind, styles, colors, movement, erasing, scrolling, and modes, in any order. */
export function madeUpOutput(next: (below: number) => number, length: number): string {
  const one = (choices: readonly string[]): string => choices[next(choices.length)]!;
  const n = (below: number): number => next(below) + 1;
  const pieces: readonly (() => string)[] = [
    () => "abcdefghijklmnopqrstuvwxyz ".slice(next(20), 20 + next(7)),
    () => one(["\u4f60\u597d", "\u{1F600}", "e\u0301", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u2502\u2500", "\u{1F1E9}\u{1F1EA}", "\u0301"]),
    () => one(["\r\n", "\r\n", "\n", "\r", "\t", "\b"]),
    () => `\x1b[${one(["0", "1", "2", "3", "4", "5", "7", "8", "9", "53", "4:2", "4:3", "4:4", "4:5", "22", "24", "27"])}m`,
    () => `\x1b[${one(["3", "4", "9", "10"])}${next(8)}m`,
    () => `\x1b[${one(["38", "48", "58"])};5;${next(256)}m`,
    () => `\x1b[${one(["38", "48", "58"])};2;${next(256)};${next(256)};${next(256)}m`,
    () => `\x1b[${n(12)};${n(30)}H`,
    () => `\x1b[${n(5)}${one(["A", "B", "C", "D", "E", "F", "G"])}`,
    () => `\x1b[${next(3)}${one(["J", "K"])}`,
    () => `\x1b[${n(4)}${one(["@", "P", "X", "L", "M", "S", "T"])}`,
    () => `\x1b[${n(6)};${n(12)}r`,
    () => one(["\x1b7", "\x1b8", "\x1bM", "\x1bD", "\x1bE", "\x1bH", "\x1b[3g", "\x1b(0", "\x1b(B", "\x0e", "\x0f"]),
    () => `\x1b[?${one(["6", "7", "25", "45", "66", "1000", "1006", "2004", "2027"])}${one(["h", "l"])}`,
    () => `\x1b]8;;${one(["", "", "https://example.com/1", "https://example.com/2"])}\x1b\\`,
    () => `\x1b]4;${next(256)};rgb:${n(9)}${n(9)}/00/ff\x1b\\`,
    () => one(["\x1b]10;#123456\x07", "\x1b]11;#fedcba\x07", "\x1b]12;#ff0000\x07", "\x1b]110\x07"]),
    () => one(["\x1b[?1049h", "\x1b[?1049l", "\x1b[4h", "\x1b[4l", "\x1b[1\"q", "\x1b[0\"q", "\x1b[2 q", "\x1b[>1u"]),
  ];
  let output = "";
  for (let i = 0; i < length; i++) output += pieces[next(3) === 0 ? 0 : next(pieces.length)]!();
  return output;
}
