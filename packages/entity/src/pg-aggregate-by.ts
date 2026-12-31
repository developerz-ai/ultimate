// Single responsibility: the Postgres driver's `aggregateBy` — one `group by` statement for every
// measure of every group, over exactly the rows the chain matched. The rules are `aggregate-by.ts`',
// the measures `pg-sql-measures.ts`' and the bucket `series`' own: this file only joins them.

import {
  type DbClient,
  identifier,
  join,
  raw,
  type SqlFragment,
  sql,
  withStatementAttribution,
} from '@ultimat3/db';
import {
  type AggregateByPlan,
  assertGroupCount,
  type GroupedReads,
  groupKeyValue,
  groupsFrom,
  planAggregateBy,
} from './aggregate-by';
import { MAX_GROUPS } from './count-by';
import type { EntityCore } from './entity';
import { decodeMeasures } from './pg-measures';
import { columnRef, conditions, type ReadShape } from './pg-sql';
import { bucketSql } from './pg-sql-aggregate';
import { measureOutputs } from './pg-sql-measures';
import { readPlan } from './plan';
import type { QueryPlan } from './tenancy';

/** Output names are positional and fixed, as a measure's are: no name of the caller's reaches SQL. */
const groupAlias = (index: number): string => `g${index}`;
const BUCKET_ALIAS = 'bucket_ms';

export const aggregateByStatement = <Row>(
  entity: EntityCore<Row>,
  plan: QueryPlan,
  shape: ReadShape,
  grouped: AggregateByPlan,
  limit: number,
): SqlFragment => {
  const { bucket } = grouped;
  const groups = [
    ...(bucket === null ? [] : [sql`${bucketSql(entity, bucket)} as ${identifier(BUCKET_ALIAS)}`]),
    ...grouped.keys.map(
      ({ path }, index) => sql`${columnRef(entity, path)} as ${identifier(groupAlias(index))}`,
    ),
  ];
  // A row with no instant is in no bucket, as `series` says it.
  const timed = bucket === null ? sql`` : sql` and ${columnRef(entity, bucket.on)} is not null`;
  // By position: the bucket's expression holds bound parameters, and `$1` and `$4` are two
  // expressions to Postgres even when they hold one value.
  return sql`select ${join([...groups, ...measureOutputs(entity, grouped.measures)])} from ${identifier(
    entity.$table,
  )} where ${conditions(entity, plan, shape)}${timed} group by ${raw(
    groups.map((_, index) => index + 1).join(', '),
  )} limit ${limit}`;
};

export const postgresAggregateBy = <Row>(
  entity: EntityCore<Row>,
  client: () => DbClient,
): GroupedReads => ({
  async aggregateBy(spec, args = {}) {
    const op = 'aggregateBy';
    const grouped = planAggregateBy(entity, spec);
    const plan = readPlan(entity, args, op);
    const shape = { includeDeleted: args.includeDeleted === true };
    // One group past the bound, as `countBy` reads one: its presence is the refusal.
    const rows = await withStatementAttribution(entity.$name, op, () =>
      client().query<Readonly<Record<string, unknown>>>(
        aggregateByStatement(entity, plan, shape, grouped, MAX_GROUPS + 1),
      ),
    );
    assertGroupCount(entity, grouped, rows.length);
    return groupsFrom(
      entity,
      grouped,
      rows.map((row) => ({
        values: grouped.keys.map((key, index) => groupKeyValue(key, row[groupAlias(index)])),
        bucket: grouped.bucket === null ? null : new Date(Number(row[BUCKET_ALIAS])),
        measures: decodeMeasures(entity, grouped.measures, row),
      })),
    );
  },
});
