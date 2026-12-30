// Which library this is, how it was built, and what it can do. None of this changes while a program runs.
import { check } from "./error.ts";
import { BuildInfo, OptimizeMode as Modes, String as NativeString } from "./generated.ts";
import { native } from "./library.ts";
import { names, type NameOf } from "./names.ts";
import { readStringAt } from "./text.ts";

/** What a library can be built without. The one that comes with these bindings has all of it. */
export type Feature =
  | "kittyGraphics" | "snapshot" | "formatter" | "selection" | "search" | "renderState" | "inputEncode" | "color" | "gridIntrospection"
  /** Glyphs that a program brings along. */
  | "glyphProtocol";
/** The two in the middle are slower: `"debug"` and `"releaseSafe"` check everything, and `"releaseSmall"` saves space. */
export type OptimizeMode = NameOf<typeof Modes>;

const FEATURES = names<Feature>(Object.fromEntries(Object.entries(BuildInfo)
  .filter(([key]) => key === "KITTY_GRAPHICS" || key.startsWith("FEATURE_"))
  .map(([key, number]) => [key.replace("FEATURE_", ""), number])));
const MODES = names<OptimizeMode>(Modes);

const written = new Uint8Array(new ArrayBuffer(NativeString.SIZE)), value = new DataView(written.buffer);

function get(key: number): DataView {
  check(native().symbols.ghostty_build_info(key, written), "build info");
  return value;
}

/** Whether the library has a feature. Without it, what needs it throws `"Unsupported"`. */
export const isSupported = (feature: Feature): boolean => get(FEATURES.number(feature, "feature")).getUint8(0) !== 0;
/** Whether it uses the vector instructions of the processor. */
export const supportsSimd = (): boolean => get(BuildInfo.SIMD).getUint8(0) !== 0;
export const supportsTmuxControlMode = (): boolean => get(BuildInfo.TMUX_CONTROL_MODE).getUint8(0) !== 0;
export const optimizeMode = (): OptimizeMode => MODES.name(get(BuildInfo.OPTIMIZE).getInt32(0, true), "releaseFast");

/** The version of libghostty-vt, such as `"1.1.0"` or `"1.2.0-dev+abc1234"`. That of these bindings is in their package.json. */
export const versionString = (): string => readStringAt(get(BuildInfo.VERSION_STRING), 0);
export const majorVersion = (): number => Number(get(BuildInfo.VERSION_MAJOR).getBigUint64(0, true));
export const minorVersion = (): number => Number(get(BuildInfo.VERSION_MINOR).getBigUint64(0, true));
export const patchVersion = (): number => Number(get(BuildInfo.VERSION_PATCH).getBigUint64(0, true));
/** What follows the `-` in the version, such as `"dev"`. Empty for a release. */
export const preVersion = (): string => readStringAt(get(BuildInfo.VERSION_PRE), 0);
/** What follows the `+` in the version. Empty for a release. */
export const buildVersion = (): string => readStringAt(get(BuildInfo.VERSION_BUILD), 0);
