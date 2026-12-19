// Single responsibility: the memory driver's UPDATE — the merge of a patch into a row, and the
// judgement of a filtered update's whole result before any of it lands.
//
// Postgres refuses such a write as ONE statement: the rows come back from `update … returning *`,
// the app judges them, and a rule only the app can judge refuses the statement, so the
// transaction holding both takes the write with it (`judged-write.ts`). The in-memory driver wrote
// row by row, so a row refused half way through left the rows before it stored: one call, two
// answers — a test over the memory driver saw a partial write, and production rolled it back.

import { driverError } from '@ultimat3/db';
import { narrowRow } from './columns';
import { INT4_MAX, INT4_MIN } from './columns-scalar';
import type { EntityCore } from './entity';
import { assertInvariants, type Invariant } from './invariants';
import { uniqueIndex, uniqueViolation } from './memory-unique';
import { incrementedColumns, isIncrement } from './patch-increment';
import { rowKey } from './row-key';
import { advanceVersion } from './search-index-version';
import { assertRowTenant } from './tenancy';
import { versionedMerge } from './version-lock';

/**
 * The patch with every `undefined` property dropped — `bindValues` skips them in Postgres, so a
 * patch built from optional input (`{ body: input.body }`) leaves the column alone in both drivers
 * rather than erasing it. `null` is the value that clears a column.
 */
const defined = (patch: object): object =>
  Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));

/**
 * Each `increment(n)` resolved against the row it lands on — what `"c" = "c" + $n` reads in
 * Postgres. A sum past int4 is the `22003` Postgres answers, with that state and its code.
 */
const resolved = (table: string, row: object, given: object): object => {
  const columns = incrementedColumns(given);
  if (columns.length === 0) return given;
  const stored = row as Readonly<Record<string, unknown>>;
  const patch = given as Readonly<Record<string, unknown>>;
  const values: Record<string, unknown> = { ...given };
  for (const property of columns) {
    // Own keys only: a property name is the caller's, and `__proto__` must read as absent.
    const step = Object.hasOwn(patch, property) ? patch[property] : undefined;
    const current = Object.hasOwn(stored, property) ? stored[property] : undefined;
    if (!isIncrement(step)) continue;
    // SQL's `NULL + n` is NULL. A NOT NULL counter never holds one; this mirrors the store anyway.
    if (typeof current !== 'number') {
      values[property] = current ?? null;
      continue;
    }
    const next = current + step.by;
    if (next < INT4_MIN || next > INT4_MAX) {
      throw driverError(`update ${table}`, { code: '22003', message: 'integer out of range' });
    }
    values[property] = next;
  }
  return values;
};

/**
 * The row a patch makes of a stored one: the patch's values over the row's own, narrowed to what
 * the store holds.
 *
 * Narrowed HERE, at the merge, because `$assert` judges the merged row and a money column's
 * `bigint` minor unit has to be the `number` the row will hold. `insertAll` narrows twice for the
 * same reason (`memory-repo.ts`), and narrowing twice is harmless: the second pass finds nothing
 * left to change.
 */
export const mergedRow = <Row>(entity: EntityCore<Row>, row: Row, patch: object): Row => {
  const given = resolved(entity.$table, row as object, defined(patch));
  const merged = narrowRow<Row>(entity.$columns, Object.assign({}, row, given));
  // A searchable entity's version moves past the stored one even inside one millisecond.
  const advanced = advanceVersion(entity, row, merged, (property) =>
    Object.hasOwn(given, property),
  );
  // A declared lock: a patch naming a version the row has left is stale, and every merge counts.
  return versionedMerge(entity, row, given, advanced, (stored) => rowKey(entity, stored));
};

/**
 * The rows a filtered update would write, judged as ONE batch: the patch merged into every
 * matched row, and every result judged against the rows this write does not touch and against the
 * results this same batch has already judged.
 *
 * `untouched` are the stored rows the filter did not match — including the rows of another tenant
 * and the soft-deleted ones, because the unique index in Postgres covers those too. `key` is the
 * key the store files a row under, handed in because that is the store's rule and this module must
 * not spell it a second time.
 *
 * The judgement is the whole batch's, so a refusal lands before anything is stored — the shape
 * `insertAll` already has, and the shape Postgres gives the statement it refuses.
 *
 * `patch` is one patch for every row (`updateWhere`) or the patch for each row (`updateMany`), where
 * `undefined` leaves that row out of the batch. `op` is the call a refusal names.
 */
export const judgeUpdate = <Row>(
  entity: EntityCore<Row>,
  matched: readonly Row[],
  patch: object | ((row: Row) => object | undefined),
  untouched: readonly Row[],
  key: (row: unknown) => string,
  op = 'updateWhere',
  /** The rules the patch can move (`judged-write.ts`): all of them unless the caller narrowed. */
  rules: readonly Invariant<Row>[] = entity.$invariants,
): readonly Row[] => {
  const patchOf = typeof patch === 'function' ? patch : () => patch;
  const judged: Row[] = [];
  const judgedKeys = new Set<string>();
  const untouchedKeys = new Set(untouched.map((row) => key(row)));
  // Built once and grown by each result: rebuilt per matched row, a sweep cost matched x stored.
  const taken = uniqueIndex(entity, untouched);
  for (const row of matched) {
    const given = patchOf(row);
    if (given === undefined) continue;
    const result = mergedRow(entity, row, given);
    // The same four judgements `write` makes, in the same order — on the merged row rather than
    // on the patch, and on the whole batch rather than on the row that happens to come first.
    assertRowTenant(entity.$name, entity.$tenantColumn, op, result);
    assertInvariants(entity.$name, rules, result);
    // The primary key: a result may not land on a key another row holds — neither one this write
    // does not touch, nor one an earlier result of this same batch took. A row's OWN old version
    // is not among them: it is the row this result replaces, and it never collides with itself.
    const resultKey = key(result);
    if (untouchedKeys.has(resultKey) || judgedKeys.has(resultKey)) {
      throw uniqueViolation(entity, `${entity.$table}_pkey`);
    }
    // The unique constraints, against the same two sets. The rows this batch matched are not in
    // either: each of them is replaced by its own result, which is judged here instead.
    const clash = taken.clash(result);
    if (clash !== undefined) throw uniqueViolation(entity, clash);
    taken.add(result);
    judged.push(result);
    judgedKeys.add(resultKey);
  }
  return judged;
};
