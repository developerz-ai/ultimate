// Compile-time pins for a money part in `andWhere`: `'price.currency'` ran on both drivers and did
// not compile, so the call `X_AGGREGATE_MIXED_CURRENCY` prints could not be pasted. Source, not a
// test: `tsc -b` never reads a `.test.ts`, so a pin there cannot fail.

import type { ReadBuilder } from './query';
import type { MoneyValue } from './types';

/** Fails to compile when `T` is anything but `true`. */
type Assert<T extends true> = T;

interface Order {
  readonly id: string;
  readonly total: MoneyValue;
  readonly refund: MoneyValue | null;
  readonly label: string;
  /** A `json()` column that holds more than an amount has no part a driver could name. */
  readonly payload: { readonly minor: number; readonly currency: string; readonly note: string };
}

/** What a comparison takes: `Parameters<…>` reads the last overload. */
type Compared = Parameters<ReadBuilder<Order>['andWhere']>[0];
type Names<Path extends string> = Path extends Compared ? true : false;
type Refuses<Path extends string> = Path extends Compared ? false : true;

export type _AmountAndCurrencyAreFilterable = Assert<Names<'total.minor' | 'total.currency'>>;
export type _ANullableAmountIsToo = Assert<Names<'refund.minor' | 'refund.currency'>>;
/** The scale says which units `minor` counts: no predicate names it, at run time either. */
export type _TheScaleIsNot = Assert<Refuses<'total.scale'>>;
export type _NorAPartNoAmountHas = Assert<Refuses<'total.amount'>>;
export type _NorAPartOfAnotherKind = Assert<Refuses<'label.currency'>>;
export type _NorAPartOfAWiderObject = Assert<Refuses<'payload.currency'>>;
export type _NorAColumnTheRowLacks = Assert<Refuses<'price.currency'>>;
export type _NorAnyString = Assert<string extends Compared ? false : true>;

/** The NULL tests are the first overload, and take the same parts. */
declare const chain: ReadBuilder<Order>;
export type _ANullTestTakesAPart = Assert<
  (typeof chain)['andWhere'] extends (column: 'refund.minor', op: 'is-null') => ReadBuilder<Order>
    ? true
    : false
>;
