import { dlopen, type Pointer } from "bun:ffi";
import { join, resolve } from "node:path";
import { GhosttyError } from "./error.ts";
import { parseLayout, type Layout } from "./layout.ts";

const MAJOR = 1;
const MINOR = 1;

const ABOUT = {
  ghostty_version: { args: [], returns: "cstring" },
  ghostty_type_json: { args: [], returns: "cstring" },
} as const;

const FUNCTIONS = {
  ghostty_terminal_new: { args: ["ptr", "ptr", "u16", "u16"], returns: "i32" },
  ghostty_terminal_free: { args: ["ptr"], returns: "void" },
  ghostty_terminal_set: { args: ["ptr", "i32", "ptr"], returns: "i32" },
  ghostty_terminal_resize: { args: ["ptr", "u16", "u16", "u32", "u32"], returns: "i32" },
  ghostty_terminal_vt_write: { args: ["ptr", "ptr", "usize"], returns: "void" },
  ghostty_render_state_new: { args: ["ptr", "ptr"], returns: "i32" },
  ghostty_render_state_free: { args: ["ptr"], returns: "void" },
  ghostty_render_state_update: { args: ["ptr", "ptr"], returns: "i32" },
  ghostty_render_state_clean: { args: ["ptr"], returns: "i32" },
  ghostty_render_state_get: { args: ["ptr", "i32", "ptr"], returns: "i32" },
  ghostty_render_state_row_iterator_new: { args: ["ptr", "ptr"], returns: "i32" },
  ghostty_render_state_row_iterator_free: { args: ["ptr"], returns: "void" },
  ghostty_render_state_row_iterator_next: { args: ["ptr"], returns: "bool" },
  ghostty_render_state_row_iterator_next_dirty: { args: ["ptr", "ptr"], returns: "bool" },
  ghostty_render_state_row_get: { args: ["ptr", "i32", "ptr"], returns: "i32" },
  ghostty_render_state_row_cells_new: { args: ["ptr", "ptr"], returns: "i32" },
  ghostty_render_state_row_cells_free: { args: ["ptr"], returns: "void" },
  ghostty_render_state_row_cells_select: { args: ["ptr", "u16"], returns: "i32" },
  ghostty_render_state_row_cells_get: { args: ["ptr", "i32", "ptr"], returns: "i32" },
} as const;

function open(path: string) {
  let about;
  try {
    about = dlopen(path, ABOUT).symbols;
  } catch (cause) {
    throw new GhosttyError("Library", `cannot load libghostty-vt from ${path}. See the README for how to build it`, { cause });
  }
  // Before anything else is looked up, so that an old library is reported as old.
  const version = String(about.ghostty_version());
  const [major, minor] = version.split(".").map(Number);
  if (major !== MAJOR || minor === undefined || !(minor >= MINOR)) {
    throw new GhosttyError("Library", `${path} is libghostty-vt ${version}. These bindings need ${MAJOR}.${MINOR} or a later ${MAJOR}.x`);
  }
  const layout = parseLayout(String(about.ghostty_type_json()));
  return { path, layout, symbols: dlopen(path, FUNCTIONS).symbols };
}

export type Library = { readonly path: string; readonly layout: Layout; readonly symbols: ReturnType<typeof open>["symbols"] };

let loaded: Library | undefined;

/**
 * Loads the native library from `path`, or from this package's `prebuilds` folder.
 *
 * Only needed when the library is somewhere else, as it is inside a compiled program. Otherwise the first
 * `Terminal` or `RenderState` loads it. One process uses one library: a second path throws.
 */
export function loadLibrary(path?: string): void {
  const wanted = path === undefined ? undefined : resolve(path);
  if (loaded === undefined) loaded = open(wanted ?? bundled());
  else if (wanted !== undefined && wanted !== loaded.path) {
    throw new GhosttyError("Library", `libghostty-vt is already loaded from ${loaded.path}`);
  }
}

function bundled(): string {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new GhosttyError("Library", `no library for ${process.platform} ${process.arch} yet, only for linux x64`);
  }
  return join(import.meta.dir, "..", "prebuilds", "linux-x64", "libghostty-vt.so");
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
