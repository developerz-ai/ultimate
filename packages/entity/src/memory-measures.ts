// Single responsibility: the in-memory driver's `aggregates(measures)` and the filtered `countBy` —
// each measure folded over the rows its own filter keeps, by the same `matchesPredicate` the read
// path filters with and the same `foldAggregate` `aggregate()` answers with.

import { foldAggregate } from './aggregate-fold';
import { countsFrom, groupColumnOf } from './count-by';
import { valueAt } from './cursor';
import type { EntityCore } from './entity';
import {
  type CountByOptions,
  isCount,
  type MeasureReads,
  type PlannedMeasure,
  planMeasures,
  screenMeasureFilter,
} from './measures';
import { rowMatcher } from './memory-match';
import type { FindManyArgs } from './repo';
import { valueKey } from './value-key';

/** `memoryRepo`'s own read: the plan built and guarded, the visible rows it matches. */
type MemorySelect<Row> = (args: FindManyArgs, operation: string) => { found: Row[] };

type Holds = (row: unknown) => boolean;

const measureOf = <Row>(
  entity: EntityCore<Row>,
  measure: PlannedMeasure,
  holds: Holds | undefined,
  rows: readonly Row[],
) => {
  const kept = holds === undefined ? rows : rows.filter(holds);
  const { property, column } = measure;
  if (isCount(measure.fn)) {
    if (property === undefined) return kept.length;
    // `count(col)` counts non-null values; `?? null` reads an absent property as the NULL it is.
    const present = kept
      .map((row) => valueAt(row, property) ?? null)
      .filter((value) => value !== null);
    if (measure.fn === 'count') return present.length;
    const kind = column?.$meta.kind;
    return new Set(present.map((value) => valueKey({ kind, elementKind: undefined }, value))).size;
  }
  return foldAggregate(entity, measure.fn, property ?? '', column?.$meta.kind ?? 'integer', kept);
};

/**
 * Every measure over the rows it is handed, by the caller's names. Each filter's operands are read
 * HERE, once: Postgres refuses one it cannot read whatever the table holds, so it is refused where no
 * group is found too.
 */
export const measuresOf = <Row>(
  entity: EntityCore<Row>,
  planned: readonly PlannedMeasure[],
): ((rows: readonly Row[]) => Readonly<Record<string, unknown>>) => {
  const judged = planned.map((measure) => ({
    measure,
    holds: measure.where.length === 0 ? undefined : rowMatcher(entity, measure.where),
  }));
  return (rows) =>
    Object.fromEntries(
      judged.map(({ measure, holds }) => [measure.name, measureOf(entity, measure, holds, rows)]),
    );
};

export const memoryMeasures = <Row>(
  entity: EntityCore<Row>,
  select: MemorySelect<Row>,
): MeasureReads => ({
  async aggregates(measures, args = {}) {
    const planned = planMeasures(entity, measures);
    const { found } = select(args, 'aggregate');
    return measuresOf(entity, planned)(found);
  },
});

/**
 * `countBy` with a filter: every group the chain matched, counting only the rows `where` keeps — so
 * a group none of them satisfy is present with 0, as `count(*) filter (where …)` answers it. That
 * is what makes it not `andWhere(…).countBy(…)`, which drops the group.
 */
export const memoryCountBy = async <Row>(
  entity: EntityCore<Row>,
  select: MemorySelect<Row>,
  column: string,
  args: FindManyArgs = {},
  options: CountByOptions = {},
): Promise<ReadonlyMap<unknown, number>> => {
  groupColumnOf(entity, column, 'countBy');
  const where = screenMeasureFilter(entity, options.where ?? []);
  const { found } = select(args, 'countBy');
  const counted = rowMatcher(entity, where);
  const groups = new Map<unknown, number>();
  for (const row of found) {
    // `?? null`, so a property this row never carried lands in the group Postgres puts NULL in.
    const value = valueAt(row, column) ?? null;
    groups.set(value, (groups.get(value) ?? 0) + (counted(row) ? 1 : 0));
  }
  return countsFrom(entity, column, 'countBy', [...groups]);
};
