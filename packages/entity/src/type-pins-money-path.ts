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

type AndWhere = ReadBuilder<Order>['andWhere'];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** An app that reads the column's type off the method gets columns alone, as before the parts. */
export type _TheColumnReadOffTheMethodIsAColumn = Assert<
  Same<Parameters<AndWhere>[0], keyof Order & string>
>;
type Sealing = { readonly sealed: 'label'; readonly opaque: 'label' };
export type _AndNoSealedOne = Assert<
  Same<
    Parameters<ReadBuilder<Order, Sealing>['andWhere']>[0],
    Exclude<keyof Order & string, 'label'>
  >
>;

/** Whether a comparison of that path compiles. */
type Names<Path extends string> = AndWhere extends (
  column: Path,
  op: 'eq',
  value: unknown,
) => ReadBuilder<Order>
  ? true
  : false;
type Refuses<Path extends string> = Names<Path> extends true ? false : true;

export type _AmountAndCurrencyAreFilterable = Assert<Names<'total.minor' | 'total.currency'>>;
export type _ANullableAmountIsToo = Assert<Names<'refund.minor' | 'refund.currency'>>;
/** The scale says which units `minor` counts: no predicate names it, at run time either. */
export type _TheScaleIsNot = Assert<Refuses<'total.scale'>>;
export type _NorAPartNoAmountHas = Assert<Refuses<'total.amount'>>;
export type _NorAPartOfAnotherKind = Assert<Refuses<'label.currency'>>;
export type _NorAPartOfAWiderObject = Assert<Refuses<'payload.currency'>>;
export type _NorAColumnTheRowLacks = Assert<Refuses<'price.currency'>>;
export type _NorAnyString = Assert<Refuses<string>>;

/** A NULL test takes the same parts and no value; a comparison of one has to name it. */
export type _ANullTestTakesAPart = Assert<
  AndWhere extends (column: 'refund.minor', op: 'is-null') => ReadBuilder<Order> ? true : false
>;
export type _AComparisonNamesItsValue = Assert<
  AndWhere extends (column: 'refund.minor', op: 'eq') => ReadBuilder<Order> ? false : true
>;
