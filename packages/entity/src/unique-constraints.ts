// Single responsibility: the unique constraints an entity declares beside its primary key, as two
// lists over ONE reading.
//
// `uniqueConstraints` is what an upsert may name as its target
// (`bulk-write.ts`); `enforcedUniques` is what refuses a duplicate row, and the in-memory driver
// keeps it (`memory-unique.ts`): the targets, plus the partial and `lower(…)` ones no plain
// `on conflict (column)` can name.

import { constraintNameFor } from '@ultimat3/db';
import { type EntityCore, SOFT_DELETE_COLUMN } from './entity';
import type { IndexDef } from './index-def';
import type { Invariant } from './invariants';
import { type RowTest, rowsHeldBy } from './partial-index';

export interface UniqueConstraint {
  /** Physical column names, in declaration order. */
  readonly columns: readonly string[];
  /** The constraint's name in the database — asked for only once a collision is being reported. */
  name(): string;
}

/** One more rule a duplicate meets than an upsert may target. */
export interface EnforcedUnique extends UniqueConstraint {
  /** The rows a partial index holds; absent for one over every row. */
  readonly holds?: RowTest;
  /** The key is `lower(column)`: the text is folded before it is compared. */
  readonly lower?: true;
  /** Not enforced by the memory driver before `memory-parity.ts`: refused there only when strict. */
  readonly parity?: true;
}

const isTarget = (index: IndexDef): boolean =>
  // An expression key is excluded too: `on conflict (email)` cannot infer `unique(lower(email))`
  // (42P10), as it cannot infer a partial index.
  index.unique && index.where === undefined && index.expression === undefined;

/** `@ultimat3/db` names it, as it does in the DDL: `<table>_<name>_key`. */
const ruleName =
  <Row>(entity: EntityCore<Row>, rule: Invariant<Row>) =>
  (): string =>
    constraintNameFor(entity.$table, {
      name: rule.name,
      kind: 'unique',
      message: rule.message,
      sql: rule.sql,
      where: null,
    });

/**
 * Two sources, because this framework has two ways to declare a unique index beside the key and a
 * rule honoured for one of them only sends its author to declare the constraint a second time:
 * `unique()` / `indexes: [{ unique: true }]` (both land in `$indexes`), and
 * `invariant(name, c.unique([…]))`, which emits its `create unique index` out of `$invariants`.
 *
 * A PARTIAL unique is excluded from both: an `on conflict` clause here does not spell its predicate.
 * `bindInvariant` stamps a `where` on a soft-deleting entity, so the one rule covers both lists.
 */
export const uniqueConstraints = <Row>(entity: EntityCore<Row>): readonly UniqueConstraint[] => [
  ...entity.$indexes
    .filter(isTarget)
    .map((index) => ({ columns: index.columns, name: () => index.name })),
  ...entity.$invariants
    .filter((rule) => rule.kind === 'unique' && rule.where === undefined)
    .map((rule) => ({ columns: rule.columns, name: ruleName(entity, rule) })),
];

/** `lower(email)`, the expression key apps declare: the one this process can compute as well. */
const LOWERED = /^\s*lower\(\s*"?([a-z_][a-z0-9_]*)"?\s*\)\s*$/i;

const isLowered = (index: IndexDef): boolean =>
  index.columns.length === 1 && LOWERED.exec(index.expression ?? '')?.[1] === index.columns[0];

/** Whether this process can tell which rows the index holds and what key each has. */
const isReadable = (index: IndexDef): boolean =>
  (index.expression === undefined || isLowered(index)) &&
  (index.where === undefined || rowsHeldBy(index) !== undefined);

const isLive: RowTest = (row) => {
  const at = (row as Readonly<Record<string, unknown>>)[SOFT_DELETE_COLUMN];
  return at === null || at === undefined;
};

/** Every unique a duplicate is refused under that this process can judge, targets first. */
export const enforcedUniques = <Row>(entity: EntityCore<Row>): readonly EnforcedUnique[] => [
  ...uniqueConstraints(entity),
  ...entity.$indexes
    .filter((index) => index.unique && !isTarget(index) && isReadable(index))
    .map((index): EnforcedUnique => {
      const holds = rowsHeldBy(index);
      return {
        columns: index.columns,
        name: () => index.name,
        parity: true,
        ...(holds === undefined ? {} : { holds }),
        ...(index.expression === undefined ? {} : { lower: true }),
      };
    }),
  // The `where` an invariant carries is the soft delete's, and only that (`bindInvariant`).
  ...entity.$invariants
    .filter((rule) => rule.kind === 'unique' && rule.where !== undefined)
    .map(
      (rule): EnforcedUnique => ({
        columns: rule.columns,
        name: ruleName(entity, rule),
        holds: isLive,
        parity: true,
      }),
    ),
];

/** The uniques this process cannot judge: a key that is SQL past `lower(column)`. */
export const unreadableUniques = <Row>(entity: EntityCore<Row>): readonly IndexDef[] =>
  entity.$indexes.filter((index) => index.unique && !isReadable(index));
