// What the library leaves to the program around it, for every terminal at once: reading PNG images, and its messages.
import { JSCallback, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { check, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { readPngHeader, type DecodedImage } from "./png.ts";
import { forCurrent, terminalHandle } from "./terminal.ts";
import { copyBytes, decode, encode } from "./text.ts";
import { getSize } from "./values.ts";

export { decodePng, type DecodedImage } from "./png.ts";

/** Turns a PNG into pixels. `data` is yours to keep. Return `null`, or throw, for one that cannot be read. */
export type PngDecoder = (data: Uint8Array) => DecodedImage | null;

/** `"debug"` is only there in a library of your own that was built for debugging. */
export type LogLevel = NameOf<typeof c.SysLogLevel>;
/** `scope` is the part of the library that has something to say, or empty. A message of more than 2,048 bytes comes in pieces. */
export type Logger = (level: LogLevel, scope: string, message: string) => void;

const LEVELS = names<LogLevel>(c.SysLogLevel);

let decoder: PngDecoder | null = null;
let nativeDecoder: JSCallback | undefined;

/**
 * Sets how PNG images are read, for every terminal of this thread. Without it, as at first, they are refused. `sys.decodePng` is one
 * that is ready to use: `sys.setPngDecoder(sys.decodePng)`. `null` removes it. A `Worker` has its own, and starts with none.
 *
 * It is called in the middle of `vtWrite`, and must answer at once: a promise is no answer. An image that would not fit
 * `kittyImageStorageLimit` is refused without a call, and so is a file of more than twice that and 1 MB. One for which the decoder
 * throws or gives something wrong is refused too, and `vtWrite` goes on, because any program can send such an image. `setLogger`
 * tells why.
 */
export function setPngDecoder(newDecoder: PngDecoder | null): void {
  if (newDecoder !== null && typeof newDecoder !== "function") throw new GhosttyError("InvalidValue", "a PNG decoder is a function or null");
  // One native callback for the whole thread, made once. It stays when there is no decoder, because the library may be in it now.
  if (newDecoder !== null && nativeDecoder === undefined) {
    const made = new JSCallback(decodeForLibrary, c.CALLBACKS.SysDecodePngFn);
    check(native().setPngDecoder(made.ptr), "setPngDecoder");
    nativeDecoder = made;
  }
  decoder = newDecoder;
}

/** Writes the image to `out` and returns true, or returns false. Nothing may be thrown through the library. */
function decodeForLibrary(_userdata: Pointer, allocator: Pointer, data: Pointer, length: bigint | number, out: Pointer): boolean {
  try {
    if (decoder === null) return false;
    const use = decoder, size = Number(length);
    const { width, height } = readPngHeader(new Uint8Array(toArrayBuffer(data, 0, size)));
    const { width: decodedWidth, height: decodedHeight, data: pixels } = forCurrent((terminal) => {
      const bytes = width * height * 4, limit = terminal === null ? null : getSize(terminalHandle(terminal), "KITTY_IMAGE_STORAGE_LIMIT");
      if (limit !== null && bytes > limit) throw new Error(`it is ${width} by ${height}, which is more than kittyImageStorageLimit allows`);
      // Pixels of 16 bits take twice the room. More than that, and some for text or more pictures, is there only to be copied.
      if (size > (limit ?? bytes) * 2 + 1024 * 1024) throw new Error(`the file has ${size} bytes, which is more than twice what kittyImageStorageLimit allows`);
      return checkImage(use(copyBytes(data, size)));
    });
    const room = native().symbols.ghostty_alloc(allocator, pixels.length); // The library frees it.
    if (room === null) throw new Error("out of memory");
    new Uint8Array(toArrayBuffer(room, 0, pixels.length)).set(pixels);
    const image = new DataView(toArrayBuffer(out, 0, c.SysImage.SIZE));
    image.setUint32(c.SysImage.width, decodedWidth, true);
    image.setUint32(c.SysImage.height, decodedHeight, true);
    image.setBigUint64(c.SysImage.data, BigInt(room), true);
    image.setBigUint64(c.SysImage.data_len, BigInt(pixels.length), true);
    return true;
  } catch (error) {
    report("warning", `a PNG image was refused: ${describe(error)}`);
    return false;
  }
}

/** Reads everything once, because it is the caller's object and can change under our hands. */
function checkImage(image: DecodedImage | null): DecodedImage {
  if (image === null) throw new Error("the decoder could not read it");
  if (typeof (image as { then?: unknown } | undefined)?.then === "function") {
    Promise.resolve(image).catch(() => {}); // Nobody else waits for it.
    throw new Error("the decoder gave a promise, and must answer at once");
  }
  if (typeof image !== "object") throw new Error("the decoder must return { width, height, data } or null");
  const { width, height, data } = image;
  if (!(data instanceof Uint8Array || data instanceof Uint8ClampedArray)) throw new Error("the decoder must return its data as a Uint8Array");
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 0xffff_ffff || height > 0xffff_ffff) throw new Error("the decoder gave a size that is none");
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength); // By its real length, whatever its `length` says.
  if (bytes.length !== width * height * 4) throw new Error(`the decoder gave ${bytes.length} bytes for ${width} by ${height}, which needs ${width * height * 4}`);
  return { width, height, data: bytes };
}

