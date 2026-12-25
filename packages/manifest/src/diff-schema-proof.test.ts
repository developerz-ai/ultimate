// The schema verdicts held against real values. Random pairs of schemas, a validator written here
// and shared with nothing, and one question per direction. An input: is a value accepted before
// refused now? An output: can a value be answered now that did not fit before? Either one under a
// verdict that is not `breaking` is a break the gate let through.

import { describe, expect, test } from 'bun:test';
import { diffInput } from './diff-input';
import { diffOutput } from './diff-rows';

type Schema = Record<string, unknown>;
type Random = () => number;

const isObject = (value: unknown): value is Schema =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => JSON.stringify(value) ?? 'undefined';

// ---------------------------------------------------------------------------------- the validator

const typeName = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
const isType = (value: unknown, type: unknown): boolean =>
  type === 'integer' ? Number.isSafeInteger(value) : typeName(value) === type;
const FORMATS: Record<string, (value: string) => boolean> = {
  email: (value) => value.includes('@'),
  slug: (value) => /^[a-z]+$/.test(value),
};
const RULES: Record<string, (value: unknown) => boolean> = {
  short: (value) => text(value).length < 9,
  noA: (value) => !text(value).includes('"a"'),
};

/** Arms no constant member tells apart: their reader looks at which members are there. */
function untagged(arms: readonly unknown[]): boolean {
  const objects = arms.filter((arm): arm is Schema => isObject(arm) && arm['type'] === 'object');
  if (objects.length < 2) return false;
  const tags = objects.map((arm) => {
    const kind = isObject(arm['properties']) ? arm['properties']['kind'] : undefined;
    return list(arm['required']).includes('kind') && isObject(kind) && 'const' in kind
      ? text(kind['const'])
      : undefined;
  });
  return tags.includes(undefined) || new Set(tags).size !== tags.length;
}

/** `reader` ignores a member its schema does not declare, which is what a client is asked to do. */
function fits(value: unknown, schema: unknown, reader = false): boolean {
  if (schema === true) return true;
  if (!isObject(schema)) return false;
  const types = schema['type'];
  if (
    types !== undefined &&
    !(Array.isArray(types) ? types : [types]).some((t) => isType(value, t))
  )
    return false;
  if ('const' in schema && text(schema['const']) !== text(value)) return false;
  if ('enum' in schema && !list(schema['enum']).some((item) => text(item) === text(value)))
    return false;
  const anyOf = schema['anyOf'];
  if (Array.isArray(anyOf)) {
    const lenient = reader && !untagged(anyOf);
    if (!anyOf.some((arm) => fits(value, arm, lenient))) return false;
  }
  if ('oneOf' in schema && list(schema['oneOf']).filter((arm) => fits(value, arm)).length !== 1)
    return false;
  if ('not' in schema && fits(value, schema['not'])) return false;
  const rules = list(schema['x-ultimate-refinements']);
  if (!rules.every((rule) => isObject(rule) && RULES[String(rule['name'])]?.(value))) return false;
  if (typeof value === 'string') return fitsString(value, schema);
  if (typeof value === 'number') {
    if (typeof schema['multipleOf'] === 'number' && value % schema['multipleOf'] !== 0)
      return false;
    return between(value, schema['minimum'], schema['maximum']);
  }
  if (Array.isArray(value)) {
    if (!between(value.length, schema['minItems'], schema['maxItems'])) return false;
    return value.every((item) => fits(item, schema['items'] ?? true, reader));
  }
  return isObject(value) ? fitsObject(value, schema, reader) : true;
}

const between = (value: number, low: unknown, high: unknown): boolean =>
  (typeof low !== 'number' || value >= low) && (typeof high !== 'number' || value <= high);

function fitsString(value: string, schema: Schema): boolean {
  if (!between(value.length, schema['minLength'], schema['maxLength'])) return false;
  const flags = String(schema['x-ultimate-pattern-flags'] ?? '');
  if ('pattern' in schema && !new RegExp(String(schema['pattern']), flags).test(value))
    return false;
  return !('format' in schema) || FORMATS[String(schema['format'])]?.(value) === true;
}

