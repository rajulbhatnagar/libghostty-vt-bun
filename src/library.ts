import { dlopen, type Pointer } from "bun:ffi";
import { resolve } from "node:path";
import { GhosttyError } from "./error.ts";
import { FIRST, FIRST_BY_VALUE, MAJOR, MINOR, SECOND, SECOND_BY_VALUE } from "./generated.ts";
import { parseLayout } from "./layout.ts";
import { nativeFile, nativeFiles } from "./platform.ts";

// Looked up alone, before anything an older library might lack.
const ABOUT = { ghostty_version: FIRST.ghostty_version, ghostty_type_json: FIRST.ghostty_type_json } as const;

const BY_VALUE = { ...FIRST_BY_VALUE, ...SECOND_BY_VALUE, ghostty_sys_set: SECOND.ghostty_sys_set, ghostty_sys_log_stderr: SECOND.ghostty_sys_log_stderr } as const;

/** The functions of `native/helper.c`. The first ones take the address of the library's function, then its arguments, with structs as pointers. */
const HELPER = {
  helper_terminal_scroll_viewport: { args: ["ptr", ...BY_VALUE.ghostty_terminal_scroll_viewport.args], returns: "i32" },
  helper_terminal_grid_ref: { args: ["ptr", ...BY_VALUE.ghostty_terminal_grid_ref.args], returns: "i32" },
  helper_terminal_grid_ref_track: { args: ["ptr", ...BY_VALUE.ghostty_terminal_grid_ref_track.args], returns: "i32" },
  helper_tracked_grid_ref_set: { args: ["ptr", ...BY_VALUE.ghostty_tracked_grid_ref_set.args], returns: "i32" },
  helper_terminal_selection_contains: { args: ["ptr", ...BY_VALUE.ghostty_terminal_selection_contains.args], returns: "i32" },
  helper_key_event_set_utf8: { args: ["ptr", ...BY_VALUE.ghostty_key_event_set_utf8.args], returns: "i32" },
  helper_key_event_set_win32: { args: ["ptr", ...BY_VALUE.ghostty_key_event_set_win32.args], returns: "i32" },
  helper_mouse_event_set_position: { args: ["ptr", ...BY_VALUE.ghostty_mouse_event_set_position.args], returns: "i32" },
  helper_sys_set_decode_png: { args: ["ptr", "ptr"], returns: "i32" },
  helper_sys_set_log: { args: ["ptr", "ptr"], returns: "i32" },
  // The library calls these. Only their addresses are used here, so what they take does not matter.
  helper_enquiry: { args: [], returns: "void" },
  helper_xtversion: { args: [], returns: "void" },
  helper_read_mime: { args: [], returns: "void" },
} as const;

function openHelper(path: string) {
  try {
    return dlopen(path, HELPER).symbols;
  } catch (cause) {
    throw new GhosttyError("Library", `cannot load the helper of these bindings from ${path}. See the README for how to build it`, { cause });
  }
}

