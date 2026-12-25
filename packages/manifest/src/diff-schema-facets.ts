// One keyword at a time: did it let more through, less, or something else? A node lets a value
// through when EVERY keyword does, so a node whose keywords are all `wider` or unchanged is wider,
// and one `narrower` among them is enough to refuse something. Which of the two breaks a caller is
// the direction's question, asked in `diff-schema.ts`.

import { canonicalJson } from '@ultimat3/core';
import type { SchemaObject } from './diff-schema-read';
import {
  INSTANT,
  PATTERN_FLAGS,
  rulesOf,
  same,
  schemaOf,
  typesOf,
  typeWords,
  valuesOf,
} from './diff-schema-read';

/** `other`: neither, or not known to be either. */
export type Relation = 'wider' | 'narrower' | 'other';

export interface Facet {
  readonly relation: Relation;
  readonly detail: string;
}

/** `what` in words, where no keyword alone is what moved. */
export const unjudged = (what: string): Facet => ({
  relation: 'other',
  detail: `${what} changed; not judged, so counted as breaking`,
});

export const notJudged = (keyword: string): Facet => unjudged(`\`${keyword}\``);

/** The arm that reads a value may be another one now, and answer something else for it. */
export const READ_APART: Facet = {
  relation: 'other',
  detail: 'a value may be read by another variant now; not judged, so counted as breaking',
};

const MAX_LISTED = 5;
const MAX_WORDS = 80;

