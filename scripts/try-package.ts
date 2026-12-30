// Installs the packages in a new, empty folder, as from npm, and runs a program with them in every way there is: with the
// JIT, ahead of time, and compiled, with the packages gone by then. Needs only Bun, the package files, and the two
// test/program files, so a clean container can run it. The packages come from a small registry in this script, which only
// this machine can reach, so nothing is downloaded. The types are checked where this repository's node_modules/ is there.
// Usage: bun scripts/try-package.ts [folder with the package files]     (default: build/)
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const name = "libghostty-vt-bun";
const given = resolve(process.argv[2] ?? join(root, "build"));
const glibc = (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime !== undefined;
const native = `${name}-${process.platform}-${process.arch}${process.platform === "linux" && !glibc ? "-musl" : ""}`;

const packages = new Map<string, { manifest: { name: string; version: string }; content: Buffer }>();
for (const file of readdirSync(given).filter((file) => file.endsWith(".tgz"))) {
  const content = readFileSync(join(given, file));
  const manifest = JSON.parse(await (await new Bun.Archive(content).files()).get("package/package.json")!.text());
  packages.set(manifest.name, { manifest, content });
}
if (!packages.has(name) || !packages.has(native)) throw new Error(`${given} does not have the packages ${name} and ${native}. Run: bun run package`);

const asked = new Set<string>();
const registry = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const [, wanted = "", file] = new URL(request.url).pathname.split("/");
    const found = packages.get(wanted);
    asked.add(file === undefined ? wanted : `${wanted}/${file}`);
    if (found === undefined) return new Response("{}", { status: 404 });
    if (file !== undefined) return new Response(new Uint8Array(found.content));
    const { version } = found.manifest, integrity = `sha512-${createHash("sha512").update(found.content).digest("base64")}`;
    const dist = { tarball: new URL(`/${wanted}/file.tgz`, request.url).href, integrity };
    return Response.json({ name: wanted, "dist-tags": { latest: version }, versions: { [version]: { ...found.manifest, dist } } });
  },
});

const work = mkdtempSync(join(tmpdir(), "try-package-"));
const user = join(work, "user"), elsewhere = join(work, "elsewhere"), modules = join(user, "node_modules");
const expected = readFileSync(join(root, "test", "program.txt"), "utf8").trim().split(/\r?\n/);

async function start(command: string[], cwd: string): Promise<{ ok: boolean; out: string; all: string }> {
  const env = { ...process.env, BUN_INSTALL_CACHE_DIR: join(work, "cache"), BUN_CONFIG_REGISTRY: registry.url.href, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", NO_COLOR: "1" };
  const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, errors, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { ok: code === 0, out: out.trim(), all: `${command.join(" ")} ended with ${child.signalCode ?? code}\n${out}\n${errors}` };
}

async function run(command: string[], cwd: string): Promise<string> {
  const { ok, out, all } = await start(command, cwd);
  if (!ok) throw new Error(all);
  return out;
}

async function check(way: string, command: string[], cwd: string, aot: boolean): Promise<void> {
  const lines = (await run(command, cwd)).split(/\r?\n/), wanted = [...expected, JSON.stringify({ aot })];
  if (lines.join("\n") !== wanted.join("\n")) throw new Error(`${way}: expected\n${wanted.join("\n")}\nand got\n${lines.join("\n")}`);
  console.log(`ok  ${way}`);
}

function checkInstalled(...wanted: string[]): void {
  const installed = readdirSync(modules).filter((entry) => entry.startsWith(name)).sort();
  if (installed.join() !== wanted.sort().join()) throw new Error(`installed ${installed.join(", ")}, and not ${wanted.join(", ")}`);
}

try {
  mkdirSync(user);
  mkdirSync(elsewhere);
  writeFileSync(join(user, "package.json"), '{ "name": "user", "private": true, "type": "module" }\n');
  await run([process.execPath, "add", "--linker=hoisted", name], user);
  checkInstalled(name, native);
  const others = readdirSync(modules).filter((entry) => !entry.startsWith(".") && !entry.startsWith(name));
  if (others.length > 0) throw new Error(`also installed ${others.join(", ")}`);
  const downloaded = [...asked].filter((path) => path.includes("/")).sort().join(", ");
  if (downloaded !== [name, native].map((each) => `${each}/file.tgz`).sort().join(", ")) throw new Error(`downloaded ${downloaded}`);
  for (const line of readFileSync(join(modules, native, "checksums.txt"), "utf8").trim().split("\n")) {
    if (createHash("sha256").update(readFileSync(join(modules, native, line.slice(66)))).digest("hex") !== line.slice(0, 64)) throw new Error(`${line.slice(66)} is not as recorded`);
  }
  console.log(`ok  installed ${name} in an empty folder, and of its ${packages.size - 1} platform packages only ${native}`);

  // Bun's own types, which its projects have. With them the package's declarations are checked too, which most projects skip.
  const types = ["@types/bun", "@types/node", "bun-types", "undici-types"].filter((folder) => existsSync(join(root, "node_modules", folder)));
  for (const folder of types) cpSync(join(root, "node_modules", folder), join(modules, folder), { recursive: true, dereference: true });
  const compilerOptions = { target: "esnext", module: "esnext", moduleResolution: "bundler", lib: ["esnext"], types: types.length > 0 ? ["bun"] : [], strict: true, exactOptionalPropertyTypes: true, noEmit: true };
  writeFileSync(join(user, "tsconfig.json"), JSON.stringify({ compilerOptions }));

  const source = readFileSync(join(root, "test", "program.ts"), "utf8"), program = source.replace('"../src/index.ts"', JSON.stringify(name));
  if (program === source || program.includes("../src/")) throw new Error("test/program.ts does not import only ../src/index.ts");
  writeFileSync(join(user, "program.ts"), program);
  const exe = (file: string): string => (process.platform === "win32" ? `${file}.exe` : file);
  await run([process.execPath, "compile", `--outfile=${exe("ahead")}`, "program.ts"], user);
  await run([process.execPath, "build", "--compile", `--outfile=${exe("jit")}`, "program.ts"], user);
  await run([process.execPath, "build", "--target=bun", "--outdir=bundle", "program.ts"], user);
  if (types.length > 0) {
    await run([process.execPath, "--check", "program.ts"], user);
    console.log("ok  its types");
  } else console.log("--  its types: not checked, because @types/bun is not in node_modules/ here");
  await check("with the JIT", [process.execPath, "program.ts"], user, false);
  await check("ahead of time", [process.execPath, "--aot", "program.ts"], user, true);

  for (const file of [exe("ahead"), exe("jit"), "bundle"]) renameSync(join(user, file), join(elsewhere, file));
  rmSync(join(modules, native), { recursive: true, maxRetries: 5, retryDelay: 200 }); // Windows can hold on to a library that was just in use.
  const without = await start([process.execPath, "program.ts"], user);
  if (without.ok || !without.all.includes(`They are in the package ${native}`)) throw new Error(`without ${native}: ${without.all}`);
  console.log("ok  an error that names the platform package when it is missing");

  rmSync(user, { recursive: true, maxRetries: 5, retryDelay: 200 });
  await check("compiled ahead of time, in another folder, without the packages", [join(elsewhere, exe("ahead"))], elsewhere, true);
  await check("compiled with the JIT inside, the same", [join(elsewhere, exe("jit"))], elsewhere, false);
  await check("bundled into a folder, the same", [process.execPath, join(elsewhere, "bundle", "program.js")], elsewhere, false);
} finally {
  await registry.stop(true);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // Windows can hold on to a program that just ended.
}
