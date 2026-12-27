// Single responsibility: one `in` list asked of many rows in memory. The list is normalised and filed
// under one key per value ONCE, and a row is one lookup: read per row, 2,000 rows against 4,000 ids
// took seven seconds.

import type { EntityCore } from './entity';
import { isNullish as isNull } from './is-null';
import { jsonOperandKey } from './json-operand';
import type { Predicate } from './tenancy';
import { type KeyedColumn, valueKey } from './value-key';

export interface InList {
  /** Whether the list names what a row holds. `equals` is the driver's own `=` for that row. */
  readonly holds: (
    held: { readonly value: unknown; readonly isNull: boolean },
    equals: (candidate: unknown) => boolean,
  ) => boolean;
}

const fileList = (column: KeyedColumn, list: readonly unknown[]): InList => {
  const present = list.filter((each) => !isNull(each));
  const keys = new Set<string>();
  const others: unknown[] = [];
  for (const each of present) {
    // A `json()` operand is not read as a row's value is: text spells a value (`json-operand.ts`).
    const key = column.kind === 'jsonb' ? jsonOperandKey(each) : valueKey(column, each);
    if (key === undefined) others.push(each);
    else keys.add(key);
  }
  const namesNull = present.length < list.length;
  return {
    holds: (held, equals) => {
      if (held.isNull) return namesNull;
      const key = valueKey(column, held.value);
      if (key === undefined) return present.some(equals);
      return keys.has(key) || others.some(equals);
    },
  };
};

/**
 * The lists of ONE pass over rows, by the predicate asked. The pass is synchronous, so no list
 * changes under it, and a row costs one lookup however long the list is.
 */
export type PassLists = Map<Predicate, InList>;

interface Filed {
  readonly entity: unknown;
  readonly column: string;
  /** The list as it was filed, to tell whether the caller has changed it since. */
  readonly from: readonly unknown[];
  readonly list: InList;
}

/**
 * For a caller who judges row by row with no pass to name (`matchesPredicate`): by the predicate
 * asked, and compared with the caller's list each time, since it may change between two rows.
 */
const filed = new WeakMap<Predicate, Filed>();

/** A `Date` or an object may change in place, which its identity does not show. */
const isFixed = (value: unknown): boolean =>
  value === null || (typeof value !== 'object' && typeof value !== 'function');

/** Nor does an `undefined` show whether it is one: a hole asks for nothing, and reads the same. */
const isKept = (list: readonly unknown[]): boolean =>
  !list.includes(undefined) && list.every(isFixed);

const sameItems = (left: readonly unknown[], right: readonly unknown[]): boolean => {
  if (left.length !== right.length) return false;
  for (let at = 0; at < left.length; at += 1) if (!Object.is(left[at], right[at])) return false;
  return true;
};

/**
 * The list of `asked`, filed by the first row of a pass and reused by the rest of it; with no pass,
 * kept only while every value in it is one that cannot change. `operands` answers the list as the
 * drivers read it (`operandFor`) and is asked only when it is filed.
 */
export const inListOf = <Row>(
  entity: EntityCore<Row>,
  asked: Predicate,
  given: readonly unknown[],
  column: KeyedColumn,
  operands: () => readonly unknown[],
  pass: PassLists | undefined,
): InList => {
  if (pass !== undefined) {
    const read = pass.get(asked) ?? fileList(column, operands());
    pass.set(asked, read);
    return read;
  }
  const known = filed.get(asked);
  const isSame = known?.entity === entity && known.column === asked.column;
  if (isSame && sameItems(known.from, given)) return known.list;
  const list = fileList(column, operands());
  if (isKept(given)) {
    filed.set(asked, { entity, column: asked.column, from: [...given], list });
  }
  return list;
};
