// Single responsibility: one key per value a column can hold, so a set answers what `=` answers. Two
// values share a key exactly when `sameValueOfKind` (`memory-match.ts`) calls them equal; a value
// with no key is compared by that function, one by one. `memory-in-list.test.ts` holds the two
// together over every kind.

import { keyOf } from './batch-read';
import { instantMicros } from './instant';
import { isNullish as isNull } from './is-null';
import { jsonKey } from './json-operand';
import { canonicalDecimal, DECIMAL_TEXT, numericOrder } from './numeric-compare';
import type { ColumnKind } from './types';

/**
 * An `integer()` operand written as TEXT is the number Postgres parses it as: the parameter takes
 * the column's type, so `id = '007'` finds row 7 there, and `===` against `7` found nothing here.
 * Only an integer literal is read; anything else stays as written and compares as text.
 */
const INTEGER_TEXT = /^\s*[+-]?\d+\s*$/;
export const asInteger = (kind: ColumnKind | undefined, value: unknown): unknown =>
  kind === 'integer' && typeof value === 'string' && INTEGER_TEXT.test(value)
    ? Number(value)
    : value;

/** The column the values are compared under: its kind, and an `arrayOf()` column's element kind. */
export interface KeyedColumn {
  readonly kind: ColumnKind | undefined;
  readonly elementKind: ColumnKind | undefined;
}

/** A number as its exact digits: `String(2 ** 60)` rounds what `2 ** 60 === 2n ** 60n` compares. */
const digitsOf = (value: number | bigint): string =>
  typeof value === 'number' && !Number.isInteger(value) ? String(value) : String(BigInt(value));

const scalarKey = (kind: ColumnKind | undefined, given: unknown): string | undefined => {
  const value = asInteger(kind, given);
  if (kind === 'timestamptz') {
    const micros = instantMicros(value);
    if (micros !== undefined) return `instant ${String(micros)}`;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : `date ${String(value.getTime())}`;
  }
  if (kind === 'uuid' && typeof value === 'string') return `uuid ${keyOf('uuid', value)}`;
  // Asked of the comparison itself, so text it does not read as a number is filed as text here too.
  if (kind !== undefined && DECIMAL_TEXT.has(kind) && numericOrder(true, value, value) === 0) {
    const digits = canonicalDecimal(value);
    return digits === undefined ? undefined : `number ${digits}`;
  }
  if (typeof value === 'bigint' || (typeof value === 'number' && !Number.isNaN(value))) {
    return `number ${digitsOf(value)}`;
  }
  if (value instanceof Uint8Array) return `bytes ${value.toHex()}`;
  return typeof value === 'string' || typeof value === 'boolean'
    ? `${typeof value} ${String(value)}`
    : undefined;
};

/** `undefined` when the value has no key: a date that is none, a value of no kind. */
export const valueKey = (
  { kind, elementKind }: KeyedColumn,
  value: unknown,
): string | undefined => {
  if (kind === 'jsonb') return jsonKey(value);
  if (kind !== 'array') return scalarKey(kind, value);
  if (!Array.isArray(value)) return undefined;
  const keys = value.map((each: unknown) => (isNull(each) ? null : scalarKey(elementKind, each)));
  return keys.includes(undefined) ? undefined : JSON.stringify(keys);
};
