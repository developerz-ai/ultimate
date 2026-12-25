// A JSON Schema's change, member by member, for whoever stands on the other side of it. An `input`
// is judged by what it refuses: a value that was accepted and is not now. An `output` is judged by
// what its reader meets: a value that did not fit before, or a member that is gone. So the same
// change goes opposite ways, and an unclear one is `breaking` in both, saying what was not judged.

import { isJsonObject } from '@ultimat3/core';
import type { ManifestChange } from './diff-change';
import { armsOf, isUnion } from './diff-schema-arms';
import type { Facet } from './diff-schema-facets';
import {
  boundFacets,
  constraintFacet,
  listed,
  notJudged,
  ruleFacets,
  textFacets,
  typeFacet,
  unjudged,
  valueFacets,
} from './diff-schema-facets';
import type { SchemaObject } from './diff-schema-read';
import {
  ANNOTATIONS,
  asRead,
  holdsInstant,
  notUnderstood,
  refers,
  same,
  schemaOf,
  takesAnything,
  typesOf,
  without,
} from './diff-schema-read';
import { compareArms } from './diff-schema-union';
import type { Changes, SchemaDirection, Walk, Work } from './diff-schema-walk';
import { breaks, changesOnce, equal, judged, newWork } from './diff-schema-walk';

const DIALECT = '$schema';

/** The change between two schemas at `path`, one entry per member that moved. */
export function diffSchema(
  path: string,
  before: unknown,
  after: unknown,
  direction: SchemaDirection,
  work: Work = newWork(),
): Changes {
  if (same(before, after)) return [];
  if (!isJsonObject(before) || !isJsonObject(after)) {
    return judged(path, direction, [notJudged('schema')]);
  }
  // A reference reaches its target from anywhere, a `not` included, so no node can be read alone.
  if (refers(before) || refers(after)) return judged(path, direction, [notJudged('$ref')]);
  // The dialect every other keyword is read in, written at the root alone.
  const [dialect, next] = [before[DIALECT], after[DIALECT]];
  if (dialect !== undefined && next !== undefined && !same(dialect, next)) {
    return judged(path, direction, [notJudged(DIALECT)]);
  }
  const [was, now] = [without(before, [DIALECT]), without(after, [DIALECT])];
  const [from, to] = direction === 'output' ? [asRead(was), asRead(now)] : [was, now];
  return walkFrom(direction, work).compare(path, from, to, true);
}

function walkFrom(direction: SchemaDirection, work: Work): Walk {
  const walk: Walk = {
    direction,
    work,
    compare: (path, before, after, omittable = false) =>
      changesOnce(work, `${direction} ${omittable}`, path, before, after, () =>
        compare(walk, '', before, after, omittable),
      ),
    // As JSON: what text is read as is a question of the order, and asked there.
    within: (inner, outer) =>
      safely(direction === 'payload' ? walk : walkFrom('payload', work), inner, outer),
    safe: (before, after) => safely(walk, before, after),
  };
  return walk;
}

const safely = (walk: Walk, before: unknown, after: unknown): boolean =>
  !breaks(walk.compare('', before, after));

/** `omittable`: a value may be left out here, before and now, so its default is what it means. */
function compare(
  walk: Walk,
  path: string,
  from: unknown,
  to: unknown,
  omittable: boolean,
): Changes {
  if (equal(walk.work, from, to)) return [];
  const [before, after] = [schemaOf(from), schemaOf(to)];
  const moved = [
    ...(omittable && walk.direction !== 'output' ? defaultChange(path, before, after) : []),
    ...(same(without(before, ANNOTATIONS), without(after, ANNOTATIONS))
      ? []
      : compareConstraints(walk, path, before, after)),
  ];
  // Prose is only news where nothing else moved: a rule's text is in the description too.
  if (moved.some((change) => change.path === path)) return moved;
  return [
    ...ANNOTATIONS.filter((key) => !same(before[key] ?? null, after[key] ?? null)).map(
      (key): ManifestChange => ({ kind: 'internal', path, detail: `${key} changed` }),
    ),
    ...moved,
  ];
}

/** What a node refuses, prose aside: its rules, then its arms or its keywords. */
function compareConstraints(
  walk: Walk,
  path: string,
  before: SchemaObject,
  after: SchemaObject,
): Changes {
  const { direction } = walk;
  const unread = notUnderstood(before, after);
  if (unread !== undefined) return judged(path, direction, [unjudged(unread)]);
  return [
    ...judged(path, direction, ruleFacets(before, after)),
    ...(isUnion(before) || isUnion(after)
      ? compareArms(walk, path, armsOf(before), armsOf(after))
      : compareNode(walk, path, before, after)),
  ];
}

function defaultChange(path: string, before: SchemaObject, after: SchemaObject): Changes {
  const words = (schema: SchemaObject): string =>
    Object.hasOwn(schema, 'default') ? listed([schema['default']]) : 'none';
  const [was, now] = [words(before), words(after)];
  if (same(before['default'] ?? null, after['default'] ?? null) && was === now) return [];
  const detail = `default ${was} -> ${now}; a caller that leaves it out gets another value`;
  return [{ kind: 'breaking', path, detail }];
}

