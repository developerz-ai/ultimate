// Compile-time pins for what a row of `aggregateBy` promises: a column that was surely asked for is
// on it, one that may not have been is optional. The answer holds the columns asked for and no other,
// so `row.status.toUpperCase()` threw where the type said it was there. Source, not a test: `tsc -b`
// never reads a `.test.ts`, so a pin there cannot fail. What a call infers is `aggregate-by.test.ts`'s.

import type { AggregateBucket } from './aggregate-by';
import type { MeasureFn } from './measures';
import type { ReadBuilder } from './query';
import type { AggregateByRow, MeasureInput } from './read-aggregates';
import type { MoneyValue } from './types';

/** Fails to compile when `T` is anything but `true`. */
type Assert<T extends true> = T;
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

interface Payment {
  readonly id: string;
  readonly method: string | null;
  readonly status: string;
  readonly amount: MoneyValue;
}

type Either = 'method' | 'status';
type RowBy<
  C extends readonly string[],
  B = undefined,
  M = { readonly n: { readonly fn: 'count' } },
> = AggregateByRow<Payment, C, M, B>;

type Written = RowBy<readonly ['method', 'status', 'amount.currency']>;
export type _AListWrittenOutPromisesEach = Assert<
  Same<
    Pick<Written, Either | 'amount.currency' | 'n'>,
    {
      readonly method: string | null;
      readonly status: string;
      readonly 'amount.currency': string | null;
      readonly n: number;
    }
  >
>;
export type _OneOfTwoIsOnTheRowOrNot = Assert<
  Same<RowBy<readonly [Either]>['status'], string | undefined>
>;
export type _WhatIsBesideItIsPromised = Assert<
  Same<RowBy<readonly ['method', Either]>['method'], string | null>
>;
export type _AnArrayPromisesNone = Assert<Same<RowBy<Either[]>['status'], string | undefined>>;
export type _OfTwoListsWhatBothNameIsPromised = Assert<
  Same<RowBy<readonly ['method'] | readonly ['method', 'status']>['method'], string | null>
>;
export type _ABucketAloneIsItsDate = Assert<
  Same<RowBy<readonly [], AggregateBucket>['bucket'], Date>
>;
/** `aggregateBy([key], { status: … })` with a `key` that may be `'status'`: the measure, or a refusal. */
export type _AMeasureOfThatNameIsTheMeasure = Assert<
  Same<
    RowBy<readonly [Either], undefined, { readonly status: { readonly fn: 'count' } }>['status'],
    number
  >
>;

/** `aggregateBy([key], …, { bucket })` with a `key` that may be `'bucket'`: the time, or a refusal. */
export type _TheBucketIsItsDateWhateverTheKeyMayBe = Assert<
  Same<
    AggregateByRow<
      Payment & { readonly bucket: string },
      readonly ['bucket' | 'status'],
      { readonly n: { readonly fn: 'count' } },
      AggregateBucket
    >['bucket'],
    Date
  >
>;

type Answer<M> = RowBy<readonly [], undefined, { readonly x: M }>['x'];
/** One of several measures is any of their answers: a distinct count alone is a number. */
export type _AMeasureThatMayBeADistinctCountMayBeANumber = Assert<
  Same<
    | Answer<{ readonly fn: 'countDistinct' | 'sum'; readonly column: 'status' }>
    | Answer<
        | { readonly fn: 'countDistinct'; readonly column: 'status' }
        | { readonly fn: 'sum'; readonly column: 'status' }
      >,
    number | string | null
  >
>;
export type _AndAnyMeasureAnyAnswer = Assert<
  MoneyValue | number | string | null extends Answer<MeasureInput<Payment>> ? true : false
>;

/** What a repository was written for: a `Record<MeasureFn, …>` that names each still names each. */
export type _TheFunctionsOfARepositoryAreTheseFive = Assert<
  Same<MeasureFn, 'count' | 'sum' | 'avg' | 'min' | 'max'>
>;
type Measures = Parameters<ReadBuilder<Payment>['aggregate']>[0][string];
export type _ADistinctCountIsOverAColumn = Assert<
  { readonly fn: 'countDistinct' } extends Measures ? false : true
>;
export type _AndTakesOne = Assert<
  { readonly fn: 'countDistinct'; readonly column: 'method' } extends Measures ? true : false
>;
