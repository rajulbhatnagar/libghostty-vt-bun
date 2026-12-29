// Downloads the official WebAssembly build of the library, which the tests compare every cell with. Only the tests use it.
// Usage: bun scripts/fetch-wasm.ts
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openRelease, root, VERSION } from "./source.ts";

const content = await (await openRelease(VERSION))(`ghostty-vt-${VERSION}.wasm`);
mkdirSync(join(root, "build"), { recursive: true });
const target = join(root, "build", "ghostty-vt.wasm");
writeFileSync(`${target}.new`, content);
renameSync(`${target}.new`, target);
console.log(`signature and checksum good, ${target} (${content.length} bytes)`);
