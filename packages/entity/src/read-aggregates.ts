// Single responsibility: the chain's aggregate terminals — `countBy`, the four SQL aggregates,
// `approximateCount` and `series` — typed by the row and forwarded to the row-agnostic repository.
// Split from `query.ts` at its line ceiling; the chain's arguments arrive as `args()`, so every
// terminal here counts exactly the rows `count()` counts.

import { type AggregateBucket, aggregateByUnsupported, type GroupedReads } from './aggregate-by';
import type {
  AskedMeasures,
  CountByOptions,
  MeasureCall,
  MeasureFn,
  MeasureMap,
  MeasureReads,
} from './measures';
import { assertMeasureCount, filterSlots, measuresUnsupported } from './measures';
import type { MoneyPath } from './money-path';
import { checkedPredicate, type Operator } from './operator';
import type { Repo } from './repo';
import { seriesUnsupported } from './series-unsupported';
import type { SeriesPoint, SeriesUnit, SeriesValue } from './time-bucket';
import type { MoneyValue, NoSealedKeys, SealedKeySet } from './types';

/** The properties a series may bucket by: a `timestamp()` column, nullable or not, never sealed. */
export type TimestampKeys<Row, S extends SealedKeySet = NoSealedKeys> = {
  [K in keyof Row & string]: K extends S['sealed']
    ? never
    : [NonNullable<Row[K]>] extends [Date]
      ? K
      : never;
}[keyof Row & string];

/** What one bucket's `value` is: a count, or the sum `sum()` would answer over that bucket. */
export type SeriesValueOf<Row, V> = V extends 'count'
  ? number
  : V extends { readonly sum: infer K extends keyof Row }
    ? (Row[K] extends MoneyValue | null ? MoneyValue : string) | null
    : never;

/**
 * One filter of a measure: `andWhere`'s three arguments, as a tuple. `S` is carried for the
 * signature's sake only: excluding opaque columns inside `aggregate`'s generic constraint makes a
 * sealed chain incomparable with an unsealed one (`tableFor`'s one cast), so a sealed column here is
 * refused at RUNTIME, by `sealed-repo.ts`, as an `andWhere` built from a string is.
 */
export type MeasureFilter<Row, _S extends SealedKeySet = NoSealedKeys> = readonly [
  column: keyof Row & string,
  op: Operator,
  value?: unknown,
];

/** One output of `aggregate({ name: measure })`, typed by the row. */
export interface ChainMeasure<Row, S extends SealedKeySet = NoSealedKeys> {
  readonly fn: MeasureFn;
  readonly column?: Exclude<keyof Row & string, S['sealed']>;
  readonly where?: readonly MeasureFilter<Row, S>[];
}

/**
 * What `aggregate` and `aggregateBy` take: a `ChainMeasure`, or a count of a column's different values.
 * A type of its own, so that code which handles every `fn` of a `ChainMeasure` and no other still does.
 */
export type MeasureInput<Row, S extends SealedKeySet = NoSealedKeys> =
  | ChainMeasure<Row, S>
  | {
      readonly fn: 'countDistinct';
      readonly column: Exclude<keyof Row & string, S['sealed']>;
      readonly where?: readonly MeasureFilter<Row, S>[];
    };

/** What one measure answers: a count is a number, the rest what `sum`/`avg`/`min`/`max` answer. */
export type MeasureValueOf<Row, M> = M extends { readonly fn: 'count' }
  ? number
  : M extends { readonly fn: 'avg' }
    ? string | null
    : M extends { readonly fn: 'sum'; readonly column: infer K extends keyof Row }
      ? (Row[K] extends MoneyValue | null ? MoneyValue : string) | null
      : M extends { readonly fn: 'min' | 'max'; readonly column: infer K extends keyof Row }
        ? Row[K] | null
        : never;

/** Each function and each column `M` may name, one at a time: any of their answers. */
type AnyValueOf<Row, M> = M extends { readonly fn: infer F; readonly column?: infer K }
  ? F extends 'count' | 'countDistinct'
    ? number
    : K extends keyof Row
      ? MeasureValueOf<Row, { readonly fn: F; readonly column: K }>
      : never
  : never;

