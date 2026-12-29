import { dlopen, type Pointer } from "bun:ffi";
import { join, resolve } from "node:path";
import { GhosttyError } from "./error.ts";
import { FIRST, MAJOR, MINOR } from "./generated.ts";
import { parseLayout, type Layout } from "./layout.ts";

// Looked up alone, before anything an older library might lack.
const ABOUT = { ghostty_version: FIRST.ghostty_version, ghostty_type_json: FIRST.ghostty_type_json } as const;

function open(path: string) {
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
  return { path, layout, symbols: dlopen(path, FIRST).symbols };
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
