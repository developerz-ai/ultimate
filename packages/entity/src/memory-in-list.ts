// Single responsibility: one `in` list asked of many rows in memory. The list is normalised and filed
// under one key per value ONCE, and a row is one lookup: read per row, 2,000 rows against 4,000 ids
// took seven seconds.

import type { EntityCore } from './entity';
import { isNullish as isNull } from './is-null';
import { jsonOperandKeys } from './json-operand';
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
    // A `json()` operand may ask for two values (`json-operand.ts`), any other for one.
    for (const key of column.kind === 'jsonb' ? jsonOperandKeys(each) : [valueKey(column, each)]) {
      if (key === undefined) others.push(each);
      else keys.add(key);
    }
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

interface Filed {
  readonly entity: unknown;
  /** The list as it was filed, to tell whether the caller has changed it since. */
  readonly from: readonly unknown[];
  readonly list: InList;
}

/** By the predicate asked: a scan asks the same one of every row, and ends within its own tick. */
const filed = new WeakMap<Predicate, Filed>();

const sameItems = (left: readonly unknown[], right: readonly unknown[]): boolean => {
  if (left.length !== right.length) return false;
  for (let at = 0; at < left.length; at += 1) if (!Object.is(left[at], right[at])) return false;
  return true;
};

/**
 * The list of `asked`, filed by the first row of a scan and reused by the rest of it. `operands`
 * answers the list as the drivers read it (`operandFor`) and is asked only when it is filed.
 */
export const inListOf = <Row>(
  entity: EntityCore<Row>,
  asked: Predicate,
  given: readonly unknown[],
  column: KeyedColumn,
  operands: () => readonly unknown[],
): InList => {
  const known = filed.get(asked);
  if (known !== undefined && known.entity === entity && sameItems(known.from, given)) {
    return known.list;
  }
  const list = fileList(column, operands());
  filed.set(asked, { entity, from: [...given], list });
  // A `Date` or an object in the list may change in place, which its identity does not show: the
  // next read files it again.
  queueMicrotask(() => filed.delete(asked));
  return list;
};
