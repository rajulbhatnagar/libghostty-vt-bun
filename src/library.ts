import { dlopen, type Pointer } from "bun:ffi";
import { join, resolve } from "node:path";
import { GhosttyError } from "./error.ts";
import { FIRST, FIRST_BY_VALUE, MAJOR, MINOR } from "./generated.ts";
import { parseLayout } from "./layout.ts";

// Looked up alone, before anything an older library might lack.
const ABOUT = { ghostty_version: FIRST.ghostty_version, ghostty_type_json: FIRST.ghostty_type_json } as const;

/** The functions of `native/helper.c`. Each takes the address of the library's function, then its arguments, with structs as pointers. */
const HELPER = {
  helper_terminal_scroll_viewport: { args: ["ptr", ...FIRST_BY_VALUE.ghostty_terminal_scroll_viewport.args], returns: FIRST_BY_VALUE.ghostty_terminal_scroll_viewport.returns },
  helper_terminal_grid_ref: { args: ["ptr", ...FIRST_BY_VALUE.ghostty_terminal_grid_ref.args], returns: FIRST_BY_VALUE.ghostty_terminal_grid_ref.returns },
} as const;

function openHelper(path: string) {
  try {
    return dlopen(path, HELPER).symbols;
  } catch (cause) {
    throw new GhosttyError("Library", `cannot load the helper of these bindings from ${path}. A compiled program must embed it, and give its path to loadLibrary`, { cause });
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
  const symbols = dlopen(path, FIRST).symbols;
  // Only for their addresses. Bun cannot call these, so nothing else sees them.
  const byValue = dlopen(path, FIRST_BY_VALUE).symbols;
  const scrollViewport = address(byValue.ghostty_terminal_scroll_viewport), gridRef = address(byValue.ghostty_terminal_grid_ref);
  return {
    path,
    helperPath,
    layout,
    symbols,
    /** `behavior` is a GhosttyTerminalScrollViewport. */
    scrollViewport: (terminal: Pointer, behavior: BigUint64Array): number => helper.helper_terminal_scroll_viewport(scrollViewport, terminal, behavior),
    /** `point` is a GhosttyPoint. The GhosttyGridRef is written to `out`. */
    gridRef: (terminal: Pointer, point: Uint32Array, out: Uint8Array): number => helper.helper_terminal_grid_ref(gridRef, terminal, point, out),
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
 * the file in this package's `prebuilds` folder.
 *
 * Only needed when they are somewhere else, as they are inside a compiled program. Otherwise the first
 * `Terminal` or `RenderState` loads them. One process uses one library: a second path throws.
 */
export function loadLibrary(path?: string, helper?: string): void {
  if (loaded === undefined) {
    loaded = open(resolve(path ?? bundled("libghostty-vt.so")), resolve(helper ?? bundled("libghostty-vt-helper.so")));
    return;
  }
  for (const [wanted, used] of [[path, loaded.path], [helper, loaded.helperPath]] as const) {
    if (wanted !== undefined && resolve(wanted) !== used) throw new GhosttyError("Library", `libghostty-vt is already loaded, with ${used}`);
  }
}

function bundled(name: string): string {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new GhosttyError("Library", `no library for ${process.platform} ${process.arch} yet, only for linux x64`);
  }
  return join(import.meta.dir, "..", "prebuilds", "linux-x64", name);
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