function fitsObject(value: Schema, schema: Schema, reader: boolean): boolean {
  const members = isObject(schema['properties']) ? schema['properties'] : {};
  const rest = schema['additionalProperties'] ?? true;
  if (!list(schema['required']).every((name) => Object.hasOwn(value, String(name)))) return false;
  return Object.entries(value).every(([name, member]) => {
    if ('propertyNames' in schema && !fits(name, schema['propertyNames'])) return false;
    if (Object.hasOwn(members, name)) return fits(member, members[name], reader);
    return rest === false ? reader : fits(member, rest, reader);
  });
}

// ---------------------------------------------------------------------------------- the generator

function seeded(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(random: Random, items: readonly T[]): T =>
  items[Math.floor(random() * items.length)] as T;
const some = <T>(random: Random, items: readonly T[]): T[] => items.filter(() => random() < 0.5);
const NAMES = ['a', 'b', 'c'];
const WORDS = ['a', 'b', 'ab', 'A@', ''];
const NUMBERS = [-1, 0, 1, 2, 4, 1.5];

const bounds = (random: Random, low: string, high: string): Schema => ({
  ...(random() < 0.3 ? { [low]: pick(random, [0, 1]) } : {}),
  ...(random() < 0.3 ? { [high]: pick(random, [1, 2, 4]) } : {}),
});

function objectOf(random: Random, depth: number, kind?: string): Schema {
  const names = some(random, NAMES);
  return {
    type: 'object',
    properties: {
      ...Object.fromEntries(names.map((name) => [name, schemaOf(random, depth - 1)])),
      ...(kind === undefined ? {} : { kind: { const: kind } }),
    },
    required: [...some(random, names), ...(kind === undefined ? [] : ['kind'])],
    ...(random() < 0.85 ? { additionalProperties: false } : {}),
  };
}

const LEAVES: readonly ((random: Random) => Schema)[] = [
  (random) => ({ type: 'string', ...bounds(random, 'minLength', 'maxLength') }),
  (random) => ({ type: 'string', format: pick(random, ['email', 'slug']) }),
  (random) => ({
    type: 'string',
    pattern: pick(random, ['^a', '^b']),
    ...(random() < 0.5 ? { 'x-ultimate-pattern-flags': 'i' } : {}),
  }),
  (random) => ({ type: 'string', enum: some(random, WORDS) }),
  (random) => ({
    type: pick(random, ['integer', 'number']),
    ...bounds(random, 'minimum', 'maximum'),
  }),
  (random) => ({ const: pick(random, ['a', 'b', 1, true, null]) }),
  () => ({ type: 'boolean' }),
  () => ({}),
  // Never emitted by the framework, so these have to come out as "not judged" or right.
  (random) => ({ type: some(random, ['string', 'null', 'number', 'object', 'array']) }),
  (random) => ({ type: 'number', multipleOf: pick(random, [1, 2]) }),
  (random) => ({ not: { enum: some(random, WORDS) } }),
];

function schemaOf(random: Random, depth: number): Schema {
  const roll = random();
  if (depth <= 0 || roll < 0.3) return pick(random, LEAVES)(random);
  if (roll < 0.6) return objectOf(random, depth);
  const inner = (): Schema => schemaOf(random, depth - 1);
  if (roll < 0.7)
    return { type: 'array', items: inner(), ...bounds(random, 'minItems', 'maxItems') };
  if (roll < 0.78) return { anyOf: [inner(), { type: 'null' }] };
  if (roll < 0.86)
    return { anyOf: some(random, ['x', 'y', 'z']).map((kind) => objectOf(random, depth, kind)) };
  if (roll < 0.94) return { anyOf: [inner(), inner(), ...(random() < 0.4 ? [inner()] : [])] };
  if (roll < 0.97) return { oneOf: [inner(), inner()] };
  return {
    type: 'object',
    additionalProperties: inner(),
    propertyNames: { not: { enum: some(random, NAMES) } },
  };
}

/** One edit somewhere in the schema: the change an author makes, which a fresh draw never is. */
function edited(random: Random, schema: Schema, depth: number): Schema {
  const properties = schema['properties'];
  if (isObject(properties) && random() < 0.7) {
    const name = pick(random, NAMES);
    const { [name]: member, ...others } = properties;
    const required = list(schema['required']).filter((item) => item !== name);
    if (member === undefined || random() < 0.2)
      return {
        ...schema,
        properties: { ...properties, [name]: schemaOf(random, depth - 1) },
        ...(random() < 0.4 ? { required: [name, ...list(schema['required'])] } : {}),
      };
    if (random() < 0.2) return { ...schema, properties: others, required };
    if (random() < 0.3)
      return {
        ...schema,
        required:
          required.length === list(schema['required']).length ? [name, ...required] : required,
      };
    return {
      ...schema,
      properties: { ...properties, [name]: edited(random, member as Schema, depth - 1) },
    };
  }
  for (const key of ['anyOf', 'oneOf']) {
    const arms = schema[key];
    if (!Array.isArray(arms) || random() < 0.2) continue;
    const at = Math.floor(random() * arms.length);
    if (random() < 0.2) return { ...schema, [key]: arms.filter((_, index) => index !== at) };
    if (random() < 0.2 || arms.length === 0)
      return { ...schema, [key]: [schemaOf(random, depth - 1), ...arms] };
    return {
      ...schema,
      [key]: arms.map((arm, index) =>
        index === at ? edited(random, arm as Schema, depth - 1) : arm,
      ),
    };
  }
  for (const key of ['items', 'additionalProperties'])
    if (isObject(schema[key]) && random() < 0.8)
      return { ...schema, [key]: edited(random, schema[key], depth - 1) };
  const rule = { name: pick(random, Object.keys(RULES)), message: 'a rule' };
  return pick<() => Schema>(random, [
    () => ({ anyOf: [schema, { type: 'null' }] }),
    () => ({ ...schema, 'x-ultimate-refinements': [rule] }),
    () => ({ ...schema, additionalProperties: pick(random, [true, false]) }),
    () => ({ ...schema, enum: some(random, [...WORDS, ...NUMBERS]) }),
    () => ({ ...schema, ...pick(random, LEAVES)(random) }),
    () => ({ ...schema, description: 'prose' }),
    () => Object.fromEntries(Object.entries(schema).filter(() => random() < 0.7)),
    () => schemaOf(random, depth),
  ])();
}

/** The schemas a value at this place could be written for, every arm on its own. */
const flat = (schemas: readonly unknown[]): Schema[] =>
  schemas.filter(isObject).flatMap((schema) => {
    const arms = [...list(schema['anyOf']), ...list(schema['oneOf'])];
    return arms.length === 0 ? [schema] : flat(arms);
  });

/** A value written for any of `schemas`: both sides are given, so the edges of both are tried. */
function valueFor(random: Random, schemas: readonly unknown[], depth = 4): unknown {
  const guides = flat(schemas);
  const guide = guides.length === 0 ? {} : pick(random, guides);
  if (random() < 0.04) return pick<unknown>(random, [null, ...WORDS, ...NUMBERS, true, [], {}]);
  if ('const' in guide) return guide['const'];
  if (list(guide['enum']).length > 0) return pick(random, list(guide['enum']));
  const type = Array.isArray(guide['type'])
    ? pick(random, [...guide['type'], 'null'])
    : (guide['type'] ?? pick(random, ['string', 'null', 'number', 'object', 'array', 'boolean']));
  if (type === 'string') return pick(random, WORDS);
  if (type === 'integer' || type === 'number') return pick(random, NUMBERS);
  if (type === 'boolean') return random() < 0.5;
  if (type === 'null' || depth === 0) return null;
  const under = (key: string): unknown[] => guides.map((schema) => schema[key]);
  if (type === 'array')
    return Array.from({ length: Math.floor(random() * 4) }, () =>
      valueFor(random, under('items'), depth - 1),
    );
  const members = under('properties').filter(isObject);
  const owed = list(guide['required']);
  const names = [...NAMES, 'kind'].filter((name) => random() < (owed.includes(name) ? 0.95 : 0.35));
  return Object.fromEntries(
    names.map((name) => {
      const own = members.filter((side) => Object.hasOwn(side, name)).map((side) => side[name]);
      return [name, valueFor(random, [...own, ...under('additionalProperties')], depth - 1)];
    }),
  );
}

/**
 * The same schema, written down in another order wherever the order says nothing. The arms of a
 * union keep theirs, but for a tagged one: the first that fits a value is the one that reads it. One
 * `among` the arms of another is part of that one's order.
 */
function rewritten(random: Random, schema: unknown, among = false): unknown {
  if (!isObject(schema)) return schema;
  const shuffled = <T>(items: readonly T[]): T[] =>
    items
      .map((item) => [random(), item] as const)
      .sort((x, y) => x[0] - y[0])
      .map(([, item]) => item);
  return Object.fromEntries(
    shuffled(Object.entries(schema)).map(([key, value]) => {
      if (key === 'properties' && isObject(value))
        return [
          key,
          Object.fromEntries(
            shuffled(Object.entries(value)).map(([name, member]) => [
              name,
              rewritten(random, member),
            ]),
          ),
        ];
      if (key === 'anyOf' || key === 'oneOf') {
        const kinds = list(value).map(
          (arm) => isObject(arm) && isObject(arm['properties']) && 'kind' in arm['properties'],
        );
        const free = key === 'oneOf' || (!among && !kinds.includes(false));
        return [
          key,
          (free ? shuffled(list(value)) : list(value)).map((arm) =>
            rewritten(random, arm, key === 'anyOf'),
          ),
        ];
      }
      if (Array.isArray(value)) return [key, shuffled(value)];
      return [key, key === 'const' ? value : rewritten(random, value)];
    }),
  );
}

// -------------------------------------------------------------------------------------- the proof

const PAIRS = 1_500;
const VALUES = 50;

interface Tally {
  readonly missed: string[];
  judged: number;
  broken: number;
}

function compared(
  seed: number,
  verdict: (before: unknown, after: unknown) => readonly { readonly kind: string }[],
  breaks: (value: unknown, before: unknown, after: unknown) => boolean,
): Tally {
  const random = seeded(seed);
  const tally: Tally = { missed: [], judged: 0, broken: 0 };
  for (let pair = 0; pair < PAIRS; pair += 1) {
    const before = schemaOf(random, 3);
    let after = pair % 8 === 0 ? schemaOf(random, 3) : edited(random, before, 3);
    if (pair % 3 === 0) after = edited(random, after, 3);
    const breaking = verdict(before, after).some((change) => change.kind === 'breaking');
    if (!breaking) tally.judged += 1;
    const witness = Array.from({ length: VALUES }, () => valueFor(random, [before, after])).find(
      (value) => breaks(value, before, after),
    );
    if (witness === undefined) continue;
    tally.broken += 1;
    if (!breaking) tally.missed.push(`${text(before)} -> ${text(after)} on ${text(witness)}`);
  }
  return tally;
}

describe('unit · no real break is called anything else', () => {
  test('an input: nothing accepted before is refused now', () => {
    const { missed, judged, broken } = compared(
      1,
      (before, after) => diffInput('in', before, after),
      (value, before, after) => fits(value, before) && !fits(value, after),
    );
    expect(missed.slice(0, 3)).toEqual([]);
    // Both verdicts were reached often enough for the line above to mean something.
    expect(judged).toBeGreaterThan(PAIRS / 10);
    expect(broken).toBeGreaterThan(PAIRS / 5);
  });

  test('an output: nothing answered now is outside what a reader was told', () => {
    const { missed, judged, broken } = compared(
      2,
      (before, after) => diffOutput('out', before, after),
      (value, before, after) => fits(value, after) && !fits(value, before, true),
    );
    expect(missed.slice(0, 3)).toEqual([]);
    expect(judged).toBeGreaterThan(PAIRS / 10);
    expect(broken).toBeGreaterThan(PAIRS / 5);
  });

  test('the same schema in another order is no change at all', () => {
    const random = seeded(3);
    const moved: string[] = [];
    for (let run = 0; run < PAIRS; run += 1) {
      const before = schemaOf(random, 3);
      const after = rewritten(random, before);
      if (diffInput('in', before, after).length + diffOutput('out', before, after).length > 0)
        moved.push(`${text(before)} -> ${text(after)}`);
    }
    expect(moved.slice(0, 3)).toEqual([]);
  });
});
