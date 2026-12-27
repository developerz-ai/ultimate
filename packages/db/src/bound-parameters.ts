// Single responsibility: every value of one statement, encoded into what `Bun.SQL` sends correctly.
//
// Two kinds need it, both measured against Postgres 17: a JS array (`array-parameter.ts`, #384),
// and a `Date` once the pool runs unnamed statements (`prepare: false`, `bun-sql.ts`) — with no
// described type to go by the driver sent `Date.prototype.toString()`, a local-zone string Postgres
// refuses (`22007`), so every entity write carrying a timestamp failed.

import { assert } from '@ultimat3/core';
import { instantText, pgArrayLiteral } from './array-parameter';

/** The wire protocol counts a statement's values in 16 bits. */
const MAX_VALUES = 65_535;

/** Counted where the statement is whole: two lists that each fit may not fit together. */
function refuseTooMany(values: readonly unknown[]): void {
  if (values.length <= MAX_VALUES) return;
  assert(
    false,
    `one statement binds ${values.length} values, and Postgres takes ${MAX_VALUES}`,
    'values.slice(at, at + 10_000)   // a statement per slice — or the list as ONE value: id = any($1)',
  );
}

const needsEncoding = (value: unknown): boolean => Array.isArray(value) || value instanceof Date;

/**
 * The refusals alone, for a driver that does its own encoding. PGlite renders an array and a
 * `Date` correctly, so `pglite.ts` sends the caller's values untouched — but what cannot be sent
 * must be refused alike on both funnels: an Invalid Date (its serializer answers a bare
 * `RangeError`) and a ragged or mixed-depth array, which the pooled path refuses in
 * `pgArrayLiteral`. That function IS the shape rule, so it is asked and its literal discarded
 * rather than restated here; only a statement that binds an array pays for it.
 */
export function refuseUnsendable(values: readonly unknown[]): void {
  refuseTooMany(values);
  for (const [index, value] of values.entries()) {
    if (value instanceof Date) instantText(value, index + 1);
    else if (Array.isArray(value)) pgArrayLiteral(value);
  }
}

/**
 * A NEW ARRAY ONLY WHEN SOMETHING CHANGED — every statement a pool sends passes through here (one of
 * PGlite's through `refuseUnsendable`), so the common path is one `some` and the caller's own array,
 * byte for byte (axiom 6). A `Uint8Array` is BYTEA, never an array: `Array.isArray` answers `false`
 * for a typed array.
 *
 * It REFUSES what cannot be sent — a ragged array, an Invalid Date, too many values — with
 * `X_INVARIANT`, so the funnel calls it BEFORE the driver's `try`: inside it, a refusal was
 * re-wrapped as a driver failure and read "cannot reach the database".
 */
export function encodeBoundParameters(values: readonly unknown[]): readonly unknown[] {
  refuseTooMany(values);
  if (!values.some(needsEncoding)) return values;
  return values.map((value, index) => {
    if (Array.isArray(value)) return pgArrayLiteral(value);
    if (value instanceof Date) return instantText(value, index + 1);
    return value;
  });
}
