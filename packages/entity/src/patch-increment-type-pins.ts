// Compile-time pins for `increment(n)`: which write positions take one and on which columns. Source,
// not a `.test.ts`, for `type-pins.ts`'s reason — `tsc -b` never reads a test file, so an assertion
// there could never fail. Everything here is erased; a regression is a build error.

import type { integer, text } from './columns';
import type { Increment, RowUpdate } from './patch-increment';
import type { Table } from './query';
import type { RowOf } from './types';

type Assert<T extends true> = T;

type PinColumns = {
  readonly id: ReturnType<typeof text>;
  readonly label: ReturnType<typeof text>;
  readonly failures: ReturnType<ReturnType<typeof integer>['default']>;
  readonly spare: ReturnType<ReturnType<typeof integer>['nullable']>;
};
type PinRow = RowOf<PinColumns>;
type PinTable = Table<PinRow, PinColumns>;

/** A NOT NULL integer() counter takes a step; the reset is its plain value. */
export type PinIncrementOnCounter = Assert<
  { failures: Increment } extends RowUpdate<PinRow> ? true : false
>;
export type PinResetIsAValue = Assert<{ failures: 0 } extends RowUpdate<PinRow> ? true : false>;

/** A text column and a nullable integer (`NULL + n` is NULL) take none. */
export type PinNoIncrementOnText = Assert<
  { label: Increment } extends RowUpdate<PinRow> ? false : true
>;
export type PinNoIncrementOnNullable = Assert<
  { spare: Increment } extends RowUpdate<PinRow> ? false : true
>;

/** The four writes that take one: a chain's updateAll, update(id), updateWhereReturning. */
export type PinUpdateAllTakesIt = Assert<
  { failures: Increment } extends Parameters<PinTable['updateAll']>[0] ? true : false
>;
export type PinUpdateTakesIt = Assert<
  { failures: Increment } extends Parameters<PinTable['update']>[1] ? true : false
>;
export type PinUpdateWhereReturningTakesIt = Assert<
  { failures: Increment } extends Parameters<PinTable['updateWhereReturning']>[1] ? true : false
>;

/** And the ones that never do: a filter, an insert, an upsert, updateMany. */
export type PinNotInAFilter = Assert<
  { failures: Increment } extends Parameters<PinTable['where']>[0] ? false : true
>;
export type PinNotInAnInsert = Assert<
  { id: string; label: string; failures: Increment } extends Parameters<PinTable['insert']>[0]
    ? false
    : true
>;
export type PinNotInAnUpsert = Assert<
  readonly { id: string; label: string; failures: Increment }[] extends Parameters<
    PinTable['upsertAll']
  >[0]
    ? false
    : true
>;
export type PinNotInUpdateMany = Assert<
  readonly { id: string; patch: { failures: Increment } }[] extends Parameters<
    PinTable['updateMany']
  >[0]
    ? false
    : true
>;

/** A look-alike is no increment: the brand is not spellable from a plain object. */
export type PinLookAlikeIsNot = Assert<{ by: number } extends Increment ? false : true>;
