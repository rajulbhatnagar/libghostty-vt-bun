// What a program tells the application around the terminal, copied out of the library while its callback runs.
import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { camel, type NameOf } from "./names.ts";
import { encode, readBytesAt, readStringAt } from "./text.ts";

/** How far a program is (OSC 9;4), for a bar on a tab or a window. */
export interface ProgressReport {
  /** `"remove"` takes the bar away. `"indeterminate"` is busy without a number. */
  readonly state: NameOf<typeof c.TerminalProgressState>;
  /** From 0 to 100, or `null` if the program gave none. */
  readonly progress: number | null;
}

/**
 * What a program says it is doing (OSC 7501), such as a build that is done or an agent that waits for an answer.
 *
 * The terminal does not keep these. Keep the newest for each `id` yourself: it replaces the one before entirely.
 */
export interface ProgramStatus {
  /** `"clear"` removes what was said for this `id` and for all below it, or everything if the `id` is empty. */
  readonly state: NameOf<typeof c.ProgramStatusState>;
  /** What the person has to do when `state` is `"blocked"`, otherwise `"none"`. */
  readonly kind: NameOf<typeof c.ProgramStatusKind>;
  /** From 0 to 100, or `null` if the program gave none. */
  readonly progress: number | null;
  /** Which of several things it does at once. Empty for the program itself. `"build/test"` is a part of `"build"`. */
  readonly id: string;
  /** A fixed name for the program, to choose an icon by. Empty if it gave none. */
  readonly app: string;
  /** A short name to show. This and the others can hold anything, also escape sequences. Take those out before you show it. */
  readonly title: string;
  readonly message: string;
}

/** One step of a command in a shell that marks them (OSC 133). Not every shell sends all of them, or in this order. */
export interface SemanticPromptEvent {
  /** The prompt begins, what the person types begins, the output begins, or the command is done. */
  readonly kind: Exclude<NameOf<typeof c.SemanticPromptKind>, "invalid">;
  /** Which prompt a `"promptStart"` begins. `"primary"` for every other kind. */
  readonly promptKind: NameOf<typeof c.SemanticPromptPromptKind>;
  /** Only with `"commandEnd"`, and `null` if the shell did not say. */
  readonly exitCode: number | null;
  /** The command line, only with `"outputStart"`. Empty if the shell did not say. */
  readonly command: string;
  /** What went wrong, only with `"commandEnd"`. Few shells say. */
  readonly error: string;
}

/** The size a program wants the window to have (`CSI 8 t`). `null` leaves that side as it is. */
export interface ResizeWindow {
  readonly kind: "grid";
  readonly rows: number | null;
  readonly columns: number | null;
}

/** A sequence that the library does not know. */
export type UnknownSequence = {
  /** What was between the start and the end of the sequence. Yours to keep. */
  readonly content: Uint8Array;
  /** It was longer than `unknownMaxBytes`, so this is only its beginning. */
  readonly truncated: boolean;
} & (
  | { readonly kind: "apc" }
  | {
    readonly kind: "osc";
    /** How it ended. An answer should end the same way. */
    readonly terminator: NameOf<typeof c.OscTerminator>;
  }
);

const viewAt = (address: Pointer, size: number): DataView => new DataView(toArrayBuffer(address, 0, size));

/** The names of an enum by number. A later version of the library can send a number that has none. */
function table<const T extends Readonly<Record<string, number>>>(numbers: T): ReadonlyMap<number, NameOf<T>> {
  return new Map(Object.entries(numbers).map(([name, number]) => [number, camel(name) as NameOf<T>]));
}
const PROGRESS_STATES = table(c.TerminalProgressState), STATUS_STATES = table(c.ProgramStatusState), STATUS_KINDS = table(c.ProgramStatusKind);
const PROMPT_EVENTS = table(c.SemanticPromptKind), PROMPT_KINDS = table(c.SemanticPromptPromptKind), TERMINATORS = table(c.OscTerminator);

// Each of these gives `null` for what this version of the bindings does not know. Then there is nothing to call.

export function readProgressReport(report: Pointer): ProgressReport | null {
  const at = c.TerminalProgressReport, view = viewAt(report, at.SIZE), state = PROGRESS_STATES.get(view.getInt32(at.state, true));
  return state === undefined ? null : { state, progress: percent(view.getInt8(at.progress)) };
}

