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

/** A file's text from what `parseSpelled` read: two spaces of indent and a last newline. */
export const printSpelled = (value: unknown): string =>
  `${JSON.stringify(value, null, 2).replace(STRING, (_, quoted: string) => `"${readSpelled(quoted)}"`)}\n`;
