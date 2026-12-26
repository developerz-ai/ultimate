// The catalog half of `x merge-driver`: a three-way merge of the JSON, key by key. Lines cannot do
// it — the entry before an addition gains a comma on both sides. Two values for one key stay a
// conflict: which wording ships is a decision, and this file does not make decisions.

import { isJsonObject } from '@ultimat3/core';
import type { JsonObject } from './json-merge';
import { sortJsonDeep } from './json-merge';
import { parseSpelled, printSpelled, readDeep, repeatsKey, spellings } from './json-spelled';

const CONFLICT = Symbol('conflict');
const ABSENT = Symbol('absent');

const same = (a: unknown, b: unknown): boolean => Bun.deepEquals(a, b, true);

/** Whose value stands: the one side that changed it, ours when both agree, none when they do not. */
function winner(base: unknown, ours: unknown, theirs: unknown): 'ours' | 'theirs' | undefined {
  if (same(ours, theirs) || same(theirs, base)) return 'ours';
  return same(ours, base) ? 'theirs' : undefined;
}

function mergeValue(base: unknown, ours: unknown, theirs: unknown): unknown {
  const sides = { ours, theirs };
  const spelled = winner(base, ours, theirs);
  if (spelled !== undefined) return sides[spelled];
  if (isJsonObject(ours) && isJsonObject(theirs)) {
    return mergeObject(isJsonObject(base) ? base : {}, ours, theirs);
  }
  // One side only spelled the words anew: the other side's change, a deletion too, is what stands.
  const said = winner(readDeep(base), readDeep(ours), readDeep(theirs));
  return said === undefined ? CONFLICT : sides[said];
}

/** One side of a merge: its keys by what they say, since a key respelled is the same key. */
interface Side {
  readonly keys: ReadonlyMap<string, string>;
  readonly value: (key: string) => unknown;
}

function sideOf(object: JsonObject): Side {
  const keys = spellings(object);
  return {
    keys,
    value: (key) => {
      const spelled = keys.get(key);
      return spelled === undefined ? ABSENT : object[spelled];
    },
  };
}

/** How a merged key is spelled: as the side that has it, or as the one that respelled it. */
function spellingOf(key: string, base: Side, ours: Side, theirs: Side): string | undefined {
  const [b, o, t] = [base.keys.get(key), ours.keys.get(key), theirs.keys.get(key)];
  if (o === undefined || t === undefined) return o ?? t;
  const side = winner(b, o, t);
  return side === undefined ? undefined : { ours: o, theirs: t }[side];
}

function mergeObject(base: JsonObject, ours: JsonObject, theirs: JsonObject): unknown {
  const [b, o, t] = [sideOf(base), sideOf(ours), sideOf(theirs)];
  const merged: [string, unknown][] = [];
  for (const key of new Set([...o.keys.keys(), ...t.keys.keys()])) {
    const value = mergeValue(b.value(key), o.value(key), t.value(key));
    if (value === CONFLICT) return CONFLICT;
    if (value === ABSENT) continue;
    // Which of two new spellings stays is not this file's to say.
    const spelled = spellingOf(key, b, o, t);
    if (spelled === undefined) return CONFLICT;
    merged.push([spelled, value]);
  }
  return Object.fromEntries(merged);
}

/** One version of the file. The merge goes by its keys, so none of them may be there twice. */
function parsed(text: string): JsonObject | undefined {
  const json = text.trim() === '' ? '{}' : text;
  const object = parseSpelled(json);
  return object === undefined || repeatsKey(json) ? undefined : object;
}

const isSortedDeep = (value: unknown): boolean =>
  JSON.stringify(value) === JSON.stringify(sortJsonDeep(value));

/**
 * The merged catalog as `x g` prints one, every string as its side spelled it, or `undefined` when a
 * version is not JSON or holds one key on two lines, or two sides disagree on a key: the caller then merges the text, with markers.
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
