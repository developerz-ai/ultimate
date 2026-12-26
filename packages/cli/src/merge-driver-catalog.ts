// The catalog half of `x merge-driver`: a three-way merge of the JSON, key by key. Lines cannot do
// it — the entry before an addition gains a comma on both sides. Two values for one key stay a
// conflict: which wording ships is a decision, and this file does not make decisions.

import { isJsonObject } from '@ultimat3/core';
import type { JsonObject } from './json-merge';
import { sortJsonDeep } from './json-merge';
import { parseSpelled, printSpelled, readSpelled } from './json-spelled';

const CONFLICT = Symbol('conflict');
const ABSENT = Symbol('absent');

const same = (a: unknown, b: unknown): boolean => Bun.deepEquals(a, b, true);

/** Whose value stands: the one side that changed it, ours when both agree, none when they do not. */
function winner(base: unknown, ours: unknown, theirs: unknown): 'ours' | 'theirs' | undefined {
  if (same(ours, theirs) || same(theirs, base)) return 'ours';
  return same(ours, base) ? 'theirs' : undefined;
}

const read = (value: unknown): unknown => (typeof value === 'string' ? readSpelled(value) : value);

function mergeValue(base: unknown, ours: unknown, theirs: unknown): unknown {
  const sides = { ours, theirs };
  const spelled = winner(base, ours, theirs);
  if (spelled !== undefined) return sides[spelled];
  if (isJsonObject(ours) && isJsonObject(theirs)) {
    return mergeObject(isJsonObject(base) ? base : {}, ours, theirs);
  }
  // One side only spelled the words anew: the other side's change is the wording.
  const said = winner(read(base), read(ours), read(theirs));
  return said === undefined ? CONFLICT : sides[said];
}

function mergeObject(base: JsonObject, ours: JsonObject, theirs: JsonObject): unknown {
  const merged: [string, unknown][] = [];
  for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
    const at = (side: JsonObject): unknown => (Object.hasOwn(side, key) ? side[key] : ABSENT);
    const value = mergeValue(at(base), at(ours), at(theirs));
    if (value === CONFLICT) return CONFLICT;
    if (value !== ABSENT) merged.push([key, value]);
  }
  // One key in two spellings is one key, and which of its two lines stays is not this file's to say.
  if (new Set(merged.map(([key]) => readSpelled(key))).size < merged.length) return CONFLICT;
  return Object.fromEntries(merged);
}

const parsed = (text: string): JsonObject | undefined =>
  parseSpelled(text.trim() === '' ? '{}' : text);

const isSortedDeep = (value: unknown): boolean =>
  JSON.stringify(value) === JSON.stringify(sortJsonDeep(value));

/**
 * The merged catalog as `x g` prints one, every string as its side spelled it, or `undefined` when a
 * side is not JSON or two sides disagree on a key: the caller then merges the text, with markers.
 * Sorted where both sides were, which is every catalog a generator wrote, so the merge order leaves
 * no trace; a hand-grouped catalog keeps its order, the other side's new keys after it.
 */
export function mergeCatalogText(base: string, ours: string, theirs: string): string | undefined {
  const [b, o, t] = [parsed(base), parsed(ours), parsed(theirs)];
  if (b === undefined || o === undefined || t === undefined) return undefined;
  const merged = mergeObject(b, o, t);
  if (merged === CONFLICT) return undefined;
  const value = isSortedDeep(o) && isSortedDeep(t) ? sortJsonDeep(merged) : merged;
  return printSpelled(value);
}
