// TEST-ONLY: schemas as data for `verify-contract-wire.test.ts`. A spec builds the `t` schema, one
// edit of it is what an author does, and it says what a reader of that schema was promised.

import { isJsonObject } from '@ultimat3/core';
import { entity, text, uuid } from '@ultimat3/entity';
import { type AnySchema, t } from '@ultimat3/schema';

export type Random = () => number;
type Some<T> = readonly [T, ...T[]];
export type Spec =
  | { readonly k: 'text' | 'date' | 'number' | 'boolean' | 'any' | 'row' }
  | { readonly k: 'word'; readonly words: Some<string> }
  | { readonly k: 'list' | 'record' | 'nullable'; readonly of: Spec }
  | { readonly k: 'union'; readonly arms: Some<Spec> }
  | { readonly k: 'object'; readonly members: Members; readonly loose: string };
type Members = Readonly<Record<string, Spec>>;

export const AT = '2026-03-04T05:06:07.089Z';
const post = entity('wire_proof_posts', { columns: { id: uuid().primaryKey(), title: text() } });
export const ROW = { id: '3b241101-e2bb-4255-8caf-4136c566a962', title: 'x' };

export function schemaOf(spec: Spec): AnySchema {
  switch (spec.k) {
    case 'text':
      return t.string;
    case 'date':
      return t.date;
    case 'number':
      return t.number;
    case 'boolean':
      return t.boolean;
    case 'any':
      return t.json();
    case 'row':
      return post.$schema;
    case 'word':
      return t.enum(spec.words);
    case 'list':
      return t.array(schemaOf(spec.of));
    case 'record':
      return t.record(schemaOf(spec.of));
    case 'nullable':
      return t.nullable(schemaOf(spec.of));
    case 'union': {
      const [first, ...rest] = spec.arms;
      return t.union(schemaOf(first), ...rest.map(schemaOf));
    }
    case 'object':
      return t.object(
        Object.fromEntries(
          Object.entries(spec.members).map(([name, member]) => {
            const schema = schemaOf(member);
            return [name, spec.loose.includes(name) ? t.optional(schema) : schema];
          }),
        ),
      );
  }
}