function open(path: string, helperPath: string) {
  let about;
  try {
    about = dlopen(path, ABOUT).symbols;
  } catch (cause) {
    throw new GhosttyError("Library", `cannot load libghostty-vt from ${path}. See the README for how to build it`, { cause });
  }
  const version = String(about.ghostty_version());
  const [major, minor] = version.split(".").map(Number);
  if (major !== MAJOR || minor === undefined || !(minor >= MINOR)) {
    throw new GhosttyError("Library", `${path} is libghostty-vt ${version}. These bindings need ${MAJOR}.${MINOR} or a later ${MAJOR}.x`);
  }
  const layout = parseLayout(String(about.ghostty_type_json()));
  const helper = openHelper(helperPath);
  const symbols = dlopen(path, { ...FIRST, ...SECOND }).symbols;
  // Only for their addresses. Bun cannot call most of these, so nothing else sees them.
  const byValue = dlopen(path, BY_VALUE).symbols;
  const at = (name: keyof typeof BY_VALUE): Pointer => address(byValue[name]);
  const scrollViewport = at("ghostty_terminal_scroll_viewport"), gridRef = at("ghostty_terminal_grid_ref"), trackGridRef = at("ghostty_terminal_grid_ref_track");
  const setTracked = at("ghostty_tracked_grid_ref_set"), contains = at("ghostty_terminal_selection_contains");
  const setUtf8 = at("ghostty_key_event_set_utf8"), setWin32 = at("ghostty_key_event_set_win32"), setPosition = at("ghostty_mouse_event_set_position");
  const setSys = at("ghostty_sys_set");
  return {
    path,
    helperPath,
    layout,
    symbols,
    /** `behavior` is a GhosttyTerminalScrollViewport. */
    scrollViewport: (terminal: Pointer, behavior: BigUint64Array): number => helper.helper_terminal_scroll_viewport(scrollViewport, terminal, behavior),
    /** `point` is a GhosttyPoint. The GhosttyGridRef is written to `out`. */
    gridRef: (terminal: Pointer, point: Uint32Array, out: Uint8Array): number => helper.helper_terminal_grid_ref(gridRef, terminal, point, out),
    /** The handle of the new GhosttyTrackedGridRef is written to `out`. */
    trackGridRef: (terminal: Pointer, point: Uint32Array, out: BigUint64Array): number => helper.helper_terminal_grid_ref_track(trackGridRef, terminal, point, out),
    setTrackedGridRef: (ref: Pointer, terminal: Pointer, point: Uint32Array): number => helper.helper_tracked_grid_ref_set(setTracked, ref, terminal, point),
    /** `selection` is a GhosttySelection. A bool is written to `out`. */
    selectionContains: (terminal: Pointer, selection: Uint8Array, point: Uint32Array, out: Uint32Array): number => helper.helper_terminal_selection_contains(contains, terminal, selection, point, out),
    /** `text` is a GhosttyString. The event keeps its address. */
    setKeyText: (event: Pointer, text: BigUint64Array): number => helper.helper_key_event_set_utf8(setUtf8, event, text),
    /** `win32` is a GhosttyKeyEventWin32. */
    setKeyWin32: (event: Pointer, win32: Uint8Array): number => helper.helper_key_event_set_win32(setWin32, event, win32),
    /** `position` is a GhosttyMousePosition. */
    setMousePosition: (event: Pointer, position: Float32Array): number => helper.helper_mouse_event_set_position(setPosition, event, position),
    /** Sets this thread's PNG decoder, a GhosttySysDecodePngFn. */
    setPngDecoder: (callback: Pointer | null): number => helper.helper_sys_set_decode_png(setSys, callback),
    /** Sets this thread's logger, a GhosttySysLogFn. */
    setLogger: (callback: Pointer | null): number => helper.helper_sys_set_log(setSys, callback),
    /** The library's own GhosttySysLogFn, which writes to stderr. */
    logStderr: at("ghostty_sys_log_stderr"),
    /** What the library calls for an enquiry and for its version. The terminal's userdata is then the addresses of the two callbacks. */
    onEnquiry: address(helper.helper_enquiry),
    onXtversion: address(helper.helper_xtversion),
    /** What the library calls for the data of a paste. The userdata is then the address of the address of the callback. */
    readMime: address(helper.helper_read_mime),
  };
}

function address(symbol: object): Pointer {
  const { ptr } = symbol as { ptr?: Pointer };
  if (!ptr) throw new GhosttyError("Library", "this version of Bun does not give the address of a native function");
  return ptr;
}

export type Library = Readonly<ReturnType<typeof open>>;

let loaded: Library | undefined;

/**
 * Loads the native library from `path` and the small helper of these bindings from `helper`. Either defaults to
 * the file that comes with these bindings, also inside a compiled program.
 *
 * Only needed for a library of your own. Otherwise the first `Terminal` or `RenderState` loads them. One process
 * uses one library: a second path throws.
 */
export function loadLibrary(path?: string, helper?: string): void {
  if (loaded === undefined) {
    const files = path === undefined && helper === undefined ? nativeFiles() : {
      library: path === undefined ? nativeFile("library") : resolve(path),
      helper: helper === undefined ? nativeFile("helper") : resolve(helper),
    };
    loaded = open(files.library, files.helper);
    return;
  }
  for (const [wanted, used] of [[path, loaded.path], [helper, loaded.helperPath]] as const) {
    if (wanted !== undefined && resolve(wanted) !== resolve(used)) throw new GhosttyError("Library", `libghostty-vt is already loaded, with ${used}`);
  }
}

/** The library, loaded on first use. */
export function native(): Library {
  if (loaded === undefined) loadLibrary();
  return loaded!;
}

/** One 8-byte slot that the library writes new handles into. A fixed ArrayBuffer never moves. */
export const slot = new BigUint64Array(new ArrayBuffer(8));

/** The handle just written into `slot`. */
export function takeHandle(): Pointer {
  return Number(slot[0]) as Pointer;
}
