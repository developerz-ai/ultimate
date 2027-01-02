// Single responsibility: the Postgres driver's aggregate reads — `countBy`, `aggregate`,
// `approximateCount` and `series` — each one statement under the read path's plan.
// Split from `pg-driver.ts` at its line ceiling; the rules are the shared files' (`aggregate.ts`,
// `count-by.ts`, `time-bucket.ts`), so memory and Postgres answer every one of these alike.

import { type DbClient, withStatementAttribution } from '@ultimat3/db';
import { aggregateColumnOf, aggregateMinor, assertOneUnit, type MoneyUnit } from './aggregate';
import type { GroupedReads } from './aggregate-by';
import { decodeAggregate } from './aggregate-decode';
import { moneyColumns } from './column';
import { countsFrom, groupColumnOf, groupValue, MAX_GROUPS } from './count-by';
import type { EntityCore } from './entity';
import { type CountByOptions, countByFilter, type MeasureReads } from './measures';
import { postgresAggregateBy } from './pg-aggregate-by';
import { postgresMeasures, unitsFrom } from './pg-measures';
import type { ReadShape } from './pg-sql';
import {
  type AggregateRow,
  aggregateStatement,
  countByStatement,
  estimateStatement,
  type GroupRow,
  moneyAggregateStatement,
  moneySeriesStatement,
  type SeriesRow,
  seriesStatement,
} from './pg-sql-aggregate';
import { readPlan } from './plan';
import type { FindManyArgs, Repo } from './repo';
import { assertBucketCount, type SeriesPlan, seriesFrom, seriesPlanOf } from './time-bucket';
import type { MoneyValue } from './types';

type AggregateReads<Row> = Pick<
  Required<Repo<Row>>,
  'aggregate' | 'approximateCount' | 'countBy' | 'series'
> &
  MeasureReads &
  GroupedReads;

const shapeOf = (args: FindManyArgs): ReadShape => ({
  includeDeleted: args.includeDeleted === true,
});

export const postgresAggregates = <Row>(
  entity: EntityCore<Row>,
  client: () => DbClient,
): AggregateReads<Row> => {
  const attributed = <T>(op: string, send: () => Promise<T>): Promise<T> =>
    withStatementAttribution(entity.$name, op, send);

  const moneyOf = (column: string, unit: MoneyUnit, text: string): MoneyValue => ({
    minor: aggregateMinor(entity, 'sum', column, text),
    currency: unit.currency,
    ...(unit.scale === null ? {} : { scale: unit.scale }),
  });

  /** One bucket's value: the count, or the sum decoded as `sum()` decodes it. */
  const pointValue = (plan: SeriesPlan, row: SeriesRow, unit: MoneyUnit | undefined): unknown => {
    if (plan.sum === null) return Number(row.bucket_count);
    const text = row.bucket_value;
    if (text === null || text === undefined) return null;
    const kind = plan.sum.column.$meta.kind;
    if (kind !== 'money') return decodeAggregate('sum', kind, String(text));
    return unit === undefined ? null : moneyOf(plan.sum.property, unit, String(text));
  };

  return {
    ...postgresMeasures(entity, client),
    ...postgresAggregateBy(entity, client),

    async countBy(column, args = {}, options: CountByOptions = {}) {
      const op = 'countBy';
      const grouped = groupColumnOf(entity, column, op);
      const where = countByFilter(entity, options);
      const plan = readPlan(entity, args, op);
      // One group past the bound, for the same reason a page reads one row past its limit: the
      // presence of that group is what says the answer was never going to fit, and `countsFrom`
      // refuses it rather than hand back a breakdown missing its tail.
      const rows = await attributed(op, () =>
        client().query<GroupRow>(
          countByStatement(entity, plan, shapeOf(args), column, MAX_GROUPS + 1, where),
        ),
      );
      return countsFrom(
        entity,
        column,
        op,
        rows.map((row) => [groupValue(grouped, row.group_value), Number(row.group_count)] as const),
      );
    },

    async aggregate(fn, column, args = {}) {
      const op = fn;
      const declared = aggregateColumnOf(entity, fn, column);
      const plan = readPlan(entity, args, op);
      const shape = shapeOf(args);
      // `aggregateColumnOf` refused an average of money, which no unit would make an amount.
      const money =
        declared.$meta.kind === 'money' && fn !== 'avg'
          ? { fn, columns: moneyColumns(column, declared.$meta) }
          : null;
      const row = await attributed(op, () =>
        client().one<AggregateRow>(
          money === null
            ? aggregateStatement(entity, plan, shape, fn, column)
            : moneyAggregateStatement(entity, plan, shape, money.fn, money.columns),
        ),
      );
      const text = row?.agg_value;
      if (text === null || text === undefined) return null;
      if (money === null) return decodeAggregate(fn, declared.$meta.kind, String(text));
      // Judged before an amount is made of it: over two units it is a number in neither.
      const unit = assertOneUnit(entity, fn, column, unitsFrom(row?.agg_units));
      if (unit === undefined) return null;
      return {
        minor: aggregateMinor(entity, fn, column, String(text)),
        currency: unit.currency,
        ...(unit.scale === null ? {} : { scale: unit.scale }),
      };
    },

    /**
     * `reltuples`, the planner's own estimate — one row out of `pg_class`, constant time. `count(*)`
     * walks every visible row, so past a few million it trips a web role's `statement_timeout`.
     */
    async approximateCount(args = {}) {
      const op = 'approximateCount';
      // Built and therefore GUARDED: tenancy still applies, and a filtered chain is refused here
      // rather than answered with the whole table's estimate.
      readPlan(entity, args, op);
      const row = await attributed(op, () =>
        client().one<{ estimate: unknown }>(estimateStatement(entity.$table)),
      );
      const estimate = Number(row?.estimate ?? -1);
      // `-1` is what Postgres 14+ stores for a table nobody has analysed. That is an absence of an
      // estimate, not an estimate of zero, and answering `0` would read exactly like an empty
      // table to every caller.
      return Number.isFinite(estimate) && estimate >= 0 ? estimate : null;
    },

    async series(spec, args = {}) {
      const op = 'series';
      const series = seriesPlanOf(entity, spec);
      const plan = readPlan(entity, args, op);
      const shape = shapeOf(args);
      const sum = series.sum;
      const money =
        sum?.column.$meta.kind === 'money' ? moneyColumns(sum.property, sum.column.$meta) : null;
      // One bucket past the bound, as `countBy` reads one group past it: its presence is the
      // refusal, never a chart missing its tail.
      const limit = MAX_GROUPS + 1;
      const answered = await attributed(op, () =>
        client().query<SeriesRow>(
          money === null
            ? seriesStatement(entity, plan, shape, series, sum?.property ?? null, limit)
            : moneySeriesStatement(entity, plan, shape, series, money, limit),
        ),
      );
      // The one row of a money series without a bucket says its units and no more.
      const rows = answered.filter((row) => row.bucket_ms !== null);
      // Before a sum is judged or decoded, as memory asks before it folds one: too many is one refusal,
      // whatever the amounts in them would say.
      assertBucketCount(entity, series, rows.length);
      const unit =
        money === null || sum === null
          ? undefined
          : assertOneUnit(entity, 'sum', sum.property, unitsFrom(answered[0]?.bucket_units));
      return seriesFrom(
        entity,
        series,
        rows.map((row) => ({
          bucket: new Date(Number(row.bucket_ms)),
          value: pointValue(series, row, unit),
        })),
      );
    },
  };
};
