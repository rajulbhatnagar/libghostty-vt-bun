// Selecting with the mouse: what presses, drags, and double clicks select.
import type { Pointer } from "bun:ffi";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { GridRef, refBytesInUse, type Coordinate } from "./grid.ts";
import { native, slot, takeHandle } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { readSelection, type Selection } from "./selection.ts";
import { checkOutside, exclusiveHandle, lastHandle, terminalHandle, type HandleBox, type Terminal } from "./terminal.ts";
import { codepoints, type Codepoints } from "./text.ts";

/** What a click selects, and what a drag after it goes by: cells, words, lines, or the output of a command. */
export type GestureBehavior = NameOf<typeof c.SelectionGestureBehavior>;
/** Which way to scroll while the pointer is held past the edge of the screen. */
export type Autoscroll = NameOf<typeof c.SelectionGestureAutoscroll>;

const BEHAVIORS = names<GestureBehavior>(c.SelectionGestureBehavior), AUTOSCROLLS = names<Autoscroll>(c.SelectionGestureAutoscroll);

/** In pixels from the top left of what the terminal is drawn on, padding included. */
export interface SurfacePosition {
  readonly x: number;
  readonly y: number;
}

/** The size of what the terminal is drawn on, in pixels. `columns` is in cells. */
export interface GestureGeometry {
  readonly columns: number;
  readonly cellWidth: number;
  readonly screenHeight: number;
  /** 0 if left out. */
  readonly paddingLeft?: number;
}

interface WordOptions {
  /** The characters that end a word. The library's own if left out. */
  readonly boundaryCodepoints?: string;
}

export interface PressOptions extends WordOptions {
  readonly position: SurfacePosition;
  /** When it happened, in milliseconds from any start, like `performance.now()`. **Without this, every press is a single click.** */
  readonly time?: number;
  /** How soon after the last press this one still counts as a double click, in milliseconds. 0 if left out, so give one, such as 500. */
  readonly repeatInterval?: number;
  /** How near the last press it must be for that, in pixels. 0 if left out, so give one, such as the width of a cell. */
  readonly repeatDistance?: number;
  /** What one, two, and three clicks select. Cells, words, and lines if left out. */
  readonly behaviors?: readonly [single: GestureBehavior, double: GestureBehavior, triple: GestureBehavior];
}

export interface DragOptions extends WordOptions {
  readonly position: SurfacePosition;
  readonly geometry: GestureGeometry;
  /** Selects a block and not running text. */
  readonly rectangle?: boolean;
}

type EventType = keyof typeof c.SelectionGestureEventType;
type EventOption = Exclude<keyof typeof c.SelectionGestureEventOption, "INVALID">;

/** The native events, one of each type. Every gesture fills them in again for each use. */
const events: Partial<Record<EventType, Pointer>> = {};

function nativeEvent(type: EventType): Pointer {
  const known = events[type];
  if (known !== undefined) return known;
  check(native().symbols.ghostty_selection_gesture_event_new(null, slot, c.SelectionGestureEventType[type]), type);
  return (events[type] = takeHandle());
}

const longs = (...values: number[]): BigUint64Array => {
  const packed = new BigUint64Array(new ArrayBuffer(values.length * 8));
  values.forEach((value, i) => { packed[i] = BigInt(value); });
  return packed;
};
const doubles = (...values: number[]): Float64Array => {
  const packed = new Float64Array(new ArrayBuffer(values.length * 8));
  packed.set(values);
  return packed;
};
const words = (...values: number[]): Uint32Array => {
  const packed = new Uint32Array(new ArrayBuffer(values.length * 4));
  packed.set(values);
  return packed;
};

function checkNumber(value: number, least: number, most: number, name: string): number {
  if (typeof value !== "number" || !(value >= least && value <= most)) throw new GhosttyError("InvalidValue", `${name} must be a number from ${least} to ${most}, not ${String(value)}`);
  return value;
}

const MOST_PIXELS = 0x7fffffff;
/** Milliseconds as nanoseconds. This many are more than 300 years, and still fit. */
const nanoseconds = (value: number, name: string): BigUint64Array => longs(Math.round(checkNumber(value, 0, 1e13, name) * 1e6));

function checkOptions(options: object, method: string): void {
  if (typeof options !== "object" || options === null) throw new GhosttyError("InvalidValue", `${method} takes an object of options`);
}

function packPosition(position: SurfacePosition): Float64Array {
  if (typeof position !== "object" || position === null) throw new GhosttyError("InvalidValue", "position is an object like { x: 0, y: 0 }");
  const { x, y } = position;
  return doubles(checkNumber(x, -MOST_PIXELS, MOST_PIXELS, "x"), checkNumber(y, -MOST_PIXELS, MOST_PIXELS, "y"));
}

