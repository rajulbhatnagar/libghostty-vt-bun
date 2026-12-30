// The mouse, as the bytes a program expects for it.
import type { Pointer } from "bun:ffi";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { checkMods } from "./key.ts";
import { native, slot, takeHandle } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { terminalHandle, type Terminal } from "./terminal.ts";
import { readBytes } from "./text.ts";

export type Action = NameOf<typeof c.MouseAction>;
/** `"four"` and `"five"` are the wheel, up and down. `"six"` and `"seven"` are the wheel to the left and right. */
export type Button = NameOf<typeof c.MouseButton>;
/** What a program wants to hear about: nothing, presses only, presses and releases, also dragging, or every move. */
export type TrackingMode = NameOf<typeof c.MouseTrackingMode>;
export type Format = NameOf<typeof c.MouseFormat>;
/** The pointer a program asks for (OSC 22), named as in CSS but in camelCase. */
export type Shape = NameOf<typeof c.MouseShape>;

const ACTIONS = names<Action>(c.MouseAction), BUTTONS = names<Button>(c.MouseButton);
const TRACKING_MODES = names<TrackingMode>(c.MouseTrackingMode), FORMATS = names<Format>(c.MouseFormat);
export const SHAPES = names<Shape>(c.MouseShape);

/** In pixels, from the top left of what `EncoderSize` describes, padding included. */
export interface Position {
  readonly x: number;
  readonly y: number;
}

export interface Event {
  /** `"press"` if left out. */
  readonly action?: Action;
  /** The button this is about, or for `"motion"` the one held down. Leave it out for none. */
  readonly button?: Button | null;
  /** Bits of `key.Mods`. */
  readonly mods?: number;
  readonly position: Position;
}

/** The size of what the terminal is drawn on, in pixels, up to 32,767. To count in cells instead, make a cell 1 by 1. */
export interface EncoderSize {
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  /** Space around the cells. 0 if left out, as for the other three. */
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly paddingRight?: number;
  readonly paddingLeft?: number;
}

// The library turns pixels into 16-bit cell numbers without a check, and one of its formats cannot write a column past 55,000.
const MOST_PIXELS = 0x7fff;

// Scratch space. Safe to share, because nothing here can run a callback.
const word = new Uint32Array(new ArrayBuffer(4));
const length = new BigUint64Array(new ArrayBuffer(8));
const place = new Float32Array(new ArrayBuffer(c.MousePosition.SIZE));

/** The one native event. Every encoder fills it in again for each use. */
let shared: Pointer | undefined;

function nativeEvent(): Pointer {
  if (shared === undefined) {
    check(native().symbols.ghostty_mouse_event_new(null, slot), "encode");
    shared = takeHandle();
  }
  return shared;
}

function checkPixel(value: number, name: string): number {
  if (typeof value !== "number" || !(Math.abs(value) <= MOST_PIXELS)) {
    throw new GhosttyError("InvalidValue", `${name} must be a number from -${MOST_PIXELS} to ${MOST_PIXELS}, not ${String(value)}`);
  }
  return value;
}

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_mouse_encoder_free(handle));

/**
 * Turns the mouse into the bytes to send to a program. It needs `setSize`, and like the one for keys it needs the
 * terminal's modes before every event:
 *
 *     child.write(encoder.setOptionsFromTerminal(terminal).encode({ button: "left", position: { x: 30, y: 12 } }));
 */
