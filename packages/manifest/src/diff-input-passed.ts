// What 33.2.0 asked of an input before it called a change breaking, word for word: a gate that was
// green stays green in a minor, and one that was red is not talked down. Parked in
// `scripts/lib/next-breaks-list.ts`.

import { canonicalJson, isJsonObject } from '@ultimat3/core';

type Node = Readonly<Record<string, unknown>>;

/** The words an `enum` gained, and the member that lists them. */
export interface GrownEnum {
  readonly path: string;
  readonly words: readonly string[];
}

const same = (left: unknown, right: unknown): boolean =>
  canonicalJson(left) === canonicalJson(right);

const names = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Whether `after` is the closed object `before` with members added, and nothing newly required. */
export function onlyAddsOptionalMembers(before: unknown, after: unknown): boolean {
  if (!isJsonObject(before) || !isJsonObject(after)) return false;
  if (before['additionalProperties'] !== false) return false;
  const { properties: members, required, ...rest } = before;
  const { properties: nextMembers, required: nextRequired, ...nextRest } = after;
  if (!isJsonObject(members) || !isJsonObject(nextMembers) || !same(rest, nextRest)) return false;
  const owed = new Set(names(required));
  return (
    Object.entries(members).every(
      ([name, member]) => Object.hasOwn(nextMembers, name) && same(member, nextMembers[name]),
    ) && names(nextRequired).every((name) => owed.has(name))
  );
}

const REF_KEYWORDS = new Set(['$ref', '$dynamicRef', '$recursiveRef']);

/** Whether a node refers anywhere: it can reach a list that grew from where it excludes. */
export const refersAnywhere = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(refersAnywhere)
    : isJsonObject(value) &&
      Object.keys(value).some((key) => REF_KEYWORDS.has(key) || refersAnywhere(value[key]));

/** Keywords whose value is a schema, or a list of them, that a payload must satisfy. */
const SCHEMAS = new Set(['items', 'additionalProperties', 'prefixItems', 'anyOf', 'allOf']);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties']);

/** The `enum` lists that grew, position by position; `undefined` where anything else moved. */
export function grownEnums(
  path: string,
  before: unknown,
  after: unknown,
): readonly GrownEnum[] | undefined {
  if (!isJsonObject(before) || !isJsonObject(after)) return same(before, after) ? [] : undefined;
  return each(before, after, (key, was, now) => {
    if (key === 'enum' && Array.isArray(was) && Array.isArray(now)) return grown(path, was, now);
    if (SCHEMAS.has(key)) {
      const at = key === 'items' ? `${path}[]` : path;
      if (!Array.isArray(was) || !Array.isArray(now)) return grownEnums(at, was, now);
      if (was.length !== now.length) return undefined;
      return joined(was.map((item, index) => grownEnums(at, item, now[index])));
    }
    if (SCHEMA_MAPS.has(key) && isJsonObject(was) && isJsonObject(now)) {
      return each(was, now, (name, one, other) => grownEnums(`${path}.${name}`, one, other));
    }
    return same(was, now) ? [] : undefined;
  });
}

const joined = (
  results: readonly (readonly GrownEnum[] | undefined)[],
): readonly GrownEnum[] | undefined =>
  results.includes(undefined) ? undefined : results.flatMap((result) => result ?? []);

/** `ask` of every key the two share, where they share them all. */
function each(
  before: Node,
  after: Node,
  ask: (key: string, was: unknown, now: unknown) => readonly GrownEnum[] | undefined,
): readonly GrownEnum[] | undefined {
  const keys = Object.keys(before).sort();
  if (!same(keys, Object.keys(after).sort())) return undefined;
  return joined(keys.map((key) => ask(key, before[key], after[key])));
}

function grown(
  path: string,
  before: readonly unknown[],
  after: readonly unknown[],
): readonly GrownEnum[] | undefined {
  const [old, offered] = [before, after].map((values) => new Set(values.map(canonicalJson)));
  if (old === undefined || offered === undefined) return undefined;
  if (![...old].every((value) => offered.has(value))) return undefined;
  const words = [...offered].filter((value) => !old.has(value));
  return words.length === 0 ? [] : [{ path, words }];
}