function packGeometry(geometry: GestureGeometry): Uint32Array {
  if (typeof geometry !== "object" || geometry === null) throw new GhosttyError("InvalidValue", "geometry is an object with columns, cellWidth, and screenHeight");
  const { columns, cellWidth, screenHeight, paddingLeft = 0 } = geometry;
  return words(
    checkInteger(columns, 1, 0xffff, "columns"),
    checkInteger(cellWidth, 1, MOST_PIXELS, "cellWidth"),
    checkInteger(paddingLeft, 0, MOST_PIXELS, "paddingLeft"),
    checkInteger(screenHeight, 1, MOST_PIXELS, "screenHeight"),
  );
}

/** A GhosttyCodepoints. The event copies the characters. */
function setWordBoundaries(event: Pointer, characters: Codepoints | null): void {
  setOption(event, "WORD_BOUNDARY_CODEPOINTS", characters === null ? null : longs(characters.address, characters.length));
}

function setOption(event: Pointer, option: EventOption, value: NodeJS.TypedArray | null): void {
  check(native().symbols.ghostty_selection_gesture_event_set(event, c.SelectionGestureEventOption[option], value), option);
}

interface Held {
  readonly gesture: Pointer;
  /** Where the terminal's handle is, for as long as there is one. The terminal itself would never be collected if this held it. */
  readonly terminal: HandleBox;
}

const free = ({ gesture, terminal }: Held): void => native().symbols.ghostty_selection_gesture_free(gesture, terminal.handle);
const forgotten = new FinalizationRegistry<Held>(free);

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const word = new Uint32Array(new ArrayBuffer(4));

/**
 * Turns presses, drags, and releases of the left button into selections, with double and triple clicks, as terminals do.
 * It only says what to select. To show it, set `terminal.selection` to what each method returns.
 *
 * All methods give `null` when nothing is selected. A press that starts a plain drag gives `null` too, so clear the old
 * selection then.
 */
export class SelectionGesture {
  readonly #terminal: Terminal;
  #held: Held | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};