function describe(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error); // A message can be anything, also what no text can be made of.
  } catch {
    return "an error that says nothing";
  }
}

let logger: Logger | "stderr" | null = null;
let nativeLogger: JSCallback | undefined;

/** Messages on their way to the logger. */
let waiting: [level: LogLevel, scope: string, message: string][] = [];
let leftOut = 0;
/** A program can cause any number of messages, so there is an end to what is kept. */
const MOST_WAITING = 1000;

/**
 * Sets where the library's messages go, for every terminal of this thread. Without it, as at first, nobody gets them. `"stderr"` has the
 * library write them there at once. `null` removes it. A `Worker` has its own, and starts with none.
 *
 * A function gets them a moment later, as from `setImmediate`, because the library can have something to say during any
 * call. So it may do anything, also with the terminals. It gets at most 1,000 at a time, and then how many were left out.
 *
 * **The messages can have text from programs in them.** An error that the function throws is reported as one that nobody caught.
 */
export function setLogger(newLogger: Logger | "stderr" | null): void {
  if (newLogger !== null && newLogger !== "stderr" && typeof newLogger !== "function") throw new GhosttyError("InvalidValue", 'a logger is a function, "stderr", or null');
  const { setLogger, logStderr } = native();
  if (typeof newLogger === "function") nativeLogger ??= new JSCallback(logForLibrary, c.CALLBACKS.SysLogFn);
  check(setLogger(newLogger === null ? null : newLogger === "stderr" ? logStderr : nativeLogger!.ptr), "setLogger");
  logger = newLogger;
}

/** Runs in the middle of any call into the library, so it only takes a copy. */
function logForLibrary(_userdata: Pointer, level: number, scope: Pointer, scopeLength: bigint | number, message: Pointer, messageLength: bigint | number): void {
  if (waiting.length >= MOST_WAITING) leftOut++;
  else keep(LEVELS.name(level, "debug"), decode(copyBytes(scope, Number(scopeLength))), decode(copyBytes(message, Number(messageLength))));
}

function keep(level: LogLevel, scope: string, message: string): void {
  if (waiting.length === 0) setImmediate(deliver);
  waiting.push([level, scope, message]);
}

function deliver(): void {
  const messages = waiting;
  if (leftOut > 0) messages.push(["warning", SCOPE, `${leftOut} more messages were left out`]);
  waiting = [];
  leftOut = 0;
  for (const message of messages) {
    if (typeof logger !== "function") return; // Removed meanwhile, perhaps by itself.
    try {
      logger(...message);
    } catch (error) {
      reportError(error);
    }
  }
}

const SCOPE = "libghostty-vt-bun";

/** A message of these bindings, on the same way as the library's. */
function report(level: LogLevel, message: string): void {
  if (logger === "stderr") {
    const scope = encode(SCOPE), text = encode(message);
    const both = new Uint8Array(new ArrayBuffer(scope.length + text.length));
    both.set(scope);
    both.set(text, scope.length);
    native().symbols.ghostty_sys_log_stderr(null, LEVELS.number(level, "level"), both, scope.length, ptr(both, scope.length), text.length);
  } else if (logger !== null) {
    if (waiting.length >= MOST_WAITING) leftOut++;
    else keep(level, SCOPE, message);
  }
}
