// Reads what a release of the library offers, and compares two of them.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "./source.ts";

/** A type where it is used. `elem` is what a pointer or an array holds. */
export interface Use {
  readonly type: string;
  readonly elem?: string | Use;
  readonly const?: boolean;
  readonly count?: number;
}

/** One type in the library's own JSON description. */
export interface Type {
  readonly kind: "struct" | "union" | "enum" | "packed" | "opaque" | "alias" | "callback";
  readonly size: number;
  readonly type?: string;
  readonly underlying?: string;
  /** What C puts before the name of each of an enum's `values`. */
  readonly prefix?: string;
  readonly fields?: Readonly<Record<string, Use & { readonly offset: number; readonly arms?: Readonly<Record<string, unknown>> }>>;
  readonly values?: Readonly<Record<string, number>>;
  readonly keys?: Readonly<Record<string, Use & { readonly direction: string }>>;
  readonly bits?: Readonly<Record<string, Partial<Use>>>;
  readonly params?: readonly Use[];
  readonly return?: Use;
}

export interface Parameter {
  /** As in C, with one space between words and none before a `*`. */
  readonly type: string;
  readonly name: string;
}

export interface Function {
  readonly returns: string;
  readonly params: readonly Parameter[];
}

export interface Surface {
  readonly version: string;
  readonly functions: ReadonlyMap<string, Function>;
  /** Numbers the headers `#define`: terminal modes, and flags such as the key modifiers. The JSON description does not have them. */
  readonly constants: ReadonlyMap<string, number>;
  readonly types: Readonly<Record<string, Type>>;
  /** The callback type of each struct field that holds one, as `Struct.field`. The JSON description only says "function". */
  readonly callbackFields: ReadonlyMap<string, string>;
}

const cType = (text: string): string => text.trim().replace(/\s+/g, " ").replace(/ ?\* ?/g, "*").replace(/\*(?=\w)/g, "* ");

function parameter(text: string, where: string): Parameter {
  const [, type, name] = /^(.*[\s*])(\w+)$/s.exec(text.trim()) ?? fail(`${where}: cannot read the parameter "${text.trim()}"`);
  return { type: cType(type!), name: name! };
}