  constructor(terminal: Terminal) {
    exclusiveHandle(terminal);
    check(native().symbols.ghostty_selection_gesture_new(null, slot), "new SelectionGesture");
    this.#held = { gesture: takeHandle(), terminal: lastHandle(terminal) };
    this.#terminal = terminal;
    forgotten.register(this.#life, this.#held, this.#life);
  }

  /** The button went down on this cell. */
  press(ref: GridRef, options: PressOptions): Selection | null {
    checkOptions(options, "press");
    const { time, repeatInterval = 0, repeatDistance = 0, behaviors, boundaryCodepoints } = options, position = packPosition(options.position);
    const at = time === undefined ? null : nanoseconds(time, "time"), interval = nanoseconds(repeatInterval, "repeatInterval");
    const distance = doubles(checkNumber(repeatDistance, 0, MOST_PIXELS, "repeatDistance"));
    if (behaviors !== undefined && (!Array.isArray(behaviors) || behaviors.length !== 3)) throw new GhosttyError("InvalidValue", "behaviors is an array of three");
    const table = behaviors === undefined ? null : words(...behaviors.map((behavior) => BEHAVIORS.number(behavior, "a behavior")));
    const characters = boundaryCodepoints === undefined ? null : codepoints(boundaryCodepoints, "boundaryCodepoints");
    return this.#apply("PRESS", ref, (event) => {
      setOption(event, "POSITION", position);
      setOption(event, "TIME_NS", at);
      setOption(event, "REPEAT_INTERVAL_NS", interval);
      setOption(event, "REPEAT_DISTANCE", distance);
      setOption(event, "BEHAVIORS", table);
      setWordBoundaries(event, characters);
    });
  }

  /** The pointer moved to this cell with the button down. While `autoscroll` is not `"none"` after this, call `autoscrollTick` from a timer. */
  drag(ref: GridRef, options: DragOptions): Selection | null {
    return this.#apply("DRAG", ref, this.#readDrag(options, "drag"));
  }

  /** The button went up on this cell, or on none. */
  release(ref: GridRef | null): void {
    this.#apply("RELEASE", ref, () => {});
  }

  /**
   * Scrolls by one row, the way `autoscroll` says, and goes on with the drag. `viewport` is the cell on screen under the
   * pointer, or the nearest one. It gives `null` and does nothing if there is nowhere to scroll to.
   */
  autoscrollTick(viewport: Coordinate, options: DragOptions): Selection | null {
    if (typeof viewport !== "object" || viewport === null) throw new GhosttyError("InvalidValue", "viewport is an object like { x: 0, y: 0 }");
    const { x, y } = viewport, cell = words(checkInteger(x, 0, 0xffff, "x"), checkInteger(y, 0, 0xffffffff, "y"));
    const fill = this.#readDrag(options, "autoscrollTick");
    return this.#apply("AUTOSCROLL_TICK", null, (event) => {
      fill(event);
      setOption(event, "VIEWPORT", cell);
    });
  }

  /** The trackpad was pressed harder, which selects the word there. */
  deepPress(options: WordOptions = {}): Selection | null {
    checkOptions(options, "deepPress");
    const { boundaryCodepoints } = options, characters = boundaryCodepoints === undefined ? null : codepoints(boundaryCodepoints, "boundaryCodepoints");
    return this.#apply("DEEP_PRESS", null, (event) => setWordBoundaries(event, characters));
  }

  /** Forgets the clicks so far. */
  reset(): void {
    const { gesture } = this.#open();
    native().symbols.ghostty_selection_gesture_reset(gesture, exclusiveHandle(this.#terminal));
  }

  /** 1 to 3, or 0 before the first press. */
  get clickCount(): number { return this.#get("CLICK_COUNT"); }
  /** The pointer moved to another cell since the last press. */
  get dragged(): boolean { return this.#get("DRAGGED") !== 0; }
  get autoscroll(): Autoscroll { return AUTOSCROLLS.name(this.#get("AUTOSCROLL"), "none"); }
  get behavior(): GestureBehavior { return BEHAVIORS.name(this.#get("BEHAVIOR"), "cell"); }
  /** The cell of the last press, wherever it is now. Once the history drops its line, this is the oldest cell still there. `null` if there is none on this screen. */
  get anchor(): GridRef | null {
    const { gesture } = this.#open(), ref = new Uint8Array(new ArrayBuffer(c.GridRef.SIZE));
    const result = native().symbols.ghostty_selection_gesture_get(gesture, terminalHandle(this.#terminal), c.SelectionGestureData.ANCHOR, ref);
    if (result === c.Result.NO_VALUE) return null;
    check(result, "anchor");
    return new GridRef(this.#terminal, ref);
  }

  /** Frees the gesture, not the terminal. Closing twice does nothing, and closing after the terminal is fine. */
  close(): void {
    if (this.#held === null) return;
    checkOutside(this.#terminal);
    const held = this.#held;
    this.#held = null;
    forgotten.unregister(this.#life);
    free(held);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Held {
    if (this.#held === null) throw new GhosttyError("Closed", "this SelectionGesture is closed");
    return this.#held;
  }

  #get(data: Exclude<keyof typeof c.SelectionGestureData, "INVALID" | "ANCHOR">): number {
    const { gesture } = this.#open();
    word[0] = 0; // Some are one byte, some are four.
    check(native().symbols.ghostty_selection_gesture_get(gesture, terminalHandle(this.#terminal), c.SelectionGestureData[data], word), data);
    return word[0];
  }

  /** Reads the caller's object, and returns what puts it into an event. */
  #readDrag(options: DragOptions, method: string): (event: Pointer) => void {
    checkOptions(options, method);
    const { rectangle = false, boundaryCodepoints } = options, position = packPosition(options.position), geometry = packGeometry(options.geometry);
    const flag = words(Number(checkFlag(rectangle, "rectangle")));
    const characters = boundaryCodepoints === undefined ? null : codepoints(boundaryCodepoints, "boundaryCodepoints");
    return (event) => {
      setOption(event, "POSITION", position);
      setOption(event, "GEOMETRY", geometry);
      setOption(event, "RECTANGLE", flag);
      setWordBoundaries(event, characters);
    };
  }

  /** `ref` is `null` for a pointer that is over no cell, and for the events that have none. */
  #apply(type: EventType, ref: GridRef | null, fill: (event: Pointer) => void): Selection | null {
    const { gesture } = this.#open(), scrolls = type === "AUTOSCROLL_TICK";
    const bytes = ref === null ? null : refBytesInUse(ref, this.#terminal);
    exclusiveHandle(this.#terminal, scrolls);
    const event = nativeEvent(type);
    if (type !== "AUTOSCROLL_TICK" && type !== "DEEP_PRESS") setOption(event, "REF", bytes); // Always, or the event would keep the cell of its last use, which may be freed.
    fill(event);
    return readSelection(this.#terminal, type, (handle, out) => native().symbols.ghostty_selection_gesture_event(gesture, handle, event, out));
  }
}