/** Every measure's answer, by its name. */
type MeasureValues<Row, M> = { readonly [N in keyof M]: AnyValueOf<Row, M[N]> };

/** What `aggregateBy` may group by: a column of its own, or a money column's currency. */
export type GroupColumn<Row, S extends SealedKeySet = NoSealedKeys> =
  Exclude<keyof Row & string, S['sealed']> | Extract<MoneyPath<Row>, `${string}.currency`>;

/** `never` for a union: which of its members a value is, the type does not say. */
type OnlyOne<T, U = T> = T extends unknown ? ([U] extends [T] ? T : never) : never;

/** The columns `C` names whatever it holds: a tuple's elements of one name, and none of an array. */
type SurelyIn<C> = C extends readonly [infer First, ...infer Rest]
  ? OnlyOne<First> | SurelyIn<Rest>
  : never;

/** The names of `M` where they are written out. A map built elsewhere may hold any, and says none. */
type NamesOf<M> = string extends keyof M ? never : keyof M;

/** A group's value of column `P`: the row's own, or an amount's currency. */
type GroupValue<Row, P> = P extends keyof Row ? Row[P] : string | null;

/**
 * One group of `aggregateBy`: its columns' values, its bucket when one was asked, its measures. `C` is
 * the list of columns as it was written. A column that may not be in it, `[key]` or an array built
 * elsewhere, is optional on the row: the answer holds the columns asked for and no other. One with the
 * name of a measure, or of the bucket, is that measure or bucket: a call that asks for both is refused.
 */
export type AggregateByRow<Row, C extends readonly string[], M, B> = C extends unknown
  ? { readonly [P in SurelyIn<C> & string]: GroupValue<Row, P> } & {
      readonly [P in Exclude<
        C[number],
        SurelyIn<C> | NamesOf<M> | (B extends AggregateBucket ? 'bucket' : never)
      >]?: GroupValue<Row, P>;
    } & MeasureValues<Row, M> &
      (B extends AggregateBucket ? { readonly bucket: Date } : unknown)
  : never;

/** `ReadBuilder.series`'s argument. `timeZone` is required: there is no ambient zone. */
export interface SeriesOptions<On, V> {
  readonly on: On;
  readonly unit: SeriesUnit;
  readonly timeZone: string;
  readonly value: V;
}