export class Encoder {
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};

  constructor() {
    check(native().symbols.ghostty_mouse_encoder_new(null, slot), "new Encoder");
    this.#handle = takeHandle();
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /** Takes over what the program in this terminal wants to hear, and in which format, as it is now. */
  setOptionsFromTerminal(terminal: Terminal): this {
    const from = terminalHandle(terminal);
    check(native().symbols.ghostty_mouse_encoder_set_from_terminal(this.#open(), from), "setOptionsFromTerminal");
    return this;
  }

  /** `"none"` at first. For when there is no terminal to take it from. */
  setTrackingMode(value: TrackingMode): this { return this.#set("EVENT", TRACKING_MODES.number(value, "value")); }
  /** `"x10"` at first. For when there is no terminal to take it from. */
  setFormat(value: Format): this { return this.#set("FORMAT", FORMATS.number(value, "value")); }

  /** How pixels become cells. Until this is set, everything is in the first cell. */
  setSize(size: EncoderSize): this {
    if (typeof size !== "object" || size === null) throw new GhosttyError("InvalidValue", "setSize takes an object with screenWidth, screenHeight, cellWidth, and cellHeight");
    const { screenWidth, screenHeight, cellWidth, cellHeight, paddingTop = 0, paddingBottom = 0, paddingRight = 0, paddingLeft = 0 } = size, at = c.MouseEncoderSize;
    const packed = new Uint32Array(new ArrayBuffer(at.SIZE));
    const put = (offset: number, value: number, least: number, name: string): void => { packed[offset / 4] = checkInteger(value, least, MOST_PIXELS, name); };
    packed[at.size / 4] = at.SIZE;
    put(at.screen_width, screenWidth, 1, "screenWidth");
    put(at.screen_height, screenHeight, 1, "screenHeight");
    put(at.cell_width, cellWidth, 1, "cellWidth");
    put(at.cell_height, cellHeight, 1, "cellHeight");
    put(at.padding_top, paddingTop, 0, "paddingTop");
    put(at.padding_bottom, paddingBottom, 0, "paddingBottom");
    put(at.padding_right, paddingRight, 0, "paddingRight");
    put(at.padding_left, paddingLeft, 0, "paddingLeft");
    check(native().symbols.ghostty_mouse_encoder_set(this.#open(), c.MouseEncoderOption.SIZE, packed), "setSize");
    return this;
  }

  /** Whether any button is down, this event's included. A drag that leaves the screen is only reported while this is true. */
  setAnyButtonPressed(value: boolean): this { return this.#set("ANY_BUTTON_PRESSED", Number(checkFlag(value, "value"))); }
  /** Leaves out moves within one cell, as terminals do and most programs expect. Off at first. */
  setTrackLastCell(value: boolean): this { return this.#set("TRACK_LAST_CELL", Number(checkFlag(value, "value"))); }

  /** Forgets the last cell, so the next move is reported wherever it is. */
  reset(): void { check(native().symbols.ghostty_mouse_encoder_reset(this.#open()), "reset"); }

  /**
   * The bytes for one event. Empty when the program does not want to hear about it. They are not always text, so send
   * them as they are.
   */
  encode(event: Event): Uint8Array<ArrayBuffer> {
    if (typeof event !== "object" || event === null || typeof event.position !== "object" || event.position === null) {
      throw new GhosttyError("InvalidValue", 'encode takes an event like { button: "left", position: { x: 0, y: 0 } }');
    }
    // All of the caller's object is read before anything native: reading it may run the caller's code.
    const { action = "press", button = null, mods = 0, position } = event, { x, y } = position;
    const actionNumber = ACTIONS.number(action, "action"), buttonNumber = button === null ? null : BUTTONS.number(button, "button");
    checkMods(mods, "mods");
    place[c.MousePosition.x / 4] = checkPixel(x, "x");
    place[c.MousePosition.y / 4] = checkPixel(y, "y");
    const handle = this.#open(), library = native(), { symbols } = library, target = nativeEvent();
    check(symbols.ghostty_mouse_event_set_action(target, actionNumber), "action");
    check(buttonNumber === null ? symbols.ghostty_mouse_event_clear_button(target) : symbols.ghostty_mouse_event_set_button(target, buttonNumber), "button");
    check(symbols.ghostty_mouse_event_set_mods(target, mods), "mods");
    check(library.setMousePosition(target, place), "position");
    return readBytes((into) => {
      const result = symbols.ghostty_mouse_encoder_encode(handle, target, into, into.length, length);
      if (result !== c.Result.OUT_OF_SPACE) check(result, "encode");
      return Number(length[0]);
    });
  }

  /** Frees the encoder. Closing twice does nothing. */
  close(): void {
    if (this.#handle === null) return;
    const handle = this.#handle;
    this.#handle = null;
    forgotten.unregister(this.#life);
    native().symbols.ghostty_mouse_encoder_free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this Encoder is closed");
    return this.#handle;
  }

  #set(option: "EVENT" | "FORMAT" | "ANY_BUTTON_PRESSED" | "TRACK_LAST_CELL", value: number): this {
    word[0] = value; // Flags take the first byte, and the other two are ints.
    check(native().symbols.ghostty_mouse_encoder_set(this.#open(), c.MouseEncoderOption[option], word), option);
    return this;
  }
}
