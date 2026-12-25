// Single responsibility: what an equality operand on a `json()` column asks for, as the text
// Postgres parses, and whether a stored value is that. `=` on `jsonb` compares values: keys in any
// order, numbers by amount, an array in its own order. One rule for both drivers.

import { canonicalJson, logger } from '@ultimat3/core';
import { asStored, hasNul } from './storable-text';

/** `jsonb` keeps its strings as `text`: no NUL, no half of a surrogate pair. */
const storable = (text: string): boolean => !hasNul(text) && asStored(text) === text;

/** The value as JSON text, or `undefined` when no `jsonb` holds it. */
const textOf = (value: unknown): string | undefined => {
  let held = true;
  try {
    const text = JSON.stringify(value, (key, part: unknown) => {
      if (!storable(key) || (typeof part === 'string' && !storable(part))) held = false;
      return part;
    });
    return held ? text : undefined;
  } catch {
    // A bigint and a cycle have no JSON: that is the answer, and the caller refuses it.
    return undefined;
  }
};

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
 * Every `jsonb` the operand asks for, as text; none when nothing holds it. One, except for a string
 * that is JSON text (`spelledBy`): it finds the value it spells beside the string itself.
 */
export const jsonOperands = (asked: unknown): readonly string[] => {
  const text = textOf(asked);
  if (text === undefined) return [];
  const spelled = spelledBy(asked);
  return spelled === undefined ? [text] : [text, spelled];
};

/** One spelling per `jsonb` value: equal keys are what Postgres calls equal. */
const keyOfText = (text: string): string => canonicalJson(JSON.parse(text));

/** The key of a stored value; `undefined` for one Postgres could not have stored. */
export const jsonKey = (held: unknown): string | undefined => {
  const text = textOf(held);
  return text === undefined ? undefined : keyOfText(text);
};

export const jsonOperandKeys = (asked: unknown): readonly string[] =>
  jsonOperands(asked).map(keyOfText);

export const sameJson = (held: unknown, asked: unknown): boolean => {
  const key = jsonKey(held);
  return key !== undefined && jsonOperandKeys(asked).includes(key);
};

const said = new Set<string>();

/** Once per column, and only for a string that is JSON text. */
export const sayJsonText = (entity: string, property: string, asked: unknown): void => {
  const column = `${entity}.${property}`;
  if (said.has(column) || spelledBy(asked) === undefined) return;
  said.add(column);
  logger.warn('entity.json.text_operand', {
    column,
    cause: `a filter on ${column} compares it with a string that is JSON text, which finds the value the text spells and that very string; 34.0.0 finds the string only`,
    fix: `db.${entity}.andWhere('${property}', 'eq', { a: 1 })   // the value itself, never JSON.stringify(value); nothing to change when the string is what the row holds`,
  });
};

/** Test seam: every column is said again. */
export const resetJsonTextNotices = (): void => said.clear();