/** What the types alone say, where they say all there is; otherwise nothing. */
function wholeType(walk: Walk, before: SchemaObject, after: SchemaObject): Facet | undefined {
  const type = typeFacet(before, after);
  if (type === undefined) return undefined;
  const [any, anyNow] = [takesAnything(before), takesAnything(after)];
  // No JSON value is an instant, so one inside an object is news to a reader told of any value.
  if ((any || anyNow) && holdsInstant([before, after])) return { ...type, relation: 'other' };
  const text = ['integer', 'boolean'].some((name) => typesOf(before).has(name));
  if (anyNow && text && walk.direction === 'input') {
    const detail = `${type.detail}; one sent in a URL or a form is read as text now`;
    return { relation: 'other', detail };
  }
  return type.relation === 'other' || any || anyNow ? type : undefined;
}

/** Two nodes that are no union: each keyword on its own, then the members and the items. */
function compareNode(walk: Walk, path: string, before: SchemaObject, after: SchemaObject): Changes {
  const { direction, within } = walk;
  const whole = wholeType(walk, before, after);
  if (whole !== undefined) return judged(path, direction, [whole]);
  const type = typeFacet(before, after);
  const alike = (was: unknown, now: unknown): boolean => within(was, now) && within(now, was);
  const facets: readonly Facet[] = [
    ...(type === undefined ? [] : [type]),
    ...valueFacets(before, after),
    ...boundFacets(before, after),
    ...textFacets(before, after),
    ...['not', 'propertyNames'].flatMap((key) =>
      constraintFacet(before, after, key, (was, now) =>
        alike(was, now) ? undefined : notJudged(key),
      ),
    ),
    ...['oneOf', 'anyOf'].flatMap((key) =>
      constraintFacet(before, after, key, (was, now) =>
        sameArms(was, now, alike) ? undefined : notJudged(key),
      ),
    ),
  ];
  const both = (kind: string): boolean => [before, after].every((node) => typesOf(node).has(kind));
  return [
    ...judged(path, direction, facets),
    ...(both('object') ? compareMembers(walk, path, before, after) : []),
    ...(both('array') ? walk.compare(`${path}[]`, before['items'], after['items']) : []),
  ];
}

/** Two lists of schemas holding the same ones, each as often: `oneOf` counts how many fit. */
function sameArms(
  before: unknown,
  after: unknown,
  alike: (was: unknown, now: unknown) => boolean,
): boolean {
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) {
    return false;
  }
  const left = [...after];
  return before.every((arm) => {
    const at = left.findIndex((other) => alike(arm, other));
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

const namesIn = (value: unknown): ReadonlySet<string> =>
  new Set(Array.isArray(value) ? value.map(String) : []);

function compareMembers(
  walk: Walk,
  path: string,
  before: SchemaObject,
  after: SchemaObject,
): Changes {
  const { direction, within } = walk;
  const sent = direction !== 'output';
  const [members, nextMembers] = [schemaOf(before['properties']), schemaOf(after['properties'])];
  const [owed, nextOwed] = [namesIn(before['required']), namesIn(after['required'])];
  const [rest, nextRest] = [before['additionalProperties'], after['additionalProperties']];
  const changes: ManifestChange[] = [];
  const say = (name: string, facets: readonly Facet[]): void => {
    changes.push(...judged(`${path}.${name}`, direction, facets));
  };
  for (const [name, member] of Object.entries(members)) {
    if (Object.hasOwn(nextMembers, name)) {
      const omittable = !owed.has(name) && !nextOwed.has(name);
      changes.push(...walk.compare(`${path}.${name}`, member, nextMembers[name], omittable));
      continue;
    }
    // A reader loses it. A sender is refused, unless undeclared members are taken as they come.
    const taken = sent && nextRest !== false && within(member, nextRest);
    say(name, [{ relation: taken ? 'wider' : 'other', detail: 'member removed' }]);
  }
  for (const [name, member] of Object.entries(nextMembers)) {
    if (Object.hasOwn(members, name)) continue;
    const required = nextOwed.has(name) && !owed.has(name);
    if (sent && required) {
      say(name, [{ relation: 'narrower', detail: 'required member added' }]);
      continue;
    }
    // Sent before under that name: nothing to a closed object, anything to an open one. A reader
    // was told of undeclared members only where they have a schema, and then this one has to fit.
    const safe = sent
      ? rest === false || within(rest, member)
      : !isJsonObject(rest) || walk.safe(rest, member);
    changes.push({
      kind: safe ? 'additive' : 'breaking',
      path: `${path}.${name}`,
      detail: safe ? 'member added' : 'member added where an undeclared one could be anything',
    });
  }
  // `required` is a set of names, declared or not, and it was said already of a member that came
  // with its promise or left with it.
  for (const name of new Set([...owed, ...nextOwed])) {
    if (owed.has(name) === nextOwed.has(name)) continue;
    const [here, gone] = owed.has(name) ? [members, nextMembers] : [nextMembers, members];
    if (Object.hasOwn(here, name) && !Object.hasOwn(gone, name)) continue;
    say(name, [
      owed.has(name)
        ? { relation: 'wider', detail: 'member no longer required' }
        : { relation: 'narrower', detail: 'member now required' },
    ]);
  }
  return [...changes, ...compareUndeclared(walk, path, rest, nextRest)];
}

/** What `additionalProperties` says of the members no name is given for: a record's values. */
function compareUndeclared(walk: Walk, path: string, before: unknown, after: unknown): Changes {
  if (same(before ?? true, after ?? true)) return [];
  if (after === false) {
    return judged(path, walk.direction, [
      { relation: 'narrower', detail: 'undeclared members refused' },
    ]);
  }
  // A reader ignores the members it was not told of, so allowing them tells it nothing new.
  if (before === false) {
    return [{ kind: 'additive', path, detail: 'undeclared members allowed' }];
  }
  return walk.compare(`${path}.*`, before, after);
}
