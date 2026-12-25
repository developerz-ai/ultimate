// A schema as the alternatives it offers: a nested `anyOf` is flattened, and one of literals is the
// `enum` it spells out. Which of two arms reads a value is `diff-schema-order.ts`'s question.

import type { SchemaObject } from './diff-schema-read';
import {
  ANNOTATIONS,
  RULES,
  rulesOf,
  same,
  schemaOf,
  typesOf,
  valuesOf,
  without,
} from './diff-schema-read';

/** One alternative of a union, or a node that is none. */
export type Arm = SchemaObject;

const BESIDE_ARMS: ReadonlySet<string> = new Set([...ANNOTATIONS, RULES, 'anyOf']);

/** Whether a node is its `anyOf` and nothing else that refuses a value (rules are read apart). */
export const isUnion = (schema: SchemaObject): boolean =>
  Array.isArray(schema['anyOf']) && Object.keys(schema).every((key) => BESIDE_ARMS.has(key));

/** The alternatives of a node: itself, unless it is a union. */
export function armsOf(schema: SchemaObject): readonly SchemaObject[] {
  const arms = schema['anyOf'];
  if (!isUnion(schema) || !Array.isArray(arms)) return [without(schema, [...ANNOTATIONS, RULES])];
  return arms.map(schemaOf).flatMap((arm) => {
    if (!isUnion(arm)) return [arm];
    // The rules of a nested union hold for each of its arms.
    const rules = rulesOf(arm);
    return armsOf(arm).map((inner) =>
      rules.length === 0 ? inner : { ...inner, [RULES]: [...rulesOf(inner), ...rules] },
    );
  });
}

/** Which kind of value an arm is about, or none when it is about several. */
export function kindOf(arm: SchemaObject): string | undefined {
  const kinds = new Set([...typesOf(arm)].map((type) => (type === 'fraction' ? 'integer' : type)));
  const [only] = kinds;
  return kinds.size === 1 ? only : undefined;
}

const LITERAL_KEYS: ReadonlySet<string> = new Set([...ANNOTATIONS, 'type', 'enum', 'const']);

/** The values of an arm that is a plain list of them, each of the type it declares. */
function literals(arm: SchemaObject): readonly unknown[] | undefined {
  const values = valuesOf(arm);
  if (values === undefined || !Object.keys(arm).every((key) => LITERAL_KEYS.has(key))) {
    return undefined;
  }
  const { type: _declared, ...undeclared } = arm;
  const conforming = [...typesOf(undeclared)].every((type) => typesOf(arm).has(type));
  return conforming ? values : undefined;
}

/** Arms that are all lists of values, as the one list they spell; otherwise the arms as they are. */
export function merged(arms: readonly SchemaObject[]): readonly SchemaObject[] {
  const lists = arms.map(literals);
  if (arms.length < 2 || lists.includes(undefined)) return arms;
  return [{ enum: lists.flatMap((values) => values ?? []) }];
}

/** An arm named by the constant one of its members holds: `[kind=card]`. */
export interface TaggedArm {
  readonly label: string;
  readonly before?: SchemaObject;
  readonly after?: SchemaObject;
}

const tagValues = (arm: SchemaObject, name: string): readonly unknown[] | undefined => {
  const properties = schemaOf(arm['properties']);
  const required = arm['required'];
  return Array.isArray(required) && required.includes(name) && Object.hasOwn(properties, name)
    ? literals(schemaOf(properties[name]))
    : undefined;
};

const overlap = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  left.some((value) => right.some((other) => same(value, other)));

function pairedBy(
  name: string,
  before: readonly SchemaObject[],
  after: readonly SchemaObject[],
): readonly TaggedArm[] | undefined {
  const read = (arms: readonly SchemaObject[]) =>
    arms.map((arm) => ({ arm, values: tagValues(arm, name) ?? [] }));
  const [was, now] = [read(before), read(after)];
  if ([...was, ...now].some(({ values }) => values.length === 0)) return undefined;
  const label = (values: readonly unknown[]): string => `[${name}=${values.map(String).join('|')}]`;
  const pairs: TaggedArm[] = [];
  for (const { arm, values } of was) {
    const partners = now.filter((next) => overlap(values, next.values));
    if (partners.length > 1) return undefined;
    const partner = partners[0]?.arm;
    pairs.push({ label: label(values), before: arm, ...(partner && { after: partner }) });
  }
  for (const { arm, values } of now) {
    const partners = was.filter((next) => overlap(values, next.values));
    if (partners.length > 1) return undefined;
    if (partners.length === 0) pairs.push({ label: label(values), after: arm });
  }
  return pairs;
}

/**
 * Object arms paired by a required member whose constants tell them apart, or none: one constant in
 * two arms of a side leaves an arm with two partners.
 * Found in the schema itself and not in `discriminator`, which a query's rows do not carry.
 */
export function paired(
  before: readonly SchemaObject[],
  after: readonly SchemaObject[],
): readonly TaggedArm[] | undefined {
  const names = Object.keys(schemaOf(before[0]?.['properties'])).sort();
  for (const name of names) {
    const pairs = pairedBy(name, before, after);
    if (pairs !== undefined) return pairs;
  }
  return undefined;
}
