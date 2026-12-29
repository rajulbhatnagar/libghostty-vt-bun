// Finding text in a terminal, history included.
import { ptr, type Pointer } from "bun:ffi";
import { check, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { readSelection, Selection } from "./selection.ts";
import { changeCount, checkOutside, exclusiveHandle, terminalHandle, type Terminal } from "./terminal.ts";
import { nativeString } from "./text.ts";
import { getFlag, getSizes } from "./values.ts";

/** `"feedRequired"` waits for `feed()`. `"complete"` is up to date with the terminal, until that changes. */
export type SearchStatus = NameOf<typeof c.SearchStatus>;
/** Whether `selectNext` and `selectPrev` scroll to a match that is not on screen. */
export type SearchScroll = NameOf<typeof c.SearchScroll>;

/** The selected match. For "3 of 12", show `index + 1` of `totalMatches`. */
export interface Match {
  /** 0 is the newest, at the bottom. */
  readonly index: number;
  readonly selection: Selection;
}

const STATUSES = names<SearchStatus>(c.SearchStatus), SCROLLS = names<SearchScroll>(c.SearchScroll);

// Scratch space the library writes into. Safe to share, because nothing here can run a callback.
const value = new Uint32Array(new ArrayBuffer(8));
const size = new BigUint64Array(value.buffer);
const buffer = new BigUint64Array(new ArrayBuffer(c.SelectionBuffer.SIZE));

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_search_free(handle));

/**
 * Finds text in a terminal, history included. For all of it at once, set `needle` and call `run()`. With a long history
 * that can take a while. To stay responsive, repeat `feed()` and `tick()` from a timer until `status` is `"complete"`.
 *
 * It sees the terminal as of the last `feed()` or `run()`. After a change, whatever returns a `Selection` throws until
 * the next one.
 */
export class Search {
  readonly #terminal: Terminal;
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  #needle: string | null = null;
  #scroll: SearchScroll = "ifNeeded";
  /** The terminal's change count when it was last read. */
  #fed = -1;

