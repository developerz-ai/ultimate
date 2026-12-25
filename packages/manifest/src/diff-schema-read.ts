// Reading one JSON Schema node for the contract diff: which keywords the comparison understands,
// and the two facts most rules ask for, the types and the values a node lets through.

import { canonicalJson, isJsonObject } from '@ultimat3/core';
import type { JsonSchema } from '@ultimat3/schema';

export type SchemaObject = Readonly<Record<string, unknown>>;

export const same = (left: unknown, right: unknown): boolean =>
  left === right || canonicalJson(left) === canonicalJson(right);

/** What `@ultimat3/schema` can write into a node, and `oneOf`. `$schema` is read at the root. */
type Keyword = Exclude<keyof JsonSchema, '$schema'> | 'oneOf';

/** What a reader or a generator is told, and no value is refused for. */
export const ANNOTATIONS = [
  'title',
  'description',
  'default',
  'writeOnly',
  'discriminator',
] as const satisfies readonly Keyword[];
export type Constraint = Exclude<Keyword, (typeof ANNOTATIONS)[number]>;
/** The predicates `.refine()` names: applied whatever the value's type, so read beside a union. */
export const RULES = 'x-ultimate-refinements';
export const PATTERN_FLAGS = 'x-ultimate-pattern-flags';

export const rulesOf = (schema: SchemaObject): readonly unknown[] => {
  const rules = schema[RULES];
  return Array.isArray(rules) ? rules : [];
};

const isNumber = (value: unknown): boolean => typeof value === 'number';
const isString = (value: unknown): boolean => typeof value === 'string';
const isSchema = (value: unknown): boolean => typeof value === 'boolean' || isJsonObject(value);
const isNames = (value: unknown): boolean => Array.isArray(value) && value.every(isString);

/**
 * Every keyword that can refuse a value, and the shape it is read in. A keyword the emitter gains is
 * a type error here until it is judged. A node with any other one is not taken apart: a keyword may
 * change what its neighbours mean (`patternProperties`, `unevaluatedProperties`), so guessing round
 * it is how a break gets through.
 */
const CONSTRAINTS: Readonly<Record<Constraint, (value: unknown) => boolean>> = {
  [RULES]: Array.isArray,
  type: (value) => isString(value) || isNames(value),
  enum: Array.isArray,
  const: () => true,
  format: isString,
  pattern: isString,
  [PATTERN_FLAGS]: isString,
  minLength: isNumber,
  maxLength: isNumber,
  minimum: isNumber,
  maximum: isNumber,
  minItems: isNumber,
  maxItems: isNumber,
  items: isSchema,
  properties: isJsonObject,
  required: isNames,
  additionalProperties: isSchema,
  propertyNames: isSchema,
  not: isSchema,
  anyOf: Array.isArray,
  oneOf: Array.isArray,
};
const UNDERSTOOD: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  ...ANNOTATIONS.map((key) => [key, () => true] as const),
  ...Object.entries(CONSTRAINTS),
]);

/** What keeps two nodes from being compared, in words, if anything does. */
export function notUnderstood(before: SchemaObject, after: SchemaObject): string | undefined {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) =>
    [before, after].some(
      (node) => Object.hasOwn(node, key) && UNDERSTOOD.get(key)?.(node[key]) !== true,
    ),
  );
  const moved = keys.find((key) => !same(before[key], after[key]));
  if (moved !== undefined) return `\`${moved}\``;
  return keys[0] === undefined ? undefined : `a schema with \`${keys[0]}\``;
}

/** A keyword that reaches another place in the document, from a negated one too. */
const REFERENCES = new Set(['$ref', '$dynamicRef', '$recursiveRef']);
const VALUES = new Set(['const', 'enum', 'default']);

/**
 * Whether a schema refers anywhere. A member may be NAMED `$ref`, and a value may hold one:
 * `inProperties` says the keys of this object are names of members, and no keywords.
 */
export function refers(schema: unknown, inProperties = false): boolean {
  if (Array.isArray(schema)) return schema.some((item) => refers(item));
  if (!isJsonObject(schema)) return false;
  return Object.entries(schema).some(([key, value]) =>
    inProperties
      ? refers(value)
      : REFERENCES.has(key) || (!VALUES.has(key) && refers(value, key === 'properties')),
  );
}