/** Values in a sentence: quoted, bounded in number and in length. */
export function listed(values: readonly unknown[]): string {
  const words = values.slice(0, MAX_LISTED).map((value) => {
    const clip = (text: string): string =>
      text.length > MAX_WORDS ? `${text.slice(0, MAX_WORDS)}…` : text;
    return typeof value === 'string'
      ? JSON.stringify(clip(value))
      : clip(JSON.stringify(value) ?? 'none');
  });
  const more = values.length - words.length;
  return `${words.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Two lists compared as sets: what left narrows, what arrived widens. */
function setFacets(noun: string, before: readonly unknown[], after: readonly unknown[]): Facet[] {
  const missing = (from: readonly unknown[], among: readonly unknown[]): readonly unknown[] => {
    const held = new Set(among.map(canonicalJson));
    return from.filter((value) => !held.has(canonicalJson(value)));
  };
  const [added, removed] = [missing(after, before), missing(before, after)];
  const s = (values: readonly unknown[]): string => (values.length === 1 ? noun : `${noun}s`);
  return [
    ...(added.length === 0
      ? []
      : [{ relation: 'wider' as const, detail: `${s(added)} added: ${listed(added)}` }]),
    ...(removed.length === 0
      ? []
      : [{ relation: 'narrower' as const, detail: `${s(removed)} removed: ${listed(removed)}` }]),
  ];
}

export function typeFacet(before: SchemaObject, after: SchemaObject): Facet | undefined {
  const [was, now] = [typesOf(before), typesOf(after)];
  const kept = [...was].every((name) => now.has(name));
  const nothingNew = [...now].every((name) => was.has(name));
  if (kept && nothingNew) return undefined;
  // An instant gained reaches code that read text, and one lost is text where a `Date` was.
  const instants = was.has(INSTANT) !== now.has(INSTANT);
  return {
    relation: instants ? 'other' : kept ? 'wider' : nothingNew ? 'narrower' : 'other',
    detail: `type ${typeWords(was)} -> ${typeWords(now)}`,
  };
}

export function valueFacets(before: SchemaObject, after: SchemaObject): readonly Facet[] {
  const [was, now] = [valuesOf(before), valuesOf(after)];
  if (was !== undefined && now !== undefined) return setFacets('value', was, now);
  if (was !== undefined) {
    return [{ relation: 'wider', detail: `no longer limited to ${listed(was)}` }];
  }
  return now === undefined ? [] : [{ relation: 'narrower', detail: `limited to ${listed(now)}` }];
}

/** A bound, the type it reads, and what its absence means. */
const BOUNDS = [
  ['minLength', 'string', 0],
  ['maxLength', 'string', Number.POSITIVE_INFINITY],
  ['minItems', 'array', 0],
  ['maxItems', 'array', Number.POSITIVE_INFINITY],
  ['minimum', 'integer', Number.NEGATIVE_INFINITY],
  ['maximum', 'integer', Number.POSITIVE_INFINITY],
] as const;

/** An integer's safe range is its type's own, published or not: no bound of the author's. */
function boundOf(schema: SchemaObject, key: string, none: number): number {
  const value = schema[key];
  if (typeof value !== 'number') return none;
  const own = !typesOf(schema).has('fraction') && Math.abs(value) === Number.MAX_SAFE_INTEGER;
  return own ? none : value;
}

/** What a bound measures of a value: its characters as `minLength` counts them, its items, itself. */
function sizeOf(value: unknown, key: string): number | undefined {
  if (key.endsWith('Length')) return typeof value === 'string' ? [...value].length : undefined;
  if (key.endsWith('Items')) return Array.isArray(value) ? value.length : undefined;
  return typeof value === 'number' ? value : undefined;
}

export function boundFacets(before: SchemaObject, after: SchemaObject): readonly Facet[] {
  // A list of values against a bound: the list is what is limited, if every value is inside.
  const [listedWas, listedNow] = [valuesOf(before), valuesOf(after)];
  const values =
    listedWas === undefined ? listedNow : listedNow === undefined ? listedWas : undefined;
  const open = listedWas === undefined ? before : after;
  // No format takes an empty string, which `t.uuid` leaves unsaid and `t.string` publishes.
  const saidByFormat = [before, after].some(
    (node) => node['minLength'] === undefined && typeof node['format'] === 'string',
  );
  return BOUNDS.flatMap(([key, type, none]): readonly Facet[] => {
    const numeric = type === 'integer' && [before, after].every((n) => typesOf(n).has('fraction'));
    if (!numeric && ![before, after].every((node) => typesOf(node).has(type))) return [];
    if (values !== undefined) {
      const bound = boundOf(open, key, none);
      const inside = (size: number): boolean =>
        key.startsWith('min') ? size >= bound : size <= bound;
      if (values.every((value) => inside(sizeOf(value, key) ?? bound))) return [];
    }
    const [was, now] = [boundOf(before, key, none), boundOf(after, key, none)];
    if (was === now || (key === 'minLength' && Math.max(was, now) === 1 && saidByFormat)) return [];
    const words = (value: number): string => (value === none ? 'none' : String(value));
    const tighter = key.startsWith('min') ? now > was : now < was;
    return [
      {
        relation: tighter ? 'narrower' : 'wider',
        detail: `${key} ${words(was)} -> ${words(now)}`,
      },
    ];
  });
}

/** A constraint that stands alone: gained it narrows, dropped it widens. */
export function constraintFacet(
  before: SchemaObject,
  after: SchemaObject,
  keyword: string,
  changed: (was: unknown, now: unknown) => Facet | undefined,
): readonly Facet[] {
  const [had, has] = [Object.hasOwn(before, keyword), Object.hasOwn(after, keyword)];
  if (!had && !has) return [];
  if (had && has) {
    const facet = changed(before[keyword], after[keyword]);
    return facet === undefined ? [] : [facet];
  }
  const value = (had ? before : after)[keyword];
  const words = typeof value === 'string' ? ` ${listed([value])}` : '';
  return [
    had
      ? { relation: 'wider', detail: `${keyword}${words} removed` }
      : { relation: 'narrower', detail: `${keyword}${words} added` },
  ];
}

export function textFacets(before: SchemaObject, after: SchemaObject): readonly Facet[] {
  if (![before, after].every((node) => typesOf(node).has('string'))) return [];
  return [
    ...constraintFacet(before, after, 'format', (was, now) =>
      same(was, now)
        ? undefined
        : { relation: 'other', detail: `format ${listed([was])} -> ${listed([now])}` },
    ),
    ...constraintFacet(before, after, 'pattern', (was, now) =>
      same(was, now) && same(before[PATTERN_FLAGS] ?? '', after[PATTERN_FLAGS] ?? '')
        ? undefined
        : notJudged('pattern'),
    ),
  ];
}

/** `.refine()` predicates, by their published declaration: every one has to hold, in any order. */
export function ruleFacets(before: SchemaObject, after: SchemaObject): readonly Facet[] {
  const moved = (from: readonly unknown[], among: readonly unknown[]): readonly SchemaObject[] =>
    from.filter((rule) => !among.some((other) => same(rule, other))).map(schemaOf);
  const [was, now] = [rulesOf(before), rulesOf(after)];
  const [lost, gained] = [moved(was, now), moved(now, was)];
  const sameName = (rule: SchemaObject, among: readonly SchemaObject[]): boolean =>
    among.some((other) => same(rule['name'], other['name']));
  const facets = (
    relation: Relation,
    verb: string,
    some: readonly SchemaObject[],
    others: readonly SchemaObject[],
  ): readonly Facet[] =>
    some
      .filter((rule) => !sameName(rule, others))
      .map((rule) => ({ relation, detail: `rule ${verb}: ${listed([rule['message']])}` }));
  return [
    // The predicate is code, and its declaration moved: stricter or looser is not in the file.
    ...lost
      .filter((rule) => sameName(rule, gained))
      .map((rule) => unjudged(`rule ${listed([rule['name']])}`)),
    ...facets('narrower', 'added', gained, lost),
    ...facets('wider', 'removed', lost, gained),
  ];
}
