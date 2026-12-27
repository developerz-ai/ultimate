// Single responsibility: `entity({ partitionBy })` as migration SQL — the parent's `partition by
// range` clause, the function that maintains its partitions (`partition-function.ts`) with the list
// of tables it may touch, and the calls. The migration creating the table and the maintenance job
// call the same function, so both name and bound a partition identically.

import { renderFixShellArg } from '@ultimat3/core';
import type { EntityDescriptionLike, PartitionDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { findTable, type SchemaDescription } from './introspect';
import {
  EARLIER_PARTITION_FUNCTION,
  PARTITION_FUNCTION,
  PARTITION_HERE_SQL,
  PARTITION_SIGNATURE,
  type PartitionRegistration,
  partitionSetupSql,
} from './partition-function';
import { sameSetup } from './partition-written';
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
 * Answers one row, `{ result: { created, expired, dropped } }`. `null` on a plain table. It names this
 * release's function: until `x db gen "partitions"` and `x db migrate` have run after an upgrade,
 * `maintainPartitions` alone works, which finds the earlier one.
 */
export function partitionMaintenance(
  entity: EntityDescriptionLike,
  instant: Date,
  options: PartitionMaintenanceOptions = {},
): SqlFragment | null {
  const { partition } = entity;
  return partition === undefined
    ? null
    : maintenanceBy(PARTITION_FUNCTION, entity, partition, instant, options);
}

/**
 * The same call to `fn`: an app that has not migrated since the upgrade has the earlier one alone. The
 * first of those took no `since`, so a call that has none leaves it out there.
 */
export function maintenanceBy(
  fn: string,
  entity: EntityDescriptionLike,
  partition: PartitionDescriptionLike,
  instant: Date,
  options: PartitionMaintenanceOptions,
): SqlFragment {
  const from = options.from === undefined ? null : options.from.toISOString();
  const keep =
    partition.retain === undefined || from !== null ? null : Math.trunc(partition.retain.afterMs);
  const since =
    fn === EARLIER_PARTITION_FUNCTION && from === null ? raw('') : sql`, ${from}::timestamptz`;
  return sql`select ${raw(identifier(fn).text)}(${entity.table}, ${partitionKind(entity, partition)}, ${partition.interval}, ${Math.trunc(partition.ahead)}::integer, ${keep}::bigint, ${instant.toISOString()}::timestamptz${since}) as result`;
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

const DROP_EARLIER = `drop function if exists ${identifier(EARLIER_PARTITION_FUNCTION).text}(text, text, text, integer, bigint, timestamptz`;
/** For whoever reads the migration: nothing drops that function for them. It had six arguments first. */
const EARLIER_KEPT = `-- the function of an earlier release stays, since pods of that release call it. Once the last one is gone: ${DROP_EARLIER}); ${DROP_EARLIER}, timestamptz);`;

/**
 * A NEW partitioned table gets the function and its first partitions; an existing one that newly
 * declares `partitionBy` gets them too — if the hand-edit recipe already partitioned it, that is
 * adoption, and if it is a plain table the function refuses it at migrate time with
 * `X_MIGRATION_PARTITION_CHANGE`. A table the snapshot records partitioned and the entity no
 * longer declares is refused here: no statement turns it back.
 *
 * The function is written again whenever the migrations hold another text than today's, or none: a release
 * that changed it, a partitioned entity added or dropped, a changed `ahead` or `retain`. `down`
 * puts the earlier text back, so rolled-back code does not run under a shorter retention, or drops the
 * function where no migration before this one wrote any. One of a release up to 33.3 has another name
 * and is left alone, by `up` and by `down` (`EARLIER_PARTITION_FUNCTION`).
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
  if (
    written === undefined &&
    entities.some(({ table }) => findTable(current, table)?.partitioned)
  ) {
    plan.up.push(EARLIER_KEPT);
  }
  if ((written ?? []).length > 0) plan.up.push(PARTITION_HERE_SQL);
  plan.up.push(...setup, ...calls);
  // `down` is reversed whole, so the earlier text goes in last statement first. In place: who may
  // execute it stays as this one's lockdown left it.
  if (written === undefined || written.length === 0) {
    plan.down.push(`drop function if exists ${PARTITION_SIGNATURE};`);
  } else if (outdated) plan.down.push(...written.toReversed());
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