export interface ReadAggregates<Row, S extends SealedKeySet = NoSealedKeys> {
  /**
   * The grouped count: one statement, one entry per distinct value of `column`, keyed by that
   * value — the aggregate a `count()` per row is the N+1 of. `recount every post's likes` is one
   * `likes.andWhere('postId', 'in', ids).countBy('postId')`, not one statement per post.
   *
   * Counts the whole predicate, exactly as `count()` does: the chain's filters, its tenancy and
   * its soft-delete visibility, never its page. A value nothing matched is absent rather than `0`,
   * which is what `group by` returns and what lets a caller tell "none" from "never asked".
   * Entries come back biggest group first, ties by the value, `null` — the group every row without
   * one shares — last.
   *
   * Refused rather than answered: a column whose values a map cannot be keyed by (a timestamp, a
   * jsonb, money), and a chain matching more distinct values than one statement should answer with.
   */
  countBy<K extends Exclude<keyof Row & string, S['sealed']>>(
    column: K,
    options?: { readonly where?: readonly MeasureFilter<Row, S>[] },
  ): Promise<ReadonlyMap<Row[K], number>>;
  /**
   * Several measures over the chain's rows in ONE statement, each with its own filter — the
   * dashboard tile a `count()` per status is the N+1 of:
   * `orders.where({ orgId }).aggregate({ all: { fn: 'count' }, paid: { fn: 'count', where:
   * [['status', 'eq', 'paid']] }, revenue: { fn: 'sum', column: 'total' } })`.
   *
   * Each `where` is `count(*) filter (where …)`: it narrows that measure only, inside the rows
   * `count()` would count (filters, tenancy, soft delete). A `count` answers a number (0 over no
   * rows); every other measure answers exactly what `sum`/`avg`/`min`/`max` answer, `null` over
   * none. Refused as they are: a kind with no aggregate, avg over money, a mixed currency.
   * `countBy(col, { where })` is the grouped form: a group none of whose rows satisfy `where` is
   * present with 0, which is what tells it from `andWhere(…).countBy(col)`.
   */
  aggregate<M extends Readonly<Record<string, ChainMeasure<Row, S>>>>(
    measures: M,
  ): Promise<{ readonly [N in keyof M]: MeasureValueOf<Row, M[N]> }>;
  /** With a distinct count among them. A form of its own: the one above answers as it always did. */
  aggregate<M extends Readonly<Record<string, MeasureInput<Row, S>>>>(
    measures: M,
  ): Promise<AggregateByRow<Row, readonly [], M, undefined>>;
  /**
   * `aggregate`'s measures once per group, in ONE statement: the breakdown by several columns that
   * a `countBy` per column, or a fold over every row, is the hand-written form of —
   * `payments.where({ orgId }).aggregateBy(['method', 'status'], { n: { fn: 'count' }, gross: { fn:
   * 'sum', column: 'amount' } })`. Rows are plain objects: the group's columns, then its measures.
   *
   * `bucket: { on, unit, timeZone }` groups by a span of time as well, truncated as `series`
   * truncates, answered as `row.bucket`; the columns may then be `[]`. A money column is grouped by
   * its currency, `'amount.currency'`, which is also what makes `sum` over several currencies one
   * answer per currency rather than a refusal.
   *
   * Ordered by bucket, then by the columns in the order given, `null` last. A combination no row
   * has is absent. Refused: a column with no equality both drivers share (an instant, a `json()`,
   * a decimal), a measure named as a column is, and more groups than one statement should answer.
   */
  aggregateBy<
    const C extends readonly GroupColumn<Row, S>[],
    M extends Readonly<Record<string, MeasureInput<Row, S>>>,
    B extends AggregateBucket<TimestampKeys<Row, S>>,
  >(
    columns: C,
    measures: M,
    options: { readonly bucket: B },
  ): Promise<readonly AggregateByRow<Row, C, M, B>[]>;
  /** No bucket asked, so none on the row: an option object that may lack one is neither form. */
  aggregateBy<
    const C extends readonly GroupColumn<Row, S>[],
    M extends Readonly<Record<string, MeasureInput<Row, S>>>,
  >(
    columns: C,
    measures: M,
    options?: { readonly bucket?: undefined },
  ): Promise<readonly AggregateByRow<Row, C, M, undefined>[]>;
  /**
   * The four SQL aggregates, over exactly the rows `count()` counts — the chain's filters, its
   * tenancy and its soft-delete visibility, never its page. "Total spend this month" is
   * `payments.where({ orgId }).andWhere('paidAt', 'gte', from).sum('amount')`, one statement,
   * rather than a page loop or a hand-written query outside every guard this layer applies.
   *
   * **Never a float.** `sum` and `avg` answer decimal TEXT whatever the column was — the sum of a
   * million `integer` rows is not an `integer` and `Number()` on it loses digits past 2^53 — and a
   * money column answers a `MoneyValue` in integer minor units. `min`/`max` answer the row's own
   * type, because the answer is one of the values that went in.
   *
   * `null` for an empty set in every one of them, which is what SQL answers: a `0` would claim
   * rows were seen.
   *
   * Refused rather than answered: a kind with no aggregate the two drivers can agree on (`text`
   * ordering is the database's collation here and JS code-unit order there), `avg` over money
   * (every answer would be a silent rounding of a fraction of a minor unit), and an amount
   * covering more than one currency or scale.
   */
  sum<K extends keyof Row & string>(
    column: K,
  ): Promise<(Row[K] extends MoneyValue | null ? MoneyValue : string) | null>;
  avg<K extends keyof Row & string>(column: K): Promise<string | null>;
  min<K extends keyof Row & string>(column: K): Promise<Row[K] | null>;
  max<K extends keyof Row & string>(column: K): Promise<Row[K] | null>;
  /**
   * The planner's own row estimate for the table — `reltuples`, one row out of `pg_class`, and the
   * only count that stays constant time as the table grows. `count()` walks every visible row
   * because MVCC gives it no shortcut, so past a few million it is the read that trips a web
   * role's `statement_timeout` and no index can make it cheaper.
   *
   * The whole TABLE, never the chain's filters — a filtered chain is `X_APPROXIMATE_COUNT_FILTERED`
   * rather than an estimate that answers a different question than the one asked. `null` when the
   * table has never been analysed, which is the absence of an estimate and not an estimate of zero.
   */
  approximateCount(): Promise<number | null>;
  /**
   * Rows per time bucket, in the zone named — "signups per day in this person's zone" is
   * `users.where({ orgId }).series({ on: 'createdAt', unit: 'day', timeZone, value: 'count' })`,
   * one statement, under the chain's filters, tenancy and soft-delete visibility, never its page.
   *
   * `unit` is `minute`, `hour`, `day`, `week` (from Monday) or `month`, truncated as Postgres'
   * `date_trunc(unit, col, zone)` truncates — so a DST day has 23 or 25 hours and 23:30 UTC is the
   * next day in Tokyo. `value` is `'count'` or `{ sum: column }`, never a float. Ascending; a
   * bucket with no rows is absent (the range is the caller's); past `MAX_GROUPS` buckets it is
   * refused (`X_ENTITY_SERIES_INVALID`), never truncated.
   */
  series<
    On extends TimestampKeys<Row, S>,
    V extends SeriesValue<Exclude<keyof Row & string, S['sealed']>>,
  >(spec: SeriesOptions<On, V>): Promise<readonly SeriesPoint<SeriesValueOf<Row, V>>[]>;
}

