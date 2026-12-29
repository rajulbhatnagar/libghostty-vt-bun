/** What went wrong. The first seven are the library's own errors, the last three belong to these bindings. */
export type ErrorCode =
  | "OutOfMemory"
  | "InvalidValue"
  | "OutOfSpace"
  | "IoError"
  | "LimitExceeded"
  | "Rejected"
  | "Unsupported"
  /** The object was closed. */
  | "Closed"
  /** The terminal was changed from inside its own callback. */
  | "InCallback"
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

export const SUCCESS = 0;
export const OUT_OF_SPACE = -3;

/** Throws unless a GhosttyResult is success. */
export function check(result: number, what: string): void {
  if (result !== SUCCESS) throw failure(result, what);
}

function failure(result: number, what: string): GhosttyError {
  switch (result) {
    case -1: return new GhosttyError("OutOfMemory", `${what}: out of memory`);
    case -2:
    case -4: return new GhosttyError("InvalidValue", `${what}: invalid value`);
    case OUT_OF_SPACE: return new GhosttyError("OutOfSpace", `${what}: out of space`);
    case -5: return new GhosttyError("IoError", `${what}: input or output failed`);
    case -6: return new GhosttyError("LimitExceeded", `${what}: limit exceeded`);
    case -7: return new GhosttyError("Rejected", `${what}: rejected`);
    default: return new GhosttyError("Unsupported", `${what}: not supported by this library (${result})`);
  }
}

/** Throws unless `value` is a whole number from `min` to `max`. Returns it, for use in place. */
export function checkInteger(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new GhosttyError("InvalidValue", `${name} must be a whole number from ${min} to ${max}, not ${String(value)}`);
  }
  return value;
}
