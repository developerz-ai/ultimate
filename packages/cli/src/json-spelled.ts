// A JSON file read and written back with every string as its author spelled it. `JSON.parse` and
// then `JSON.stringify` turn a `\u00a0` somebody wrote out on purpose into the character nobody can
// see, on every line of the file, whoever changed what.

import { isJsonObject } from '@ultimat3/core';
import type { JsonObject } from './json-merge';

/**
 * A string literal, and what stands between its quotes. In valid JSON the last quote is always there.
 * The pattern does not insist on it, or a text without it is tried again from each quote before it.
 */
const STRING = /"([^"\\]*(?:\\.[^"\\]*)*)"?/g;

/** The object in `text`, every key and string as SPELLED; `undefined` when it holds no object. */
export function parseSpelled(text: string): JsonObject | undefined {
  try {
    if (!isJsonObject(JSON.parse(text))) return undefined;
  } catch {
    // Not JSON is an answer here: each caller says what it does with such a file.
    return undefined;
  }
  return JSON.parse(text.replace(STRING, (_, spelled: string) => JSON.stringify(spelled)));
}

/** The string that `spelled` stands for. */
export const readSpelled = (spelled: string): string => JSON.parse(`"${spelled}"`);

/** `value` with every key and string in it as `JSON.parse` says it: what two spellings share. */
export function readDeep(value: unknown): unknown {
  if (typeof value === 'string') return readSpelled(value);
  if (Array.isArray(value)) return value.map(readDeep);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, held]) => [readSpelled(key), readDeep(held)]),
  );
}

/** Each key of `side` by what it says, with how it is spelled there. The last of two stands. */
export const spellings = (side: JsonObject): ReadonlyMap<string, string> =>
  new Map(Object.keys(side).map((key) => [readSpelled(key), key]));

const keysIn = (value: unknown): number => {
  if (typeof value !== 'object' || value === null) return 0;
  const held = Object.values(value).reduce<number>((sum, one) => sum + keysIn(one), 0);
  return Array.isArray(value) ? held : held + Object.keys(value).length;
};

/**
 * Whether an object anywhere in `text`, which is JSON, has one key on two lines, spelled alike or
 * not. Counted in the text, since `JSON.parse` keeps the last of them and says nothing.
 */
export function repeatsKey(text: string): boolean {
  let keys = 0;
  for (const match of text.matchAll(STRING)) {
    let next = match.index + match[0].length;
    while (/\s/.test(text[next] ?? '')) next += 1;
    if (text[next] === ':') keys += 1;
  }
  return keys > keysIn(JSON.parse(text));
}

/** `value` with its keys spelled as `like` spells them, where `like` has them. */
export function keysSpelledAs(value: JsonObject, like: JsonObject): JsonObject {
  const known = spellings(like);
  return Object.fromEntries(
    Object.entries(value).map(([key, held]) => {
      const spelled = known.get(readSpelled(key)) ?? key;
      const there = Object.hasOwn(like, spelled) ? like[spelled] : undefined;
      const inner = isJsonObject(held) && isJsonObject(there) ? keysSpelledAs(held, there) : held;
      return [spelled, inner];
    }),
  );
}

/** A file's text from what `parseSpelled` read: two spaces of indent and a last newline. */
export const printSpelled = (value: unknown): string =>
  `${JSON.stringify(value, null, 2).replace(STRING, (_, quoted: string) => `"${readSpelled(quoted)}"`)}\n`;