export function readProgramStatus(status: Pointer): ProgramStatus | null {
  const at = c.TerminalProgramStatus, view = viewAt(status, at.SIZE), state = STATUS_STATES.get(view.getInt32(at.state, true));
  if (state === undefined) return null;
  return {
    state,
    kind: STATUS_KINDS.get(view.getInt32(at.kind, true)) ?? "none",
    progress: percent(view.getInt8(at.progress)),
    id: readStringAt(view, at.id),
    app: readStringAt(view, at.app),
    title: readStringAt(view, at.title),
    message: readStringAt(view, at.message),
  };
}

export function readSemanticPrompt(event: Pointer): SemanticPromptEvent | null {
  const at = c.TerminalSemanticPrompt, view = viewAt(event, at.SIZE), kind = PROMPT_EVENTS.get(view.getInt32(at.kind, true));
  if (kind === undefined || kind === "invalid") return null;
  return {
    kind,
    promptKind: PROMPT_KINDS.get(view.getInt32(at.prompt_kind, true)) ?? "primary",
    exitCode: view.getUint8(at.has_exit_code) === 0 ? null : view.getInt32(at.exit_code, true),
    command: readStringAt(view, at.command),
    error: readStringAt(view, at.error),
  };
}

export function readResizeWindow(request: Pointer): ResizeWindow | null {
  const at = c.TerminalResizeWindow, view = viewAt(request, at.SIZE), grid = at.value + c.TerminalResizeWindowValue.grid;
  if (view.getInt32(at.tag, true) !== c.TerminalResizeWindowTag.GRID) return null;
  return {
    kind: "grid",
    rows: view.getUint16(grid + c.TerminalResizeWindowGrid.rows, true) || null,
    columns: view.getUint16(grid + c.TerminalResizeWindowGrid.columns, true) || null,
  };
}

export function readUnknownSequence(sequence: Pointer): UnknownSequence | null {
  const { tag: tagAt, value, SIZE } = c.TerminalUnknownSequence, view = viewAt(sequence, SIZE), tag = view.getInt32(tagAt, true);
  if (tag === c.TerminalUnknownSequenceTag.APC) {
    const at = value + c.TerminalUnknownSequenceValue.apc, { content, truncated } = c.TerminalUnknownStringSequence;
    return { kind: "apc", content: readBytesAt(view, at + content), truncated: view.getUint8(at + truncated) !== 0 };
  }
  if (tag === c.TerminalUnknownSequenceTag.OSC) {
    const at = value + c.TerminalUnknownSequenceValue.osc, { content, truncated, terminator } = c.TerminalUnknownOscSequence;
    return { kind: "osc", content: readBytesAt(view, at + content), truncated: view.getUint8(at + truncated) !== 0, terminator: TERMINATORS.get(view.getInt32(at + terminator, true)) ?? "st" };
  }
  return null;
}

const percent = (progress: number): number | null => (progress < 0 ? null : progress);

// The library sends nothing, or its own name, for an answer that is longer. It does not say so.
const ENQUIRY_MAX = 255, XTVERSION_MAX = 281;

/** Bytes for an enquiry. */
export function enquiryAnswer(answer: string | Uint8Array | null): Uint8Array {
  if (answer === null) return new Uint8Array(0);
  if (typeof answer !== "string" && !(answer instanceof Uint8Array)) throw new GhosttyError("InvalidValue", "onEnquiry must return a string, a Uint8Array, or null");
  const bytes = typeof answer === "string" ? encode(answer) : new Uint8Array(answer); // By its real length, whatever its `length` says.
  if (bytes.length > ENQUIRY_MAX) throw new GhosttyError("InvalidValue", `onEnquiry must return at most ${ENQUIRY_MAX} bytes`);
  return bytes;
}

/** Bytes for a question about the version. */
export function xtversionAnswer(answer: string | null): Uint8Array {
  if (answer === null) return new Uint8Array(0);
  if (typeof answer !== "string") throw new GhosttyError("InvalidValue", "onXtversion must return a string or null");
  const bytes = encode(answer);
  if (bytes.length > XTVERSION_MAX || /[\x00-\x1f\x7f-\x9f]/.test(answer)) throw new GhosttyError("InvalidValue", `onXtversion must return at most ${XTVERSION_MAX} bytes, without control characters`);
  return bytes;
}

/** Writes `bytes` as a GhosttyString to `out`. Hold on to what this returns until the library has read it. */
export function writeString(out: Pointer, bytes: Uint8Array): Uint8Array {
  const fixed = new Uint8Array(new ArrayBuffer(bytes.length + 1)), view = viewAt(out, c.String.SIZE); // Never empty, so that it has an address.
  fixed.set(bytes);
  view.setBigUint64(c.String.ptr, BigInt(ptr(fixed)), true);
  view.setBigUint64(c.String.len, BigInt(bytes.length), true);
  return fixed;
}
