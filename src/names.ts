// The library's enums as strings, named as in the rest of these bindings: NUMPAD_PAGE_UP is "numpadPageUp".
import { GhosttyError } from "./error.ts";

type Camel<S extends string> = S extends `${infer First}_${infer Rest}` ? `${Lowercase<First>}${Capitalize<Camel<Rest>>}` : Lowercase<S>;
type Table = Readonly<Record<string, number>>;

/** The names that belong to a generated table. */
export type NameOf<T extends Table> = Camel<keyof T & string>;

export interface Names<N extends string> {
  /** The library's number for a name. Throws for anything else, saying what `what` can be. */
  number(name: N, what: string): number;
  /** The name of a number the library gave, or `otherwise` for one that a later version added. */
  name(number: number, otherwise: N): N;
}

export const camel = (name: string): string => name.toLowerCase().replace(/_(.)/g, (_, next: string) => next.toUpperCase());

/** `rename` is for tables whose names here are not simply in camelCase. */
export function names<N extends string>(table: Table, rename: (name: string) => string = camel): Names<N> {
  const numbers = new Map<unknown, number>(), byNumber = new Map<number, N>();
  for (const [key, number] of Object.entries(table)) {
    numbers.set(rename(key), number);
    byNumber.set(number, rename(key) as N);
  }
  return {
    number(name, what) {
      const number = numbers.get(name);
      if (number !== undefined) return number;
      const known = numbers.size > 15 ? "one of the names its type lists" : `one of ${[...numbers.keys()].join(", ")}`;
      throw new GhosttyError("InvalidValue", `${what} must be ${known}, not ${String(name)}`);
    },
    name: (number, otherwise) => byNumber.get(number) ?? otherwise,
  };
}
