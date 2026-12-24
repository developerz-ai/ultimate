// Single responsibility: the string a Postgres `text` value holds for the one the caller sent. A NUL
// has none (22021). Half a surrogate pair, a title cut mid-emoji by `slice()`, is held as U+FFFD:
// Bun's client encodes it so. Said here once, so memory stores, compares and answers that same row,
// and names the column to whoever cut it: the next major refuses it, and a filter finds nothing by it.

import { logger } from '@ultimat3/core';
import type { AnyColumn } from './types';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export const hasNul = (value: string): boolean => value.includes('\u0000');

/** The text as the row holds it. Never of a value `hasNul` refuses. */
export const asStored = (value: string): string => value.replace(LONE_SURROGATE, '\uFFFD');

/** Set by a column's parser, which does not know the column's name; read by `parseCell`, which does. */
let cut = false;

export const storeText = (value: string): string => {
  const stored = asStored(value);
  if (stored !== value) cut = true;
  return stored;
};

const NEXT = {
  value: 'is kept with U+FFFD in its place; 34.0.0 refuses it with X_INVARIANT_VIOLATED',
  filter: 'is looked up with U+FFFD in its place; 34.0.0 finds no row by it',
} as const;

const said = new Set<string>();

/** One line per column and place: an app with five such cuts was told of the first. */
export const sayHalfCharacter = (entity: string, property: string, of: keyof typeof NEXT): void => {
  const column = `${entity}.${property}`;
  const key = `${of} ${column}`;
  if (said.has(key)) return;
  said.add(key);
  logger.warn('entity.text.half_character', {
    column,
    cause: `a ${of} for ${column} holds half of a surrogate pair, an emoji cut by slice(), and ${NEXT[of]}`,
    fix: "[...value].slice(0, 80).join('')   // cut by character, never value.slice(): that counts UTF-16 units and splits an emoji",
  });
};

/** `column.$parse(value)` for the column `entity` calls `property`. */
export const parseCell = (
  entity: string,
  property: string,
  column: AnyColumn,
  value: unknown,
): unknown => {
  cut = false;
  const parsed: unknown = column.$parse(value);
  if (cut) sayHalfCharacter(entity, property, 'value');
  return parsed;
};

/** Test seam: every column is said again. */
export const resetHalfCharacterNotices = (): void => said.clear();
