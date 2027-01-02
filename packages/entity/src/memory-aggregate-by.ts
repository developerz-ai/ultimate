// Single responsibility: the in-memory driver's `aggregateBy` — rows filed by the value of each
// group column (`value-key.ts`: a set that answers what `=` answers) and by their bucket of time,
// then every measure folded over each group exactly as `aggregate({ … })` folds the whole chain.

import {
  assertGroupCount,
  type GroupedReads,
  groupKeyValue,
  groupsFrom,
  planAggregateBy,
} from './aggregate-by';
import { valueAt } from './cursor';
import type { EntityCore } from './entity';
import { measuresOf } from './memory-measures';
import type { FindManyArgs } from './repo';
import { bucketStart } from './time-bucket';
import { valueKey } from './value-key';

interface Group<Row> {
  readonly values: readonly unknown[];
  readonly bucket: Date | null;
  readonly rows: Row[];
}

export const memoryAggregateBy = <Row>(
  entity: EntityCore<Row>,
  select: (args: FindManyArgs, operation: string) => { found: Row[] },
): GroupedReads => ({
  async aggregateBy(spec, args = {}) {
    const plan = planAggregateBy(entity, spec);
    const { found } = select(args, 'aggregateBy');
    const fold = measuresOf(entity, plan.measures);
    const groups = new Map<string, Group<Row>>();
    for (const row of found) {
      let bucket: Date | null = null;
      if (plan.bucket !== null) {
        const at = valueAt(row, plan.bucket.on);
        // A row with no instant is in no bucket — Postgres' statement says `is not null`.
        if (!(at instanceof Date)) continue;
        bucket = bucketStart(at, plan.bucket.unit, plan.bucket.timeZone);
      }
      const values = plan.keys.map((key) => groupKeyValue(key, valueAt(row, key.path)));
      // NULL files with NULL, as `group by` puts every row without a value in one group.
      const filed = JSON.stringify([
        bucket?.getTime() ?? null,
        ...values.map((value, index) =>
          value === null
            ? null
            : valueKey({ kind: plan.keys[index]?.kind, elementKind: undefined }, value),
        ),
      ]);
      const group = groups.get(filed);
      if (group !== undefined) {
        group.rows.push(row);
        continue;
      }
      groups.set(filed, { values, bucket, rows: [row] });
      assertGroupCount(entity, plan, groups.size);
    }
    return groupsFrom(
      entity,
      plan,
      [...groups.values()].map(({ values, bucket, rows }) => ({
        values,
        bucket,
        measures: fold(rows),
      })),
    );
  },
});
