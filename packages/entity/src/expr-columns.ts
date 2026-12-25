// Single responsibility: an invariant that compares two columns of one row, `c.a.eq(c.b)` and
// `c.endsAt.atLeast(c.startsAt)`, each by the kind both columns are declared with.

import { logger } from '@ultimat3/core';
import type { Expr, Term } from './expr';
import { check } from './expr-verdict';
import { isNullish } from './is-null';
import { numericOrder } from './numeric-compare';
import { refuseInvariant } from './refuse';
import type { ColumnKind } from './types';

/**
 * What a column's values are ordered as. Absent: text, by a collation the app does not have; a
 * boolean and a uuid, whose order nobody means; a whole money amount, which is three columns.
 */
const ORDERED_AS: ReadonlyMap<ColumnKind, 'number' | 'instant' | 'day'> = new Map([
  ['integer', 'number'],
  ['bigint', 'number'],
  ['numeric', 'number'],
  ['timestamptz', 'instant'],
  ['date', 'day'],
]);

const order = <T extends string | number>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/** Two values that are not NULL. `undefined` is no order at all: a value its column never answers. */
const orderOf = (left: Term, right: Term, a: unknown, b: unknown): number | undefined => {
  if (a instanceof Date && b instanceof Date) return order(a.getTime(), b.getTime());
  if (left.kind === 'date' && right.kind === 'date') return order(String(a), String(b));
  return numericOrder(left.decimal || right.decimal, a, b);
};

const column = (term: Term): string => term.path.join('.');

/**
 * What is wrong with the pair, or `undefined`: a CHECK reads one row. Neither is called the foreign
 * one: a term knows the entity that answered it, not the one the rule is being written for.
 */
export const foreignColumn = (left: Term, right: Term): string | undefined =>
  left.entity === right.entity
    ? undefined
    : `${column(left)} is a column of ${left.entity} and ${column(right)} is one of ${right.entity}: a rule reads one row`;

/**
 * `eq` took another entity's column in every release that had it, and read this table's own column of
 * that name. Said, not refused: the CHECK is in somebody's database. The next major refuses it.
 */
export const sayForeignColumn = (left: Term, right: Term): void => {
  const foreign = foreignColumn(left, right);
  if (foreign === undefined) return;
  logger.warn('entity.invariant.foreign_column', {
    cause: `invariant.eq: ${foreign}. Both are read by name off the table the rule is written for; the next major refuses this`,
    fix: `c.${left.written}.eq(c.${right.written})   # the same rule, off this entity's own c; a rule over two tables is a check in the action that writes`,
  });
};

export const sameAs = (left: Term, right: Term): Expr =>
  check(
    [left.path, right.path],
    `${left.label} must equal ${right.label}`,
    (resolve) => `${left.sql(resolve)} = ${right.sql(resolve)}`,
    (row) => {
      const [a, b] = [left.read(row), right.read(row)];
      if (isNullish(a) || isNullish(b)) return null;
      // By value: `'2' = '2.00'` across a `bigint()` and a `decimal()`, and one instant read twice is
      // two `Date` objects. `===` denied both, and the app refused a row the CHECK stores.
      const byValue = left.decimal || right.decimal || (a instanceof Date && b instanceof Date);
      return byValue ? orderOf(left, right, a, b) === 0 : a === b;
    },
  );

/** `left >= right`. A range the right way round: `c.endsAt.atLeast(c.startsAt)`. */
export const noLessThan = (left: Term, right: Term): Expr => {
  const ordered = ORDERED_AS.get(left.kind);
  if (ordered === undefined || ordered !== ORDERED_AS.get(right.kind)) {
    refuseInvariant(
      'atLeast',
      `${left.label} is ${left.kind} and ${right.label} is ${right.kind}: two numbers, two timestamp() or two date() columns have an order Postgres and the app agree on, and no other pair`,
      'c.endsAt.atLeast(c.startsAt)   // both timestamp(), both date(), or both numbers: declare the two columns alike, then x db gen',
    );
  }
  return check(
    [left.path, right.path],
    `${left.label} must be at least ${right.label}`,
    (resolve) => `${left.sql(resolve)} >= ${right.sql(resolve)}`,
    (row) => {
      const [a, b] = [left.read(row), right.read(row)];
      return isNullish(a) || isNullish(b) ? null : (orderOf(left, right, a, b) ?? -1) >= 0;
    },
  );
};
