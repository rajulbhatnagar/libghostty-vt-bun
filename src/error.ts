import { Result } from "./generated.ts";

/** What went wrong. The first seven are the library's own errors, the last five belong to these bindings. */
export type ErrorCode =
  | "OutOfMemory"
  | "InvalidValue"
  | "OutOfSpace"
  | "IoError"
  | "LimitExceeded"
  /** Also what `terminal.paste()` throws for text that could run a command. */
  | "Rejected"
  | "Unsupported"
  /** The object was closed. */
  | "Closed"
  /** The terminal was changed from inside its own callback, or something that follows it was. */
  | "InCallback"
  /** A `GridRef` or `Selection` was used after its terminal changed, or the matches of a `Search` were. Or an image was replaced before its pixels were read. */
  | "Stale"
  /** `terminal.encodeSnapshot()` is not possible right now, because the output so far ends in the middle of a sequence. Try again after more output. */
  | "MidSequence"
  /** The native library is missing, or is not one these bindings can use. */
  | "Library";

export class GhosttyError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GhosttyError";
    this.code = code;
  }
}

/** Throws unless a GhosttyResult is success. */
export function check(result: number, what: string): void {
  if (result !== Result.SUCCESS) throw failure(result, what);
}

function failure(result: number, what: string): GhosttyError {
  switch (result) {
    case Result.OUT_OF_MEMORY: return new GhosttyError("OutOfMemory", `${what}: out of memory`);
    case Result.INVALID_VALUE:
    case Result.NO_VALUE: return new GhosttyError("InvalidValue", `${what}: invalid value`);
    case Result.OUT_OF_SPACE: return new GhosttyError("OutOfSpace", `${what}: out of space`);
    case Result.IO_ERROR: return new GhosttyError("IoError", `${what}: input or output failed`);
    case Result.LIMIT_EXCEEDED: return new GhosttyError("LimitExceeded", `${what}: limit exceeded`);
    case Result.REJECTED: return new GhosttyError("Rejected", `${what}: rejected`);
    default: return new GhosttyError("Unsupported", `${what}: not supported by this library (${result})`);
  }
}

export function checkFlag(value: boolean, name: string): boolean {
  if (typeof value !== "boolean") throw new GhosttyError("InvalidValue", `${name} must be true or false, not ${String(value)}`);
  return value;
}

/** Throws unless `value` is a whole number from `min` to `max`. Returns it, for use in place. */
export function checkInteger(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new GhosttyError("InvalidValue", `${name} must be a whole number from ${min} to ${max}, not ${String(value)}`);
  }
  return value;
}