export function seeded(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(random: Random, items: Some<T>): T =>
  items[Math.floor(random() * items.length)] ?? items[0];
/** `items` as a list that has a first, or `fallback` alone. */
const some = <T>(items: readonly T[], fallback: T): Some<T> => {
  const [first, ...rest] = items;
  return first === undefined ? [fallback] : [first, ...rest];
};
export const NAMES = ['a', 'b', 'c'] as const;

const leaf = (random: Random): Spec =>
  pick<Spec>(random, [
    { k: 'text' },
    { k: 'text' },
    { k: 'date' },
    { k: 'number' },
    { k: 'boolean' },
    { k: 'any' },
    { k: 'word', words: ['x'] },
    { k: 'word', words: ['x', '1'] },
  ]);

export function objectSpec(random: Random, depth: number): Spec {
  const names = NAMES.filter(() => random() < 0.6);
  return {
    k: 'object',
    members: Object.fromEntries(names.map((name) => [name, specOf(random, depth - 1)])),
    loose: names.filter(() => random() < 0.4).join(''),
  };
}

function specOf(random: Random, depth: number): Spec {
  const roll = random();
  if (depth <= 0 || roll < 0.35) return leaf(random);
  if (roll < 0.55) return objectSpec(random, depth);
  if (roll < 0.65) return { k: 'list', of: specOf(random, depth - 1) };
  if (roll < 0.7) return { k: 'record', of: specOf(random, depth - 1) };
  if (roll < 0.76) return { k: 'nullable', of: leaf(random) };
  const arm = (): Spec => {
    const kind = random();
    if (kind < 0.55) return objectSpec(random, depth);
    // A list beside a plain value: one text of a URL is a list of one.
    return kind < 0.7 ? { k: 'list', of: leaf(random) } : leaf(random);
  };
  return { k: 'union', arms: random() < 0.3 ? [arm(), arm(), arm()] : [arm(), arm()] };
}

/** Every list of words that holds `from`, with `to` for it: one constant used in many places. */
function reworded(spec: Spec, from: string, to: Some<string>): Spec {
  const again = (inner: Spec): Spec => reworded(inner, from, to);
  if (spec.k === 'word') {
    const words = spec.words.flatMap((word) => (word === from ? to : [word]));
    return { k: 'word', words: some([...new Set(words)], from) };
  }
  if (spec.k === 'union') return { k: 'union', arms: some(spec.arms.map(again), spec.arms[0]) };
  if (spec.k === 'object') {
    const members = Object.entries(spec.members).map(([name, one]) => [name, again(one)] as const);
    return { ...spec, members: Object.fromEntries(members) };
  }
  return 'of' in spec ? { ...spec, of: again(spec.of) } : spec;
}

/** One change an author makes, somewhere in it. `rows`: an entity's row may join an object. */
export function edited(random: Random, spec: Spec, depth: number, rows: boolean): Spec {
  if (depth === 3 && random() < 0.12) {
    return reworded(spec, 'x', pick<Some<string>>(random, [['x', '1'], ['x', 'y'], ['y']]));
  }
  const again = (inner: Spec): Spec => edited(random, inner, depth - 1, rows);
  if (spec.k !== 'object' && random() < 0.15) {
    const other = leaf(random);
    return { k: 'union', arms: random() < 0.5 ? [spec, other] : [other, spec] };
  }
  if (spec.k === 'object') return editedObject(random, spec, depth, rows);
  if (spec.k === 'union') {
    const [first, ...rest] = spec.arms;
    const roll = random();
    if (roll < 0.25) return { k: 'union', arms: some([...rest, first], first) };
    if (roll < 0.4) return { k: 'union', arms: some(rest, first) };
    const at = Math.floor(random() * spec.arms.length);
    return {
      k: 'union',
      arms: some(
        spec.arms.map((arm, index) => (index === at ? again(arm) : arm)),
        first,
      ),
    };
  }
  if ('of' in spec) return { ...spec, of: again(spec.of) };
  return random() < 0.2 ? { k: 'nullable', of: spec } : leaf(random);
}

function editedObject(
  random: Random,
  spec: Extract<Spec, { k: 'object' }>,
  depth: number,
  rows: boolean,
): Spec {
  const name = pick(random, NAMES);
  const { [name]: member, ...others } = spec.members;
  const loose = spec.loose.replace(name, '');
  if (member === undefined) {
    const joined: Spec = rows && random() < 0.3 ? { k: 'row' } : specOf(random, depth - 1);
    return {
      ...spec,
      members: { ...spec.members, [name]: joined },
      loose: random() < 0.6 ? `${loose}${name}` : loose,
    };
  }
  const roll = random();
  if (roll < 0.12) return { ...spec, members: others, loose };
  if (roll < 0.24) return { ...spec, loose: loose === spec.loose ? `${loose}${name}` : loose };
  const next = edited(random, member, depth - 1, rows);
  return { ...spec, members: { ...spec.members, [name]: next } };
}

/** A value written for any of `specs`, so the edges of both sides are met. */
export function valueFor(random: Random, specs: Some<Spec>): unknown {
  const spec = pick(random, specs);
  switch (spec.k) {
    case 'text':
      return pick(random, ['x', '1', 'y', AT]);
    case 'date':
      return new Date(AT);
    case 'number':
      return pick(random, [0, 1, 7]);
    case 'boolean':
      return random() < 0.5;
    case 'any':
      return pick<unknown>(random, ['x', 1, null, AT, { a: AT }]);
    case 'row':
      return ROW;
    case 'word':
      return pick(random, spec.words);
    case 'nullable':
      return random() < 0.3 ? null : valueFor(random, [spec.of]);
    case 'union':
      return valueFor(random, spec.arms);
    case 'list':
    case 'record': {
      const { k } = spec;
      const inner = specs.flatMap((other) =>
        (other.k === 'list' || other.k === 'record') && other.k === k ? [other.of] : [],
      );
      const one = (): unknown => valueFor(random, some(inner, spec.of));
      return spec.k === 'list' ? [one(), one()] : { k: one() };
    }
    case 'object': {
      // Every object in sight, and every arm that is one: a value may fit two of them.
      const sides = [...specs, spec].flatMap((one) => (one.k === 'union' ? one.arms : [one]));
      const members = NAMES.flatMap((name) => {
        const own = sides.flatMap((side) => {
          const member = side.k === 'object' ? side.members[name] : undefined;
          return member === undefined ? [] : [member];
        });
        const [first, ...rest] = own;
        return first === undefined || random() < 0.2
          ? []
          : [[name, valueFor(random, [first, ...rest])] as const];
      });
      return Object.fromEntries(members);
    }
  }
}

export const holdsInstant = (value: unknown): boolean =>
  value instanceof Date ||
  (Array.isArray(value) && value.some(holdsInstant)) ||
  (isJsonObject(value) && Object.values(value).some(holdsInstant));

/**
 * Who holds the value: the typed client, whoever reads the bare body, or a caller that writes one by
 * the document. A reader ignores a member it was not told of, and a caller sends none.
 */
export type Side = 'typed' | 'body' | 'sent';

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  isJsonObject(value) && !(value instanceof Date);

/** Whether a value is what `spec` said it would be. */
export function promised(value: unknown, spec: Spec, side: Side): boolean {
  const each = (one: unknown, inner: Spec): boolean => promised(one, inner, side);
  switch (spec.k) {
    case 'text':
      return typeof value === 'string';
    case 'date':
      if (side === 'typed') return value instanceof Date;
      return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(value);
    case 'number':
    case 'boolean':
      return typeof value === spec.k;
    case 'any':
      return !holdsInstant(value);
    case 'row':
      return isRecord(value) && Object.keys(ROW).every((name) => typeof value[name] === 'string');
    case 'word':
      return typeof value === 'string' && spec.words.includes(value);
    case 'nullable':
      return value === null || each(value, spec.of);
    case 'list':
      return Array.isArray(value) && value.every((one) => each(one, spec.of));
    case 'record':
      return isRecord(value) && Object.values(value).every((one) => each(one, spec.of));
    case 'union':
      return spec.arms.some((arm) => each(value, arm));
    case 'object':
      return (
        isRecord(value) &&
        (side !== 'sent' ||
          Object.keys(value).every((name) => Object.hasOwn(spec.members, name))) &&
        Object.entries(spec.members).every(([name, member]) =>
          Object.hasOwn(value, name) ? each(value[name], member) : spec.loose.includes(name),
        )
      );
  }
}
