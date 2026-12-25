// A schema that refers into itself (`$ref`), which `t` never writes and another library's may. A
// reference reaches its target from anywhere, so no node of it can be read alone, and only two
// answers can be given of the whole: the same words in another order, and a closed object that takes
// one more optional member, as every such object does.

import { canonicalJson, isJsonObject } from '@ultimat3/core';
import { notJudged } from './diff-schema-facets';
import type { SchemaObject } from './diff-schema-read';
import { same, schemaOf, without } from './diff-schema-read';
import type { Changes, SchemaDirection } from './diff-schema-walk';
import { judged } from './diff-schema-walk';

export function diffReferring(
  path: string,
  before: SchemaObject,
  after: SchemaObject,
  direction: SchemaDirection,
): Changes {
  if (same(anyOrder(before), anyOrder(after))) return [];
  if (direction !== 'output' && onlyAddsOptionalMembers(before, after)) {
    return [{ kind: 'additive', path, detail: 'input gained optional members' }];
  }
  return judged(path, direction, [notJudged('$ref')]);
}

/** The schema with each `enum` in one order: a list of values says the same in any. */
function anyOrder(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(anyOrder);
  if (!isJsonObject(schema)) return schema;
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      key === 'enum' && Array.isArray(value) ? value.map(canonicalJson).sort() : anyOrder(value),
    ]),
  );
}

const MEMBERS = ['properties', 'required'];
const namesIn = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** Whether `after` is the closed object `before` with members added, and nothing newly required. */
function onlyAddsOptionalMembers(before: SchemaObject, after: SchemaObject): boolean {
  if (before['additionalProperties'] !== false) return false;
  if (!same(without(before, MEMBERS), without(after, MEMBERS))) return false;
  const [members, next] = [schemaOf(before['properties']), schemaOf(after['properties'])];
  const owed = new Set(namesIn(before['required']));
  return (
    Object.entries(members).every(
      ([name, member]) => Object.hasOwn(next, name) && same(member, next[name]),
    ) && namesIn(after['required']).every((name) => owed.has(name))
  );
}
