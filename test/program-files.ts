// The same program, and then whether the library and its helper came from inside it.
import "./program.ts";
import { native } from "../src/library.ts";

// The folder of files inside a compiled program. On Windows it is on a drive that does not exist.
const embedded = [native().path, native().helperPath].map((path) => /^(\/\$bunfs\/|B:[\\/]~BUN[\\/])/.test(path));
console.log(JSON.stringify({ embedded }));