/** The members of `Repo` these read, none of which names the row — so any repository fits. */
type AggregateRepo = Pick<Repo<unknown>, 'aggregate' | 'approximateCount' | 'series'> & {
  countBy(
    column: string,
    args?: Parameters<Repo['count']>[0],
    options?: CountByOptions,
  ): Promise<ReadonlyMap<unknown, number>>;
  readonly aggregates?: MeasureReads['aggregates'];
  readonly aggregateBy?: GroupedReads['aggregateBy'];
};

const isTuple = (slot: unknown): slot is MeasureFilter<Readonly<Record<string, unknown>>> =>
  Array.isArray(slot) && typeof slot[0] === 'string';

/** A chain's tuples as the repository's predicates, each refused on the line that wrote it. */
const predicatesOf = (entity: { readonly $name: string }, where: unknown, call: MeasureCall) =>
  filterSlots(entity, call, where, isTuple).map(([column, op, value]) =>
    checkedPredicate(entity.$name, column, op, value),
  );

const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null;

/** What untyped code sent for a map or a measure goes on as it is: `planMeasures` refuses it by name. */
const unjudged = <T>(sent: unknown): T => sent as T;

/** A chain's measures as the repository's, every filter judged on the line that wrote it. */
const measuresFrom = <Row, S extends SealedKeySet>(
  entity: { readonly $name: string },
  measures: Readonly<Record<string, MeasureInput<Row, S>>>,
  call: MeasureCall,
): AskedMeasures => {
  if (!isObject(measures)) return unjudged(measures);
  // `fromEntries` and never `map[name] = …`: a name is the caller's, and `__proto__` is a setter there.
  return Object.fromEntries(
    Object.entries(measures).map(([name, measure]): [string, AskedMeasures[string]] => {
      if (!isObject(measure)) return [name, unjudged(measure)];
      const { where, ...rest } = measure;
      if (where === undefined) return [name, rest];
      return [name, { ...rest, where: predicatesOf(entity, where, call) }];
    }),
  );
};

/** `countDistinct` of a repository that has no word for it: `countBy`'s groups ARE the values. */
const distinctByGroups = async (
  repo: AggregateRepo,
  { column = '', where = [] }: AskedMeasures[string],
  args: Parameters<Repo['count']>[0],
): Promise<number> => {
  // Among the chain's own filters: a group none of whose rows are counted is no group to answer with,
  // and NULL is no value, so its group may not be the one too many that a `countBy` refuses.
  const present = { column, op: 'is-not-null', value: null } as const;
  const groups = await repo.countBy(column, {
    ...args,
    where: [...(args?.where ?? []), ...where, present],
  });
  return groups.size;
};

