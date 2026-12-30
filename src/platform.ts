import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { GhosttyError } from "./error.ts";

/** The library and the helper of these bindings, for one platform. */
export interface NativeFiles {
  readonly library: string;
  readonly helper: string;
}

const MAC: NativeFiles = { library: "libghostty-vt.dylib", helper: "libghostty-vt-helper.dylib" };
const LINUX: NativeFiles = { library: "libghostty-vt.so", helper: "libghostty-vt-helper.so" };
const WINDOWS: NativeFiles = { library: "ghostty-vt.dll", helper: "ghostty-vt-helper.dll" };

/** Every platform with native files, and their names in `prebuilds/<platform>/`. */
export const PLATFORMS = {
  "darwin-arm64": MAC,
  "darwin-x64": MAC,
  "linux-arm64": LINUX,
  "linux-x64": LINUX,
  "linux-arm64-musl": LINUX,
  "linux-x64-musl": LINUX,
  "win32-arm64": WINDOWS,
  "win32-x64": WINDOWS,
} as const;

/** Whether this is a Linux with musl as its C library, such as Alpine, and not glibc. */
function isMusl(): boolean {
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return header.glibcVersionRuntime === undefined;
}

/** This machine's platform. Not always in `PLATFORMS`. */
export function currentPlatform(): string {
  return `${process.platform}-${process.arch}${process.platform === "linux" && isMusl() ? "-musl" : ""}`;
}

/** The npm package with the native files of one platform. It comes with these bindings, as an optional dependency. */
export function packageOf(platform: string): string {
  return `libghostty-vt-bun-${platform}`;
}

/**
 * The paths of this machine's files. Inside a compiled program they are the copies in the program.
 *
 * Each platform has a module of its own, which imports its two files by fixed paths, because the bundler takes only
 * what it can read in the source. `scripts/build-package.ts` makes a package of each, and then `require` names that
 * package. When the bundler compiles a program it drops the branches of other systems and processors. On Linux it takes
 * the files for glibc and for musl if both are there: only the running program can tell which it needs.
 */
function importFiles(): NativeFiles | undefined {
  // This `try` has to be here, around each `require`. Without it the bundler stops when a package is not installed, and
  // on Linux only one of the two is.
  try {
    if (process.platform === "darwin") {
      if (process.arch === "arm64") return require("./platforms/darwin-arm64.ts");
      if (process.arch === "x64") return require("./platforms/darwin-x64.ts");
    }
    if (process.platform === "linux") {
      if (process.arch === "arm64") return isMusl() ? require("./platforms/linux-arm64-musl.ts") : require("./platforms/linux-arm64.ts");
      if (process.arch === "x64") return isMusl() ? require("./platforms/linux-x64-musl.ts") : require("./platforms/linux-x64.ts");
    }
    if (process.platform === "win32") {
      if (process.arch === "arm64") return require("./platforms/win32-arm64.ts");
      if (process.arch === "x64") return require("./platforms/win32-x64.ts");
    }
    return undefined;
  } catch (cause) {
    const platform = currentPlatform();
    throw new GhosttyError("Library", `the native files for ${platform} are missing, or were when this program was compiled. They are in the package ${packageOf(platform)}, or in prebuilds/${platform}/ after a build in the repository. See "In a compiled program" and "Build and test" in the README`, { cause });
  }
}

/** Where this machine's native files are. Throws if there are none. */
export function nativeFiles(): NativeFiles {
  const files = importFiles();
  if (files === undefined) throw new GhosttyError("Library", `no library for ${currentPlatform()}, only for ${Object.keys(PLATFORMS).join(", ")}`);
  // A bundle in a folder has paths relative to itself. `require` starts there. `import.meta.dir` does not in a CommonJS
  // bundle, where it is the folder the source was in. It is only for the error if the file is gone.
  const absolute = (path: string): string => {
    if (isAbsolute(path)) return path;
    try {
      return require.resolve(path);
    } catch {
      return join(import.meta.dir, path);
    }
  };
  return { library: absolute(files.library), helper: absolute(files.helper) };
}

/** One of them, for a caller with a file of its own for the other. Outside a compiled program the other may be missing. */
export function nativeFile(name: keyof NativeFiles): string {
  try {
    return nativeFiles()[name];
  } catch (error) {
    const files = (PLATFORMS as Record<string, NativeFiles>)[currentPlatform()];
    const file = files && join(import.meta.dir, "..", "prebuilds", currentPlatform(), files[name]);
    if (file === undefined || !existsSync(file)) throw error;
    return file;
  }
}
