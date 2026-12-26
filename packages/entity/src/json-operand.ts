// Single responsibility: what an equality operand on a `json()` column asks for, as the text
// Postgres parses, and whether a stored value is that. `=` on `jsonb` compares values: keys in any
// order, numbers by amount, an array in its own order. One rule for both drivers.

import { canonicalJson, logger } from '@ultimat3/core';
import { canonicalDecimal } from './numeric-compare';
import { asStored, hasNul } from './storable-text';

/** `jsonb` keeps its strings as `text`: no NUL, no half of a surrogate pair. */
const storable = (text: string): boolean => !hasNul(text) && asStored(text) === text;

/**
 * What `JSON.stringify` drops, or writes as `null` or `{}`, without a word: the operand would ask for
 * another value than the caller named. A KEY holding `undefined` is none of these: no JSON has that
 * key, and an insert leaves it out too.
 */
const isLost = (part: unknown, listed: boolean): boolean =>
  typeof part === 'function' ||
  typeof part === 'symbol' ||
  (typeof part === 'number' && !Number.isFinite(part)) ||
  (listed && part === undefined) ||
  (part instanceof Date && Number.isNaN(part.getTime())) ||
  part instanceof Map ||
  part instanceof Set;

/**
 * The value as JSON text, or `undefined` when no `jsonb` holds it. `whole` is an OPERAND's rule:
 * nothing the caller named may be lost on the way.
 */
const textOf = (value: unknown, whole = false): string | undefined => {
  let held = true;
  // `this` has the part as the caller wrote it: `toJSON` has made `null` of an invalid date by now.
  const judge = function (this: unknown, key: string, part: unknown): unknown {
    if (!storable(key) || (typeof part === 'string' && !storable(part))) held = false;
    const given = (this as Readonly<Record<string, unknown>>)[key];
    if (whole && isLost(given, Array.isArray(this))) held = false;
    return part;
  };
  try {
    const text = JSON.stringify(value, judge);
    return held ? text : undefined;
  } catch {
    // A bigint and a cycle have no JSON: that is the answer, and the caller refuses it.
    return undefined;
  }
};

/**
 * An operand as JSON text, for equality and containment alike: `{ a: () => 1 }` is not `{}`, which
 * every object contains.
 */
export const jsonText = (asked: unknown): string | undefined => textOf(asked, true);

/**
 * What a string spells when it is JSON text itself: `{"a":1}` for `'{"a":1}'`. `JSON.stringify(value)`
 * was the only operand Postgres answered before the value itself was, so it still finds that value.
 * Removed in 34.0.0: a string is then only that string.
 */
const spelledBy = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  try {
    return textOf(JSON.parse(value)) === undefined ? undefined : value;
  } catch {
    // Not JSON text, so the string is only itself.
    return undefined;
  }
};

/**
 * The one `jsonb` an equality operand asks for, as text; `undefined` when nothing holds it. A string
 * that is JSON text asks for the value it spells and NOT for that very string beside it: a filtered
 * delete written that way would reach rows it never did.
 */
export const jsonOperand = (asked: unknown): string | undefined =>
  spelledBy(asked) ?? jsonText(asked);

type SourceReviver = (key: string, part: unknown, at: { readonly source?: string }) => unknown;

/** A number by its digits, as `numeric` holds it: a JS number rounds past 2^53. */
const tagged: SourceReviver = (_key, part, { source }) => {
  if (typeof part === 'string') return `s${part}`;
  if (typeof part !== 'number') return part;
  const digits = source ?? String(part);
  return `n${canonicalDecimal(digits) ?? digits}`;
};

/** One spelling per `jsonb` value: equal keys are what Postgres calls equal. */
const keyOfText = (text: string): string =>
  // The third argument is ES2025's and in every Bun this package runs on; the ES2023 types lack it.
  canonicalJson(JSON.parse(text, tagged as (key: string, part: unknown) => unknown));

/** The key of a stored value; `undefined` for one Postgres could not have stored. */
export const jsonKey = (held: unknown): string | undefined => {
  const text = textOf(held);
  return text === undefined ? undefined : keyOfText(text);
};

/** The key of what an operand asks for; `undefined` for one no row equals. */
export const jsonOperandKey = (asked: unknown): string | undefined => {
  const text = jsonOperand(asked);
  return text === undefined ? undefined : keyOfText(text);
};

export const sameJson = (held: unknown, asked: unknown): boolean => {
  const stored = jsonKey(held);
  const wanted = jsonOperandKey(asked);
  return stored !== undefined && stored === wanted;
};

const said = new Set<string>();

/** Once per column, and only for a string that is JSON text. */
export const sayJsonText = (entity: string, property: string, asked: unknown): void => {
  const column = `${entity}.${property}`;
  if (said.has(column) || spelledBy(asked) === undefined) return;
  said.add(column);
  logger.warn('entity.json.text_operand', {
    column,
    cause: `a filter on ${column} compares it with a string that is JSON text, which finds the value the text spells and not that very string; 34.0.0 finds the string only`,
    fix: `db.${entity}.andWhere('${property}', 'eq', { a: 1 })   // the value itself, never JSON.stringify(value); a string the row holds, such as '5', is asked for as '"5"' until 34.0.0`,
  });
};

/** Test seam: every column is said again. */
export const resetJsonTextNotices = (): void => said.clear();