/** `true` and an absent schema take anything; `false` takes nothing. */
export const schemaOf = (value: unknown): SchemaObject =>
  value === false ? { not: {} } : isJsonObject(value) ? value : {};

export const without = (schema: SchemaObject, keys: readonly string[]): SchemaObject =>
  Object.fromEntries(Object.entries(schema).filter(([key]) => !keys.includes(key)));

/** The type of an output's `t.date`, which JSON Schema has no word for. */
export const INSTANT = 'date-time';

/** A `t.date`: written as text, and no text to whoever reads it. */
export const isInstant = (schema: SchemaObject): boolean =>
  schema['type'] === INSTANT || (schema['type'] === 'string' && schema['format'] === INSTANT);

/**
 * An output as its reader gets it. The server names each instant beside the answer
 * (`x-ultimate-dates`) and the typed client hands a `Date` over, so a text and an instant share no
 * value: `t.string` that becomes `t.date` is `.slice()` on a `Date` in yesterday's page. Nothing
 * else changes on the way: money, a file's URL and any JSON arrive as they were written.
 */
export function asRead(schema: unknown): unknown {
  if (!isJsonObject(schema)) return schema;
  if (isInstant(schema)) return { ...without(schema, ['format']), type: INSTANT };
  const each = (value: unknown): unknown => (Array.isArray(value) ? value.map(asRead) : value);
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => {
      if (key === 'items' || key === 'additionalProperties') return [key, asRead(value)];
      if (key === 'anyOf' || key === 'oneOf') return [key, each(value)];
      if (key !== 'properties' || !isJsonObject(value)) return [key, value];
      return [key, Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asRead(v)]))];
    }),
  );
}

/**
 * Whether an instant stands anywhere in a node an output's reader gets (`asRead`). In an input there
 * is none: a sender writes text, and `isInstant` would call opening one up to any value a break.
 */
export const holdsInstant = (schema: unknown): boolean =>
  Array.isArray(schema)
    ? schema.some(holdsInstant)
    : isJsonObject(schema) &&
      (schema['type'] === INSTANT || Object.values(schema).some(holdsInstant));

/** Whether a node lets any value through. */
export const takesAnything = (schema: SchemaObject): boolean =>
  Object.keys(without(schema, ANNOTATIONS)).length === 0;

/** The finite list of values a node names: a `const`, an `enum`, or what both allow. */
export function valuesOf(schema: SchemaObject): readonly unknown[] | undefined {
  const listed = schema['enum'];
  if (!Object.hasOwn(schema, 'const')) return Array.isArray(listed) ? listed : undefined;
  const only = schema['const'];
  return !Array.isArray(listed) || listed.some((value) => same(value, only)) ? [only] : [];
}

/** `number` is both of its halves, so `integer` is a part of it. */
const NUMBER = ['integer', 'fraction'];
const EVERY_TYPE = ['string', ...NUMBER, 'boolean', 'object', 'array', 'null'];

function typeOfValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value !== 'number') return typeof value;
  return Number.isInteger(value) ? 'integer' : 'fraction';
}

/** The types a node lets through, `number` as its two halves; a list of values narrows them. */
export function typesOf(schema: SchemaObject): ReadonlySet<string> {
  const type = schema['type'];
  const declared =
    type === undefined
      ? EVERY_TYPE
      : (Array.isArray(type) ? type : [type]).flatMap((name: unknown) =>
          name === 'number' ? NUMBER : [String(name)],
        );
  const held = valuesOf(schema)?.map(typeOfValue) ?? [];
  // An `enum` node may list numbers, and is published as `type: 'string'` all the same: then the
  // declaration stands, and the values are compared as they are.
  return new Set(
    held.length > 0 && held.every((name) => declared.includes(name)) ? held : declared,
  );
}

/** The types in words: `string`, `number | null`, `any`. */
export function typeWords(types: ReadonlySet<string>): string {
  if (EVERY_TYPE.every((name) => types.has(name))) return 'any';
  const named = EVERY_TYPE.filter((name) => types.has(name) && name !== 'fraction');
  const words = types.has('fraction')
    ? [...named.filter((name) => name !== 'integer'), 'number']
    : named;
  const known = new Set(EVERY_TYPE);
  return [...words, ...[...types].filter((name) => !known.has(name))].join(' | ') || 'none';
}