export const readAggregates = <Row, S extends SealedKeySet>(
  entity: { readonly $name: string },
  repo: AggregateRepo,
  args: () => Parameters<Repo['count']>[0],
): ReadAggregates<Row, S> => ({
  // The one cast on each of these, and it is the same seam `select()` has: the driver contract is
  // row-agnostic because a column name is a runtime string there, while the chain knows which
  // property it just named and therefore what comes back.
  sum: async <K extends keyof Row & string>(column: K) =>
    (await repo.aggregate('sum', column, args())) as
      | (Row[K] extends MoneyValue | null ? MoneyValue : string)
      | null,
  avg: async (column: keyof Row & string) =>
    (await repo.aggregate('avg', column, args())) as string | null,
  min: async <K extends keyof Row & string>(column: K) =>
    (await repo.aggregate('min', column, args())) as Row[K] | null,
  max: async <K extends keyof Row & string>(column: K) =>
    (await repo.aggregate('max', column, args())) as Row[K] | null,

  approximateCount: async () => repo.approximateCount(args()),

  countBy: async <K extends keyof Row & string>(
    column: K,
    options?: { readonly where?: readonly MeasureFilter<Row, S>[] },
  ) =>
    (await repo.countBy(
      column,
      args(),
      options?.where === undefined
        ? {}
        : { where: predicatesOf(entity, options.where ?? [], 'aggregate') },
    )) as ReadonlyMap<Row[K], number>,

  aggregate: async <M extends Readonly<Record<string, MeasureInput<Row, S>>>>(measures: M) => {
    if (repo.aggregates === undefined) throw measuresUnsupported(entity.$name);
    const asked = measuresFrom(entity, measures, 'aggregate');
    // Both came in one release: a repository without `aggregateBy` knows a `MeasureFn` and no more.
    const isNew = ([, measure]: [string, AskedMeasures[string] | null]): boolean =>
      repo.aggregateBy === undefined && measure?.fn === 'countDistinct';
    const each = Object.entries(asked ?? {});
    const later = each.filter(isNew);
    // Whole, where nothing is taken out of it: a map or a measure that is none is its planner's to refuse.
    if (later.length === 0) {
      return (await repo.aggregates(asked as MeasureMap, args())) as MeasureValues<Row, M>;
    }
    // Of the whole call: what is left for `aggregates` is a part of it, or nothing it would judge.
    assertMeasureCount(entity, each.length);
    const known = Object.fromEntries(each.filter((one) => !isNew(one))) as MeasureMap;
    const answers =
      later.length === each.length ? [] : Object.entries(await repo.aggregates(known, args()));
    for (const [name, measure] of later) {
      answers.push([name, await distinctByGroups(repo, measure, args())]);
    }
    // The same seam `sum` has: the repository is row-agnostic, the chain knows the measures.
    return Object.fromEntries(answers) as MeasureValues<Row, M>;
  },

  aggregateBy: async <
    C extends readonly string[],
    M extends Readonly<Record<string, MeasureInput<Row, S>>>,
    B extends AggregateBucket<TimestampKeys<Row, S>> | undefined,
  >(
    columns: C,
    measures: M,
    options?: { readonly bucket?: B },
  ) => {
    if (repo.aggregateBy === undefined) throw aggregateByUnsupported(entity.$name);
    const rows = await repo.aggregateBy(
      {
        by: columns,
        measures: measuresFrom(entity, measures, 'aggregateBy'),
        bucket: options?.bucket,
      },
      args(),
    );
    return rows as readonly AggregateByRow<Row, C, M, B>[];
  },

  series: async <On extends TimestampKeys<Row, S>, V>(spec: SeriesOptions<On, V>) => {
    if (repo.series === undefined) throw seriesUnsupported(entity.$name);
    const points = await repo.series({ ...spec, value: spec.value as SeriesValue }, args());
    return points as readonly SeriesPoint<SeriesValueOf<Row, V>>[];
  },
});