/** The value of a `#define`: numbers, earlier constants, and enum values, joined by `<<` and `|`. Undefined for text that is not a number. */
function constant(name: string, text: string, known: (name: string) => number | undefined): number | undefined {
  // As ghostty_mode_new() packs it, which is part of the header and so fixed.
  const mode = /^\(ghostty_mode_new\((\d+), (true|false)\)\)$/.exec(text);
  if (mode !== null) return Number(mode[1]) | (mode[2] === "true" ? 0x8000 : 0);
  if (!/^(?:[(\d~-]|GHOSTTY_)/.test(text)) return undefined; // A string, an attribute, or a name from C.
  const unreadable = (): never => fail(`cannot read the constant ${name}: "${text}"`);
  const atom = (part: string): number => {
    const word = part.trim();
    return /^(0[xX][\da-fA-F]+|0|[1-9]\d*)[uUlL]*$/.test(word) ? Number(word.replace(/[uUlL]+$/, "")) : known(word) ?? unreadable();
  };
  // `<<` binds tighter than `|`, so parentheses around either change nothing. Around a `|` next to a `<<` they would.
  // So work from the inside out, leaving `{|}` for parentheses that hold a `|` at any depth.
  for (let shape = text, last = ""; shape !== last;) {
    last = shape;
    shape = shape.replace(/\(([^()]*)\)/g, (_, inner: string) => (inner.includes("|") ? "{|}" : inner));
    if (/\}\s*<<|<<\s*\{/.test(shape)) unreadable();
  }
  let value = 0n;
  for (const term of text.replace(/\(Ghostty\w+\)/g, "").replace(/[()]/g, " ").split("|")) {
    const [first, ...shifts] = term.split("<<").map(atom);
    value |= shifts.reduce((bits, shift) => bits << BigInt(shift), BigInt(first!));
  }
  return Number(value);
}

/** Reads the functions and number constants out of C header text. `enums` holds the enum values a constant may name. Throws rather than skip one it cannot read. */
export function parseHeader(text: string, enums: ReadonlyMap<string, number> = new Map()): { functions: Map<string, Function>; constants: Map<string, number> } {
  const functions = new Map<string, Function>();
  const constants = new Map<string, number>();
  const code = text.replace(/\/\*.*?\*\//gs, " ").replace(/\/\/.*/g, "").replace(/\\\n/g, " ");
  // A macro with parameters has its "(" right after the name, so it does not match.
  for (const [, name, text] of code.matchAll(/^[ \t]*#[ \t]*define[ \t]+(GHOSTTY_\w+)[ \t]+(\S.*)$/gm)) {
    // Style bits may move in any release, as other packed bits may. The bindings read them from the loaded library.
    if (name!.startsWith("GHOSTTY_STYLE_")) continue;
    const value = constant(name!, text!.trim(), (other) => constants.get(other) ?? enums.get(other));
    if (value !== undefined) constants.set(name!, value);
  }
  const declarations = code.replace(/^[ \t]*#.*$/gm, "").split(/\bGHOSTTY_API\b/).slice(1);
  for (const declaration of declarations) {
    const [, returns, name, params] = /^([^;{}()]*?)\b(ghostty_\w+)\s*\(([^;{}()]*)\)\s*;/.exec(declaration) ?? fail(`cannot read the function "${declaration.trim().slice(0, 80)}"`);
    if (functions.has(name!)) fail(`${name} is declared twice`);
    const list = params!.trim();
    functions.set(name!, {
      returns: cType(returns!),
      params: list === "" || list === "void" ? [] : list.split(",").map((part) => parameter(part, name!)),
    });
  }
  return { functions, constants };
}

/** Finds the struct fields that hold a callback, in C header text. Gives the callback's type by `Struct.field`. */
function parseCallbackFields(text: string, types: Surface["types"]): Map<string, string> {
  const found = new Map<string, string>();
  const code = text.replace(/\/\*.*?\*\//gs, " ").replace(/\/\/.*/g, "");
  // Named after the body by a typedef, or before it.
  for (const [, before, body, after] of code.matchAll(/(?:\bstruct\s+(Ghostty\w+)\s*)?\{([^{}]*)\}\s*(Ghostty\w+)?\s*;/g)) {
    for (const [, type, field] of body!.matchAll(/\b(Ghostty\w+)\s+(\w+)\s*;/g)) {
      if (types[type!]?.kind === "callback") found.set(`${after ?? before}.${field}`, type!);
    }
  }
  return found;
}

/** Reads the source of one release. */
export function readSurface(source: string): Surface {
  // The library's build checks these files against its own types, and ghostty_type_json returns the same.
  const folder = join(source, "src", "terminal", "c", "abi");
  let types: Surface["types"] | undefined;
  for (const name of readdirSync(folder).filter((name) => name.endsWith(".json")).sort()) {
    const description = JSON.parse(readFileSync(join(folder, name), "utf8")) as { schema: number; abi: { pointer_size: number }; types: Surface["types"] };
    if (description.schema !== 1) fail(`${name} has schema ${description.schema}, and this reads schema 1`);
    if (description.abi.pointer_size !== 8) continue; // WebAssembly.
    if (types !== undefined && !Bun.deepEquals(types, description.types)) fail(`${name} differs from the other platforms, so one table cannot serve them all`);
    types = description.types;
  }
  if (types === undefined) fail(`no description for a 64-bit platform in ${folder}`);

  const enums = new Map(Object.values(types).flatMap(({ prefix = "", values = {} }) => Object.entries(values).map(([value, number]) => [prefix + value, number] as const)));
  const include = join(source, "include", "ghostty", "vt");
  const headers = readdirSync(include, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".h")).sort();
  const text = headers.map((name) => readFileSync(join(include, name), "utf8")).join("\n");
  const { functions, constants } = parseHeader(text, enums);
  const version = ["MAJOR", "MINOR", "PATCH"].map((part) => {
    const name = `GHOSTTY_VT_VERSION_${part}`, value = constants.get(name) ?? fail(`the headers do not define ${name}`);
    constants.delete(name); // It is what tells releases apart, not part of what they offer.
    return value;
  }).join(".");
  return { version, functions, constants, types, callbackFields: parseCallbackFields(text, types) };
}

/** One fact that a caller may depend on. Not reported when the whole of `parent` came or went. */
interface Fact {
  readonly value: string;
  readonly parent?: string;
}

/** Whether a struct starts with its own size. Such a struct may grow: the library writes no more than the caller says it has room for. */
const grows = ({ kind, fields = {} }: Type): boolean => kind === "struct" && Object.keys(fields)[0] === "size";

function facts(surface: Surface): Map<string, Fact> {
  const all = new Map<string, Fact>();
  // Bit positions may move in any release. The bindings read them from the loaded library, so only the names and widths count.
  const text = (value: unknown): string => JSON.stringify(value, (key, inner) => (key === "lsb" ? undefined : inner));
  for (const [name, { returns, params }] of surface.functions) {
    all.set(`function ${name}`, { value: `${returns} (${params.map((param) => param.type).join(", ")})` });
  }
  for (const [name, value] of surface.constants) all.set(`constant ${name}`, { value: String(value) });
  for (const [name, type] of Object.entries(surface.types)) {
    const { fields = {}, values = {}, keys = {}, bits = {}, ...rest } = type;
    const parent = `${type.kind} ${name}`;
    all.set(parent, { value: text(grows(type) ? { ...rest, size: "may grow" } : rest) });
    for (const [field, { arms = {}, ...use }] of Object.entries(fields)) {
      const callback = surface.callbackFields.get(`${name}.${field}`); // The description would say "function" for any of them.
      all.set(`field ${name}.${field}`, { value: text(callback === undefined ? use : { ...use, elem: callback }), parent });
      for (const [arm, member] of Object.entries(arms)) all.set(`arm ${name}.${field}.${arm}`, { value: text(member), parent: `field ${name}.${field}` });
    }
    for (const [value, number] of Object.entries(values)) {
      const key = keys[value];
      all.set(`${key === undefined ? "value" : "key"} ${name}.${value}`, { value: text(key === undefined ? number : { number, ...key }), parent });
    }
    for (const [bit, use] of Object.entries(bits)) all.set(`bits ${name}.${bit}`, { value: text(use), parent });
  }
  return all;
}

export interface Comparison {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

/** What a program made for `before` finds when it meets `after`. Only additions are safe. */
export function compare(before: Surface, after: Surface): Comparison {
  const old = facts(before), now = facts(after);
  const missing = (from: Map<string, Fact>, to: Map<string, Fact>): string[] => {
    const whole = (fact: Fact): boolean => fact.parent !== undefined && (!to.has(fact.parent) || whole(from.get(fact.parent)!));
    return [...from].filter(([name, fact]) => !to.has(name) && !whole(fact)).map(([name]) => name).sort();
  };
  const changed: string[] = [];
  for (const [name, { value }] of old) {
    const other = now.get(name);
    if (other !== undefined && other.value !== value) changed.push(`${name}: ${value} -> ${other.value}`);
  }
  // An older program leaves a new field unset, or has no room for it, unless the field comes after the size that program gives.
  const unsafe = new Set<string>();
  for (const [name, type] of Object.entries(before.types)) {
    const next = after.types[name];
    if (type.kind !== "struct" || next?.kind !== "struct") continue;
    for (const [field, { offset }] of Object.entries(next.fields ?? {})) {
      if (type.fields?.[field] !== undefined || (grows(type) && offset >= type.size)) continue;
      unsafe.add(`field ${name}.${field}`);
      changed.push(`field ${name}.${field}: new at ${offset}, in a struct of ${type.size} bytes that ${grows(type) ? "may only grow at its end" : "may not grow"}`);
    }
  }
  return { added: missing(now, old).filter((name) => !unsafe.has(name)), removed: missing(old, now), changed: changed.sort() };
}
