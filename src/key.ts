// Keys, as the bytes a program expects for them.
import type { Pointer } from "bun:ffi";
import { check, checkFlag, checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";
import { native, slot, takeHandle } from "./library.ts";
import { camel, names, type NameOf } from "./names.ts";
import { terminalHandle, type Terminal } from "./terminal.ts";
import { nativeString, readBytes } from "./text.ts";

/** Keys held down along with another one. Combine them with `|`. A `_SIDE` bit says that it is the right one of two. */
export const Mods = {
  SHIFT: c.MODS.SHIFT,
  CTRL: c.MODS.CTRL,
  ALT: c.MODS.ALT,
  /** Command on a Mac, and the Windows key. */
  SUPER: c.MODS.SUPER,
  CAPS_LOCK: c.MODS.CAPS_LOCK,
  NUM_LOCK: c.MODS.NUM_LOCK,
  SHIFT_SIDE: c.MODS.SHIFT_SIDE,
  CTRL_SIDE: c.MODS.CTRL_SIDE,
  ALT_SIDE: c.MODS.ALT_SIDE,
  SUPER_SIDE: c.MODS.SUPER_SIDE,
} as const;
const ALL_MODS = Object.values(Mods).reduce<number>((all, bit) => all | bit, 0);

/** What a program asked for with the Kitty keyboard protocol. Combine them with `|`. */
export const KittyKeyFlags = {
  DISABLED: c.KITTY_KEY.DISABLED,
  DISAMBIGUATE: c.KITTY_KEY.DISAMBIGUATE,
  REPORT_EVENTS: c.KITTY_KEY.REPORT_EVENTS,
  REPORT_ALTERNATES: c.KITTY_KEY.REPORT_ALTERNATES,
  REPORT_ALL: c.KITTY_KEY.REPORT_ALL,
  REPORT_ASSOCIATED: c.KITTY_KEY.REPORT_ASSOCIATED,
  ALL: c.KITTY_KEY.ALL,
} as const;

type Code<S extends string> = S extends `${infer First}_${infer Rest}` ? `${Capitalize<Lowercase<First>>}${Code<Rest>}` : Capitalize<Lowercase<S>>;
type Coded<S extends string> = S extends `${infer _}${infer Rest}` ? (Rest extends "" ? `Key${S}` : Code<S>) : never;

/**
 * A key by its place on the keyboard, not by what it types: `"KeyA"`, `"Digit1"`, `"ArrowUp"`. These are the values
 * that `KeyboardEvent.code` has in a browser, with a few more for keys that it leaves out.
 */
export type Key = Coded<keyof typeof c.Key>;
export type Action = NameOf<typeof c.KeyAction>;
/** Whether the Option key of a Mac works as Alt: both of them, neither, or one. */
export type OptionAsAlt = boolean | "left" | "right";

const KEYS = names<Key>(c.Key, (name) => (name.length === 1 ? `Key${name}` : name[0]! + camel(name).slice(1)));
const ACTIONS = names<Action>(c.KeyAction);

/** What Windows said about a key, for `setWin32Input`. All of it is optional, and worked out from the rest of the event if missing. */
export interface Win32 {
  /** The `wParam` of the key's message, up to 255. */
  readonly virtualKey?: number;
  /** Bits 16 to 23 of its `lParam`. */
  readonly scanCode?: number;
  /** Bit 24 of its `lParam`. Only used with `scanCode`. */
  readonly extended?: boolean;
  /** The UTF-16 unit it typed, or 0 for none. */
  readonly unicodeChar?: number;
}

/** A key that was pressed, held, or let go. */
export interface Event {
  /** `"press"` if left out. */
  readonly action?: Action;
  /** `"Unidentified"` if left out, which is right for text that came from no key. */
  readonly key?: Key;
  /** Bits of `Mods`. */
  readonly mods?: number;
  /** The part of `mods` that already went into `utf8`, such as Shift in "A". */
  readonly consumedMods?: number;
  /** An input method is in the middle of a character, so the key is not for the program. */
  readonly composing?: boolean;
  /**
   * The text the key types, before Ctrl or Alt change anything: "c" for Ctrl+C. **A letter without this sends nothing.**
   * Leave it out for keys that type no text, such as Enter or the arrows. Control characters throw.
   */
  readonly utf8?: string;
  /** The code point the key types with no modifier held: that of "a" for "A". Ctrl and the Kitty protocol need it. */
  readonly unshiftedCodepoint?: number;
  readonly win32?: Win32;
}

// Scratch space. Safe to share, because nothing here can run a callback.
const word = new Uint32Array(new ArrayBuffer(4));
const length = new BigUint64Array(new ArrayBuffer(8));
const win32Bytes = new Uint8Array(new ArrayBuffer(c.KeyEventWin32.SIZE)), win32Shorts = new Uint16Array(win32Bytes.buffer);

/** The one native event. Every encoder fills it in again for each key, so it never outlives what it points to. */
let shared: Pointer | undefined;

function nativeEvent(): Pointer {
  if (shared === undefined) {
    check(native().symbols.ghostty_key_event_new(null, slot), "encode");
    shared = takeHandle();
  }
  return shared;
}

function packWin32(win32: Win32 | undefined): void {
  if (win32 === undefined) {
    win32Bytes.fill(0);
    return;
  }
  if (typeof win32 !== "object" || win32 === null) throw new GhosttyError("InvalidValue", "win32 must be an object");
  const { virtualKey = 0, scanCode = 0, extended = false, unicodeChar } = win32, at = c.KeyEventWin32;
  win32Bytes.fill(0); // Only now: reading the caller's object may encode another key, which writes here too.
  win32Shorts[at.virtual_key / 2] = checkInteger(virtualKey, 0, 0xff, "virtualKey");
  win32Shorts[at.scan_code / 2] = checkInteger(scanCode, 0, 0xff, "scanCode");
  win32Bytes[at.extended] = Number(checkFlag(extended, "extended"));
  if (unicodeChar === undefined) return;
  win32Bytes[at.has_unicode_char] = 1;
  win32Shorts[at.unicode_char / 2] = checkInteger(unicodeChar, 0, 0xffff, "unicodeChar");
}

export const checkMods = (mods: number, name: string): number => checkInteger(mods, 0, ALL_MODS, name);

const forgotten = new FinalizationRegistry<Pointer>((handle) => native().symbols.ghostty_key_encoder_free(handle));

/**
 * Turns keys into the bytes to send to a program. What it expects depends on modes that it switches on and off as it
 * runs, so take them over before every key:
 *
 *     child.write(encoder.setOptionsFromTerminal(terminal).encode({ key: "ArrowUp" }));
 */
export class Encoder {
  #handle: Pointer | null;
  /** Collected together with this object, and watched in its place: watching `this` slows its fields in compiled programs. */
  readonly #life = {};
  // These two are not the terminal's to say. The library drops them whenever it takes over the terminal's modes.
  #optionAsAlt: number = c.OptionAsAlt.FALSE;
  #win32Input = false;

  constructor() {
    check(native().symbols.ghostty_key_encoder_new(null, slot), "new Encoder");
    this.#handle = takeHandle();
    forgotten.register(this.#life, this.#handle, this.#life);
  }

  /** Takes over the terminal's modes as they are now. It leaves `setMacosOptionAsAlt` and `setWin32Input` as you set them. */
  setOptionsFromTerminal(terminal: Terminal): this {
    const from = terminalHandle(terminal);
    check(native().symbols.ghostty_key_encoder_set_from_terminal(this.#open(), from), "setOptionsFromTerminal");
    if (this.#optionAsAlt !== c.OptionAsAlt.FALSE) this.#set("MACOS_OPTION_AS_ALT", this.#optionAsAlt);
    if (this.#win32Input) this.#set("WIN32_INPUT", 1);
    return this;
  }

  // The options one by one, for when there is no terminal to take them from. All start off.
  setCursorKeyApplication(value: boolean): this { return this.#setFlag("CURSOR_KEY_APPLICATION", value); }
  setKeypadKeyApplication(value: boolean): this { return this.#setFlag("KEYPAD_KEY_APPLICATION", value); }
  setIgnoreKeypadWithNumlock(value: boolean): this { return this.#setFlag("IGNORE_KEYPAD_WITH_NUMLOCK", value); }
  setAltEscPrefix(value: boolean): this { return this.#setFlag("ALT_ESC_PREFIX", value); }
  setModifyOtherKeysState2(value: boolean): this { return this.#setFlag("MODIFY_OTHER_KEYS_STATE_2", value); }
  setBackarrowKeyMode(value: boolean): this { return this.#setFlag("BACKARROW_KEY_MODE", value); }
  /** Bits of `KittyKeyFlags`. */
  setKittyFlags(flags: number): this { return this.#set("KITTY_FLAGS", checkInteger(flags, 0, KittyKeyFlags.ALL, "flags")); }

  /**
   * Only has an effect on a Mac. There Option with a letter types a character of its own, and without this a program gets
   * that. With it, the program gets Alt and the letter. In the Kitty keyboard protocol it gets Alt either way, unless Alt
   * is in `consumedMods`.
   */
  setMacosOptionAsAlt(value: OptionAsAlt): this {
    const { TRUE, FALSE, LEFT, RIGHT } = c.OptionAsAlt;
    const number = value === true ? TRUE : value === false ? FALSE : value === "left" ? LEFT : value === "right" ? RIGHT : undefined;
    if (number === undefined) throw new GhosttyError("InvalidValue", `value must be true, false, "left", or "right", not ${String(value)}`);
    this.#set("MACOS_OPTION_AS_ALT", number);
    this.#optionAsAlt = number;
    return this;
  }

  /**
   * Sends every key as a Windows key record. A terminal cannot tell whether the program wants that, even with
   * `Mode.WIN32_INPUT` on, so it is for you to say.
   */
  setWin32Input(value: boolean): this {
    this.#setFlag("WIN32_INPUT", value);
    this.#win32Input = value;
    return this;
  }

  /** The bytes for one key. Empty when the program is to get nothing, as for Shift alone, or for letting go of a key. */
  encode(event: Event): Uint8Array<ArrayBuffer> {
    if (typeof event !== "object" || event === null) throw new GhosttyError("InvalidValue", "encode takes an event like { key: \"ArrowUp\" }");
    // All of the caller's object is read before anything native: reading it may run the caller's code.
    const { action = "press", key = "Unidentified", mods = 0, consumedMods = 0, composing = false, utf8 = "", unshiftedCodepoint = 0, win32 } = event;
    const actionNumber = ACTIONS.number(action, "action"), keyNumber = KEYS.number(key, "key");
    checkMods(mods, "mods");
    checkMods(consumedMods, "consumedMods");
    checkFlag(composing, "composing");
    checkInteger(unshiftedCodepoint, 0, 0x10ffff, "unshiftedCodepoint");
    if (typeof utf8 !== "string") throw new GhosttyError("InvalidValue", "utf8 must be a string");
    if (/[\x00-\x1f\x7f]/.test(utf8)) throw new GhosttyError("InvalidValue", "utf8 must not have control characters in it. Give the key and its mods instead");
    packWin32(win32);
    const handle = this.#open(), library = native(), { symbols } = library, target = nativeEvent();
    check(symbols.ghostty_key_event_set_action(target, actionNumber), "action");
    check(symbols.ghostty_key_event_set_key(target, keyNumber), "key");
    check(symbols.ghostty_key_event_set_mods(target, mods), "mods");
    check(symbols.ghostty_key_event_set_consumed_mods(target, consumedMods), "consumedMods");
    check(symbols.ghostty_key_event_set_composing(target, composing), "composing");
    check(symbols.ghostty_key_event_set_unshifted_codepoint(target, unshiftedCodepoint), "unshiftedCodepoint");
    check(library.setKeyText(target, nativeString(utf8)), "utf8");
    check(library.setKeyWin32(target, win32Bytes), "win32");
    return readBytes((into) => {
      const result = symbols.ghostty_key_encoder_encode(handle, target, into, into.length, length);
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
    native().symbols.ghostty_key_encoder_free(handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Pointer {
    if (this.#handle === null) throw new GhosttyError("Closed", "this Encoder is closed");
    return this.#handle;
  }

  #set(option: Exclude<keyof typeof c.KeyEncoderOption, "INVALID">, value: number): this {
    word[0] = value; // Flags take the first byte, and option-as-alt is an int.
    check(native().symbols.ghostty_key_encoder_set(this.#open(), c.KeyEncoderOption[option], word), option);
    return this;
  }

  #setFlag(option: Exclude<keyof typeof c.KeyEncoderOption, "INVALID">, value: boolean): this {
    return this.#set(option, Number(checkFlag(value, "value")));
  }
}
