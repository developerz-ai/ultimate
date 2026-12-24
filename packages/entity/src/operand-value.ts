// Single responsibility: what an operand IS as a value of the column's kind — the one spelling
// Postgres parses it to, or nothing the column can ever hold. `where({ id })` takes its value from
// a URL: bound as sent, `/orders/99999999999` and `/orders/abc` were a 500 (22003, 22P02) here and
// "no such row" on the memory driver, and `'1e1'` or `'true'` answered different rows on each.

import { INT4_MAX, INT4_MIN } from './columns-scalar';
import { isNullish as isNull } from './is-null';
import { canonicalDecimal } from './numeric-compare';
import { asStored, hasNul } from './storable-text';
import type { ColumnKind } from './types';
import { canonicalUuid } from './uuid-text';

/** Read by no column of this kind: nothing equals it, every row is distinct from it. */
const NO_VALUE = Symbol('no value of the column kind');

/** What an `int4`/`int8` parameter parses: digits with a sign, surrounding blanks allowed. */
export const INTEGER_TEXT = /^\s*[+-]?\d+\s*$/;

/** Digits grouped by `_`: a literal Postgres 16 parses and 15 refuses, so the server's to answer. */
const GROUPED_DIGITS = /^\s*[+-]?\d+(?:_\d+)+\s*$/;

/** Text no longer than this fits an `int8` whatever its digits: no `BigInt` per row. */
const SAFE_DIGITS = 18;
const INT8_LIMIT = 2n ** 63n;

/** Spellings a `numeric` parses that no plain decimal is: `NaN`, an infinity, `1_000`, `1e5000`. */
const SERVER_DECIMAL = /^\s*[+-]?(?:nan|inf(?:inity)?|[\d_.]+(?:e[+-]?\d+)?)\s*$/i;

/** A calendar date as ISO writes it, the month and day unpadded or not, a time after it ignored. */
const ISO_DATE = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?=\s*$|[T ]\d)/;

/** `parse_bool`: any unambiguous prefix, blanks and case aside. */
const TRUE_WORDS = ['true', 'yes', 'on', '1'];
const FALSE_WORDS = ['false', 'no', 'off', '0'];

/** `-1` below everything the integer column holds, `1` above it, `0` inside its range. */
const outsideRange = (kind: 'integer' | 'bigint', value: number | bigint | string): -1 | 0 | 1 => {
  if (typeof value === 'string') {
    const text = value.trim();
    if (kind === 'bigint' && text.length <= SAFE_DIGITS) return 0;
    const digits = text.replace(/^[+-]?0*/, '');
    // Longer than any `int8`: decided by the length, before a `BigInt` of a caller's megabyte.
    if (digits.length > SAFE_DIGITS + 1) return text.startsWith('-') ? -1 : 1;
    return outsideRange(kind, BigInt(text));
  }
  const [low, high] =
    kind === 'integer' ? [BigInt(INT4_MIN), BigInt(INT4_MAX)] : [-INT8_LIMIT, INT8_LIMIT - 1n];
  return value < low ? -1 : value > high ? 1 : 0;
};

const isWhole = (value: unknown): value is number | bigint | string =>
  typeof value === 'bigint' ||
  (typeof value === 'number' && Number.isInteger(value)) ||
  (typeof value === 'string' && INTEGER_TEXT.test(value));

const booleanOf = (value: unknown): unknown => {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return NO_VALUE;
  const word = value.trim().toLowerCase();
  // `o` begins both `on` and `off`; an empty word begins everything.
  if (word === '' || word === 'o') return NO_VALUE;
  if (TRUE_WORDS.some((each) => each.startsWith(word))) return true;
  return FALSE_WORDS.some((each) => each.startsWith(word)) ? false : NO_VALUE;
};

const decimalOf = (value: unknown): unknown => {
  if (typeof value === 'number' || typeof value === 'bigint') return value;
  if (typeof value !== 'string') return NO_VALUE;
  return canonicalDecimal(value) ?? (SERVER_DECIMAL.test(value) ? value : NO_VALUE);
};

/**
 * ISO only. Other text is left to the server: `'03/29/2026'` is a date or a refusal depending on
 * its `DateStyle`, and `'today'` is one too — neither has an answer this process can give.
 */
const dateOf = (value: unknown): unknown => {
  if (typeof value !== 'string' || value.trim() === '') return NO_VALUE;
  const [, year, month = '', day = ''] = ISO_DATE.exec(value) ?? [];
  if (year === undefined) return value;
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const at = new Date(`${iso}T00:00:00Z`);
  // A day its month does not have may roll over: the text tells it apart. Year 0000 is no year.
  const exists = !Number.isNaN(at.getTime()) && at.toISOString().startsWith(iso);
  return exists && year !== '0000' ? iso : NO_VALUE;
};

const read = (kind: ColumnKind | undefined, value: unknown): unknown => {
  switch (kind) {
    case 'uuid':
      return canonicalUuid(value) ?? NO_VALUE;
    case 'integer':
    case 'bigint':
      if (isWhole(value)) return outsideRange(kind, value) === 0 ? value : NO_VALUE;
      return typeof value === 'string' && GROUPED_DIGITS.test(value) ? value : NO_VALUE;
    case 'numeric':
      return decimalOf(value);
    case 'boolean':
      return booleanOf(value);
    case 'date':
      return dateOf(value);
    case 'text':
    case 'char':
      if (typeof value !== 'string') return value;
      return hasNul(value) ? NO_VALUE : asStored(value);
    default:
      return value;
  }
};

/**
 * The operand in the one spelling both drivers compare, or as written when it has none: a value the
 * kind cannot hold (`equalsNoValue`) keeps its own text, so a refusal can describe it.
 */
export const spelledOperand = (kind: ColumnKind | undefined, value: unknown): unknown => {
  const spelled = isNull(value) ? value : read(kind, value);
  return spelled === NO_VALUE ? value : spelled;
};

/**
 * A non-null operand no value of the column's kind can EQUAL: text that is not a uuid, a number the
 * integer column has no room for, a day its month does not have. Postgres refused the parameter
 * itself, a 500 for an id out of a URL, where memory answered "no such row"; both now give memory's
 * answer. `pg-sql.ts` asks this for `neq`, the one operator `operandFor` cannot rewrite.
 */
export const equalsNoValue = (kind: ColumnKind | undefined, value: unknown): boolean =>
  !isNull(value) && read(kind, value) === NO_VALUE;

/**
 * Where a WHOLE number past the column's range lies: `1` above every value it holds, `-1` below,
 * `0` for anything else. A range against one has an answer, unlike a range against `'abc'`.
 */
export const beyondRange = (kind: ColumnKind | undefined, value: unknown): -1 | 0 | 1 =>
  (kind === 'integer' || kind === 'bigint') && isWhole(value) ? outsideRange(kind, value) : 0;
