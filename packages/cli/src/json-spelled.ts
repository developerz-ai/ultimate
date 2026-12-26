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

/** Whether an object anywhere in `value` holds one key twice, in two spellings. */
export const holdsTwins = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(holdsTwins)
    : isJsonObject(value) &&
      (spellings(value).size < Object.keys(value).length || Object.values(value).some(holdsTwins));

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