  constructor(terminal: Terminal) {
    check(native().symbols.ghostty_search_new(null, slot, exclusiveHandle(terminal)), "new Search");
    this.#handle = takeHandle();
    this.#terminal = terminal;
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /** The text to look for. Only the letters A to Z match in either case. A new one starts over. `null` or `""` is none. */
  get needle(): string | null { return this.#needle; }
  set needle(needle: string | null) {
    if (needle !== null && typeof needle !== "string") throw new GhosttyError("InvalidValue", "needle must be a string or null");
    const handle = this.#open();
    exclusiveHandle(this.#terminal);
    check(native().symbols.ghostty_search_set(handle, c.SearchOption.NEEDLE, needle === null ? null : nativeString(needle)), "needle");
    this.#needle = needle === "" ? null : needle;
  }

  /** Starts as `"ifNeeded"`. */
  get scroll(): SearchScroll { return this.#scroll; }
  set scroll(scroll: SearchScroll) {
    value[0] = SCROLLS.number(scroll, "scroll");
    check(native().symbols.ghostty_search_set(this.#open(), c.SearchOption.SELECT_SCROLL, value), "scroll");
    this.#scroll = scroll;
  }

  /** Reads the terminal: what changed, and the next piece of history. It is quick, however long the history is. */
  feed(): void {
    const handle = this.#open(), { symbols } = native();
    exclusiveHandle(this.#terminal);
    const changed = !this.#isFed();
    check(symbols.ghostty_search_feed(handle), "feed");
    // With a piece of history still to look through, the library keeps matches whose memory the terminal has given to other
    // lines since. It drops them when it reads the next piece, so it gets that far here.
    if (changed) {
      const running = (): boolean => {
        check(symbols.ghostty_search_get(handle, c.SearchData.STATUS, value), "feed");
        return value[0] === c.SearchStatus.RUNNING;
      };
      if (running()) {
        do check(symbols.ghostty_search_tick(handle, null), "feed"); while (running()); // Twice at most: what is on screen, then the piece.
        check(symbols.ghostty_search_feed(handle), "feed");
      }
    }
    this.#fed = changeCount(this.#terminal);
  }

  /** Looks through some of what the last `feed()` read. Returns what to do next. */
  tick(): SearchStatus {
    const handle = this.#open();
    exclusiveHandle(this.#terminal);
    // The library says that it never reads the terminal here, but it does look at a place in it that may be gone.
    if (this.#needle !== null && !this.#isFed()) return "feedRequired";
    check(native().symbols.ghostty_search_tick(handle, value), "tick");
    return STATUSES.name(value[0]!, "feedRequired");
  }

  /** Searches everything. */
  run(): void {
    const handle = this.#open();
    exclusiveHandle(this.#terminal);
    check(native().symbols.ghostty_search_run(handle), "run");
    this.#fed = changeCount(this.#terminal);
  }

  get status(): SearchStatus {
    const handle = this.#open();
    terminalHandle(this.#terminal);
    if (this.#needle !== null && !this.#isFed()) return "feedRequired";
    check(native().symbols.ghostty_search_get(handle, c.SearchData.STATUS, value), "status");
    return STATUSES.name(value[0]!, "feedRequired");
  }

  /** How many were found so far, as of the last `feed()`. */
  get totalMatches(): number {
    check(native().symbols.ghostty_search_get(this.#open(), c.SearchData.TOTAL_MATCHES, size), "totalMatches");
    return Number(size[0]);
  }

  /** Goes to the next match, which is the next older one, and from the oldest back to the newest. `null` if there are none so far. */
  selectNext(): Match | null { return this.#select("ghostty_search_select_next"); }
  /** The same the other way. */
  selectPrev(): Match | null { return this.#select("ghostty_search_select_prev"); }

  /** Where `selectNext` and `selectPrev` last went. `null` if nowhere, or if it is gone. */
  get selectedMatch(): Match | null {
    const handle = this.#open();
    this.#checkFed();
    const selection = readSelection(this.#terminal, "selectedMatch", (_, out) => native().symbols.ghostty_search_get(handle, c.SearchData.SELECTED_MATCH, out));
    if (selection === null) return null;
    check(native().symbols.ghostty_search_get(handle, c.SearchData.SELECTED_INDEX, size), "selectedMatch");
    return { index: Number(size[0]), selection };
  }

  /** All matches so far, from the newest to the oldest. */
  matches(): Selection[] {
    const handle = this.#open();
    this.#checkFed();
    return this.#list("MATCHES", handle);
  }

  /** The matches on screen, to highlight them. Some can be just outside of it: `terminal.pointFromGridRef(match.start, "viewport")` tells. */
  viewportMatches(): Selection[] {
    const handle = this.#open();
    this.#checkFed();
    const terminal = terminalHandle(this.#terminal);
    if (this.#needle === null || getFlag(terminal, "VIEWPORT_ACTIVE")) return this.#list("VIEWPORT_MATCHES", handle);
    // While scrolled up, the library keeps the matches of the last feed if the same memory is on screen. But that may have
    // been changed before its lines became history. A new search has nothing to keep.
    const { symbols } = native();
    check(symbols.ghostty_search_new(null, slot, terminal), "viewportMatches");
    const fresh = takeHandle();
    try {
      check(symbols.ghostty_search_set(fresh, c.SearchOption.NEEDLE, nativeString(this.#needle)), "viewportMatches");
      check(symbols.ghostty_search_feed(fresh), "viewportMatches");
      return this.#list("VIEWPORT_MATCHES", fresh);
    } finally {
      symbols.ghostty_search_free(fresh);
    }
  }

  /** Frees the search, not the terminal. Closing twice does nothing, and closing after the terminal is fine. */
  close(): void {
    if (this.#handle === null) return;
    checkOutside(this.#terminal);
    const handle = this.#handle;
    this.#handle = null;
    forgotten.unregister(this.#life);
    native().symbols.ghostty_search_free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this Search is closed");
    return this.#handle;
  }

  #isFed(): boolean { return this.#fed === changeCount(this.#terminal); }

  #checkFed(): void {
    terminalHandle(this.#terminal);
    if (this.#needle !== null && !this.#isFed()) throw new GhosttyError("Stale", "the terminal changed since this Search last read it. Call feed() or run() first");
  }

  #select(name: "ghostty_search_select_next" | "ghostty_search_select_prev"): Match | null {
    const handle = this.#open();
    if (this.#needle === null) {
      terminalHandle(this.#terminal);
      return null;
    }
    // The library reads only some of what changed before it selects, and could go to a match that is no longer there.
    if (!this.#isFed()) this.feed();
    const before = this.#offset();
    const result = native().symbols[name](handle);
    if (result === c.Result.NO_VALUE) return null;
    check(result, "select");
    if (this.#offset() !== before) { // It scrolled, so other matches are on screen now.
      exclusiveHandle(this.#terminal, true);
      this.feed();
    }
    return this.selectedMatch;
  }

  #offset(): number { return getSizes(exclusiveHandle(this.#terminal), "SCROLLBAR", 3)[1]!; }

  #list(data: "MATCHES" | "VIEWPORT_MATCHES", handle: Pointer): Selection[] {
    const { SIZE } = c.Selection, at = c.SelectionBuffer;
    const get = (into: Uint8Array | null, room: number): number => {
      buffer[at.ptr / 8] = into === null ? 0n : BigInt(ptr(into));
      buffer[at.cap / 8] = BigInt(room);
      return native().symbols.ghostty_search_get(handle, c.SearchData[data], buffer);
    };
    let result = get(null, 0), found = new Uint8Array(0);
    if (result === c.Result.OUT_OF_SPACE) {
      const room = Number(buffer[at.len / 8]);
      found = new Uint8Array(new ArrayBuffer(room * SIZE));
      result = get(found, room);
    }
    if (result === c.Result.NO_VALUE) return [];
    check(result, data);
    return Array.from({ length: Number(buffer[at.len / 8]) }, (_, i) => new Selection(this.#terminal, found.slice(i * SIZE, (i + 1) * SIZE)));
  }
}
