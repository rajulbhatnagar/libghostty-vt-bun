// Checks THIRD-PARTY-NOTICES.txt against the library's source: everything the source lists as linked into the library must
// have a section with its version, and one of its licence files in full. Zig, LLVM, and mingw-w64 are not in that list, nor
// are the parts of other projects inside these. Those sections are kept by hand.
// Usage: bun scripts/notices.ts [folder with the source, and its dependencies beside it in <folder>-deps]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, fetchSource, root, VERSION, withFolder } from "./source.ts";

interface Listed { readonly name: string; readonly version: string; readonly use: string; readonly path?: string; readonly hash?: string }

const plain = (text: string): string => text.replace(/\s+/g, " ").trim();
const sections = new Map(readFileSync(join(root, "THIRD-PARTY-NOTICES.txt"), "utf8").split(/^={80}\n(?=.+\nhttps:)/m).slice(1).map((section) => [section.slice(0, section.indexOf("\n")), plain(section)]));

function check(source: string): void {
  const { third_party } = JSON.parse(readFileSync(join(source, "deps", "libghostty-vt-third-party.json"), "utf8")) as { third_party: Listed[] };
  const linked = third_party.filter(({ use }) => use !== "build");
  if (linked.length === 0) fail("the source lists nothing as linked. Has its list changed?");
  const wanted = [{ title: `libghostty-vt ${VERSION}`, folder: source }, ...linked.map(({ name, version, path, hash }) => (
    { title: `${name} ${version}`, folder: path !== undefined ? join(source, path) : join(`${source}-deps`, hash ?? "") }))];
  for (const { title, folder } of wanted) {
    const section = sections.get(title) ?? fail(`THIRD-PARTY-NOTICES.txt has no section "${title}"`);
    const licences = existsSync(folder) ? readdirSync(folder).filter((file) => /^(licen[cs]e|copying|notice)/i.test(file)) : [];
    // A licence file can end with links to others, as Markdown. Those are not part of the text.
    const texts = licences.map((file) => plain(readFileSync(join(folder, file), "utf8").split(/^See \[/m)[0]!)).filter((text) => text !== "");
    if (!texts.some((text) => section.includes(text))) fail(`the section "${title}" has none of these in full: ${licences.join(", ") || "no licence file found"}`);
    console.log(`ok  ${title}`);
  }
}

const given = process.argv[2];
if (given !== undefined) check(resolve(given));
else await withFolder("notices", async (work) => check(await fetchSource(VERSION, work, true)));
