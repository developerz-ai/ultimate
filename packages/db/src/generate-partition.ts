// Single responsibility: `entity({ partitionBy })` as migration SQL — the parent's `partition by
// range` clause, the function that maintains its partitions (`partition-function.ts`) with the list
// of tables it may touch, and the calls. The migration creating the table and the maintenance job
// call the same function, so both name and bound a partition identically.

import { renderFixShellArg } from '@ultimat3/core';
import type { EntityDescriptionLike, PartitionDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { findTable, type SchemaDescription } from './introspect';
import {
  PARTITION_FUNCTION,
  PARTITION_FUNCTION_RETIRED_SQL,
  PARTITION_SIGNATURE,
  type PartitionRegistration,
  partitionSetupSql,
} from './partition-function';
import { keepPartitionRightsSql, restorePartitionRightsSql } from './partition-rights';
import { sameArguments, sameSetup } from './partition-written';
import { identifier, literal, raw, type SqlFragment, sql } from './sql';

export { PARTITION_FUNCTION } from './partition-function';

/** The column kinds a range can be bounded by: `timestamp()` and `date()`. */
export const PARTITION_KINDS = ['timestamptz', 'date'] as const;

/** ` partition by range ("at")` — appended to the parent's `create table (…)`. */
export const partitionByClause = (partition: PartitionDescriptionLike): string =>
  ` partition by range (${identifier(partition.column).text})`;

/** The partition column's kind, read off the description's own column. */
export const partitionKind = (
  entity: EntityDescriptionLike,
  partition: PartitionDescriptionLike,
): string =>
  entity.columns.find((column) => column.column === partition.column)?.kind ?? 'timestamptz';

/**
 * The migration's call: partitions from the APPLY time onward, never a retention sweep — a
 * migration replayed a year later (a fresh clone, a test database) still has this month's. Every
 * argument is there, and typed, so that the call can only ever mean the function above it.
 */
export function partitionMigrationCall(entity: EntityDescriptionLike): string | null {
  const partition = entity.partition;
  if (partition === undefined) return null;
  const args = [
    literal(entity.table).text,
    literal(partitionKind(entity, partition)).text,
    literal(partition.interval).text,
    String(Math.trunc(partition.ahead)),
    'null::bigint, now(), null::timestamptz',
  ].join(', ');
  return `select ${identifier(PARTITION_FUNCTION).text}(${args});`;
}

/**
 * `from`: also create every partition back to this instant's — before a `backfill()` copies old rows.
 * For the table's owner only: the function refuses it to any other role.
 */
export interface PartitionMaintenanceOptions {
  readonly from?: Date | undefined;
}

/**
 * The maintenance statement: create ahead, and judge what `retain` expired. For the owner of the
 * table at `instant` — the framework clock's now, never the server's, so a test can move it — and it
 * gets the expired partitions' names. For any other role by the server's clock, and the function
 * retires the oldest one itself (`partition-function.ts`). `maintainPartitions` runs both halves.
 * With `from`, it also creates every partition back to `from`'s and sweeps NOTHING: a backfill's
 * preparation must not drop the partitions it just made for rows older than the window.
 * Answers one row, `{ result: { created, expired, dropped } }`. `null` on a plain table.
 */
export function partitionMaintenance(
  entity: EntityDescriptionLike,
  instant: Date,
  options: PartitionMaintenanceOptions = {},
): SqlFragment | null {
  const partition = entity.partition;
  if (partition === undefined) return null;
  const from = options.from === undefined ? null : options.from.toISOString();
  const keep =
    partition.retain === undefined || from !== null ? null : Math.trunc(partition.retain.afterMs);
  return sql`select ${raw(identifier(PARTITION_FUNCTION).text)}(${entity.table}, ${partitionKind(entity, partition)}, ${partition.interval}, ${Math.trunc(partition.ahead)}::integer, ${keep}::bigint, ${instant.toISOString()}::timestamptz, ${from}::timestamptz) as result`;
}

/** What the function may do, one entry per partitioned entity: its whole authority. */
const registrations = (
  entities: readonly EntityDescriptionLike[],
): readonly PartitionRegistration[] =>
  entities.flatMap((entity) => {
    const { partition } = entity;
    if (partition === undefined) return [];
    return [
      {
        table: entity.table,
        kind: partitionKind(entity, partition),
        unit: partition.interval,
        ahead: Math.trunc(partition.ahead),
        keepMs: partition.retain === undefined ? null : Math.trunc(partition.retain.afterMs),
      },
    ];
  });

/**
 * A NEW partitioned table gets the function and its first partitions; an existing one that newly
 * declares `partitionBy` gets them too — if the hand-edit recipe already partitioned it, that is
 * adoption, and if it is a plain table the function refuses it at migrate time with
 * `X_MIGRATION_PARTITION_CHANGE`. A table the snapshot records partitioned and the entity no
 * longer declares is refused here: no statement turns it back.
 *
 * The function is written again whenever the migrations hold another text than today's, or none: a release
 * that changed it, a partitioned entity added or dropped, a changed `ahead` or `retain`. `down`
 * puts the earlier one back with the rights it had (`partition-rights.ts`), so rolled-back code does
 * not run under a shorter retention, or drops the function where no migration before this one wrote any.
 *
 * `guarded` are the tables this migration gives their policy. One that has its partitions already
 * is called for as well: the function closes each to a statement that names it.
 */
export function partitionPlan(
  plan: { up: string[]; down: string[] },
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  guarded: ReadonlySet<string> = new Set(),
): void {
  const calls: string[] = [];
  for (const entity of entities) {
    const recorded = findTable(current, entity.table);
    const call = partitionMigrationCall(entity);
    if (call === null) {
      if (recorded?.partitioned === true) throw partitionDropped(entity.name, entity.table);
      continue;
    }
    const was = recorded?.partitionInterval;
    const now = entity.partition?.interval;
    if (was !== undefined && now !== undefined && was !== now) {
      throw partitionRewidened(entity.name, entity.table, was, now);
    }
    if (recorded?.partitioned !== true || guarded.has(entity.table)) calls.push(call);
    if (recorded?.partitioned === true && guarded.has(entity.table)) {
      // Which of them somebody had closed before is nowhere recorded, and closed is the safe guess:
      // a read through the table asks no partition's own rule.
      plan.down.push(
        `-- each partition of ${identifier(entity.table).text} stays closed to a statement that names it. To open one: alter table <partition> no force row level security, disable row level security`,
      );
    }
  }
  const registered = registrations(entities);
  const written = current.partitionSetup;
  // None, dropped by a migration or never written: with no table to maintain it stays so.
  const none = registered.length === 0 && (written ?? []).length === 0;
  const setup = none ? [] : partitionSetupSql(registered);
  const outdated = !sameSetup(written ?? [], setup);
  if (calls.length === 0 && !outdated) return;
  const replaced = outdated ? (written ?? []) : [];
  const [fn, ...lockdown] = setup;
  if (fn === undefined || replaced.length === 0) {
    plan.up.push(PARTITION_FUNCTION_RETIRED_SQL, ...setup, ...calls);
    if (written === undefined || outdated) {
      plan.down.push(`drop function if exists ${PARTITION_SIGNATURE};`);
    }
    return;
  }
  const keep = keepPartitionRightsSql();
  plan.up.push(fn, keep, PARTITION_FUNCTION_RETIRED_SQL, ...lockdown, ...calls);
  // `down` is reversed whole, so what is last to run goes in first. Of another argument list the
  // earlier one comes back beside this one, which goes once its rights are read: every call would be
  // ambiguous. Always `or replace`, whatever the migration that wrote it said.
  const inPlace = sameArguments(replaced);
  if (!inPlace) plan.down.push(`drop function if exists ${PARTITION_SIGNATURE};`);
  plan.down.push(
    restorePartitionRightsSql(inPlace),
    ...replaced
      .map((each) => each.replace(/^create\s+function/i, 'create or replace function'))
      .reverse(),
  );
}

/** An existing partitioned table losing `partitionBy`: no in-place statement does it. */
export const partitionDropped = (entity: string, table: string): DbError =>
  new DbError({
    code: 'X_MIGRATION_PARTITION_CHANGE',
    cause: `entity "${entity}" no longer declares partitionBy, and its table "${table}" was created partitioned: Postgres cannot turn it back into a plain table in place`,
    fix: `x db gen "unpartition"   # after putting partitionBy back on entity('${renderFixShellArg(entity, '<entity>')}'), or moving its rows to a new plain entity with backfill()`,
    meta: { entity, table },
  });

/** A partitioned table's interval changing: partitions of the new width would overlap the old. */
export const partitionRewidened = (
  entity: string,
  table: string,
  was: string,
  now: string,
): DbError =>
  new DbError({
    code: 'X_MIGRATION_PARTITION_CHANGE',
    cause: `entity "${entity}" changes its partition interval from ${was} to ${now}, and "${table}" already holds ${was} partitions: Postgres cannot repartition in place, and new ones would overlap`,
    fix: `x db gen "repartition"   # after putting interval: '${was}' back on entity('${renderFixShellArg(entity, '<entity>')}'), or declaring a new entity with interval: '${now}', running partitions() with { from: <oldest row's instant> }, then backfill() into it`,
    meta: { entity, table },
  });
