// Single responsibility: one partitioned table's maintenance, run: create ahead under a bounded
// `lock_timeout` (`55P03` is `X_DB_LOCK_TIMEOUT`, which the job retries), then retire what expired.
// The table's owner never blocks the parent: mark, `detach … concurrently`, outside any transaction,
// drop. A serving role that owns nothing asks the function, one partition and one short lock each.

import { finiteCount } from '@ultimat3/core';
import type { DbClient } from './client';
import type { EntityDescriptionLike, PartitionDescriptionLike } from './entity-shape';
import { maintenanceBy, type PartitionMaintenanceOptions } from './generate-partition';
import { setLocal } from './local-settings';
import {
  EARLIER_PARTITION_FUNCTION,
  markedFor,
  PARTITION_FUNCTION,
  PARTITION_SIGNATURE,
  RANGE_END,
  retiringComment,
} from './partition-function';
import {
  partitionRoleRefused,
  partitionSwapped,
  partitionsLeftOpen,
  partitionUsedAgain,
} from './partition-refused';
import { identifier, literal, raw, type SqlFragment, sql } from './sql';
import { SQLSTATE, sqlState } from './sqlstate';
import { withTransaction } from './transaction';
import type { DbTx } from './transaction-options';

/** How long one maintenance statement waits for a lock on the parent before giving up. */
export const PARTITION_LOCK_TIMEOUT_MS = 5000;

export interface PartitionRunOptions extends PartitionMaintenanceOptions {
  readonly lockTimeoutMs?: number | undefined;
}

export interface PartitionRun {
  readonly created: readonly string[];
  readonly dropped: readonly string[];
}

interface Expired {
  readonly name: string;
  /** The function's own, and so its table's. An earlier release's says none, and the path decides. */
  readonly schema: string | undefined;
  readonly state: 'attached' | 'pending' | 'detached';
}
const RETIREMENT_STATES: readonly string[] = ['attached', 'pending', 'detached'];

const names = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : [];

const expiredOf = (value: unknown): readonly Expired[] =>
  (Array.isArray(value) ? value : []).flatMap((each: unknown): Expired[] => {
    if (typeof each !== 'object' || each === null) return [];
    const { name, schema, state: stage } = each as Record<string, unknown>;
    return typeof name === 'string' &&
      typeof stage === 'string' &&
      RETIREMENT_STATES.includes(stage)
      ? [
          {
            name,
            schema: typeof schema === 'string' ? schema : undefined,
            state: stage as Expired['state'],
          },
        ]
      : [];
  });

/**
 * One transaction whose every lock wait is bounded: a blocked DDL fails fast, the table keeps serving.
 * What is read after a wait is what is there then, whatever level the database defaults to.
 */
const bounded = <T>(client: DbClient, ms: number, work: (tx: DbTx) => Promise<T>): Promise<T> =>
  withTransaction(
    async (tx) => {
      await tx.execute(raw(`set local lock_timeout = ${ms}`));
      return work(tx);
    },
    { client, isolation: 'read committed' },
  );

interface Answer {
  readonly created: readonly string[];
  readonly expired: readonly Expired[];
  /** What the function retired itself. Never more than one, and none for the table's owner. */
  readonly dropped: readonly string[];
  /** The partitions it may not close, as it told them. An older release's function says nothing. */
  readonly open: unknown;
}

/** One call of the function, in a transaction of its own. */
async function ask(client: DbClient, ms: number, statement: SqlFragment): Promise<Answer> {
  const [row] = await bounded(client, ms, (tx) => tx.query<{ result: unknown }>(statement));
  const result =
    typeof row?.result === 'object' && row.result !== null
      ? (row.result as Record<string, unknown>)
      : {};
  return {
    created: names(result['created']),
    expired: expiredOf(result['expired']),
    dropped: names(result['dropped']),
    open: result['open'],
  };
}

/** What a retirement is judged by: the table, and the instant and the span that say what expired. */
interface Retention {
  /** As SQL spells it, with its schema, and so is each partition below. */
  readonly parent: string;
  /** What it is partitioned by. */
  readonly column: string;
  readonly instant: Date;
  readonly keepMs: number;
}

/**
 * The end of the range of `child`, now that this transaction holds a lock on it, if that
 * has expired: of a partition of the table, or of one that was marked and stands alone. Never by the
 * name, which another table may have taken since: so an older release's function, which goes by the
 * name, is answered here too. With the oid of the table, which the mark is to hold, and which the
 * mark of a detached one has to name: the table's own name may be another one's by now too.
 */
async function expiredEnd(
  tx: DbTx,
  by: Retention,
  child: string,
  detached: boolean,
): Promise<{ readonly until: string; readonly parent: string } | null> {
  await setLocal(tx, { datestyle: 'ISO, YMD', timezone: 'UTC' });
  return tx.one<{ readonly until: string; readonly parent: string }>(sql`
    select (${raw(RANGE_END)})::text as until, to_regclass(${by.parent})::oid::text as parent from pg_class c
    left join pg_inherits h on h.inhrelid = c.oid and h.inhparent = to_regclass(${by.parent})
    where c.oid = to_regclass(${child})
    and case when ${detached} then not c.relispartition and ${raw(markedFor(`to_regclass(${literal(by.parent).text})`))}
      else h.inhrelid is not null end
    and ${raw(RANGE_END)} <= ${by.instant.toISOString()}::timestamptz at time zone 'UTC'
      - make_interval(secs => ${by.keepMs}::double precision / 1000)`);
}

/**
 * Does the detached `child` hold a row from `end` on? The mark says what its range was, and between the
 * two somebody may have hung it in over another. With `constraint_exclusion` the CHECK a concurrent
 * detach leaves answers, and no row is read. Row security must not hide one, nor refuse an owner
 * without BYPASSRLS: the FORCE goes first, and comes back with the transaction if the table is kept.
 */
async function holdsPast(tx: DbTx, by: Retention, child: string, end: string): Promise<boolean> {
  await setLocal(tx, { constraint_exclusion: 'on', row_security: 'off' });
  await tx.execute(raw(`alter table ${child} no force row level security`));
  const row = await tx.one<{ readonly past: boolean }>(
    raw(
      `select exists (select from ${child} where ${identifier(by.column).text} >= ${literal(end).text}) as past`,
    ),
  );
  return row?.past !== false;
}

/**
 * The owner's way: the parent keeps serving, because `concurrently` never locks it exclusively. Each
 * step names a table, and between two of them the name can become another one's: so the mark goes on
 * a partition that has expired, with the end of its range, and the drop takes what carries one that
 * has, and holds nothing past it. `false`: nothing was dropped.
 */
async function retire(
  client: DbClient,
  ms: number,
  by: Retention,
  child: string,
  state: Expired['state'],
): Promise<boolean> {
  const gone = async (tx: DbTx): Promise<boolean> =>
    (await tx.one<{ readonly gone: boolean }>(sql`select to_regclass(${child}) is null as gone`))
      ?.gone === true;
  if (state !== 'detached') {
    const marked = await bounded(client, ms, async (tx) => {
      if (await gone(tx)) return false;
      await tx.execute(raw(`lock table only ${child} in share update exclusive mode`));
      const end = await expiredEnd(tx, by, child, false);
      if (end === null) return false;
      const mark = literal(retiringComment(end.until, end.parent)).text;
      await tx.execute(raw(`comment on table ${child} is ${mark}`));
      return true;
    });
    if (!marked) return false;
    // `pending`: a detach that was interrupted. Finished, never started again.
    const how = state === 'pending' ? 'finalize' : 'concurrently';
    await client.execute(raw(`alter table ${by.parent} detach partition ${child} ${how}`));
  }
  return bounded(client, ms, async (tx) => {
    if (await gone(tx)) return false;
    await tx.execute(raw(`lock table only ${child} in access exclusive mode`));
    const end = await expiredEnd(tx, by, child, true);
    // No transaction can hold the name between the mark and a concurrent detach: so what this run
    // detached is looked at here, and one that is not the marked one is said.
    if (end === null && state !== 'detached') throw partitionSwapped(by.parent, child);
    if (end === null) return false;
    if (await holdsPast(tx, by, child, end.until)) {
      throw partitionUsedAgain(by.parent, child, end.until);
    }
    await tx.execute(raw(`drop table ${child}`));
    return true;
  });
}

/** Asked where this release's function is missing, and there alone. */
async function hasEarlierAlone(client: DbClient, error: unknown): Promise<boolean> {
  if (sqlState(error) !== SQLSTATE.undefinedFunction) return false;
  const row = await client.one<{ readonly alone: boolean }>(sql`
    select to_regprocedure(${PARTITION_SIGNATURE}) is null
      and to_regproc(${identifier(EARLIER_PARTITION_FUNCTION).text}) is not null as alone`);
  return row?.alone === true;
}

/**
 * Creates what `partitionBy` (and `from`) need, then retires each expired partition, resuming a
 * run that died anywhere in between: a `pending` detach is finalized, a `detached` one is dropped.
 * Creation commits first: a partition nobody can lock today must not cost the next month's.
 * Never inside a caller's transaction — `detach … concurrently` refuses one (`25001`).
 */
export async function maintainPartitions(
  client: DbClient,
  entity: EntityDescriptionLike,
  instant: Date,
  options: PartitionRunOptions = {},
): Promise<PartitionRun> {
  const { partition } = entity;
  if (partition === undefined) return { created: [], dropped: [] };
  const create = { ...partition, retain: undefined };
  const ms = finiteCount(
    'maintainPartitions',
    'lockTimeoutMs',
    options.lockTimeoutMs ?? PARTITION_LOCK_TIMEOUT_MS,
    1,
  );
  try {
    const created: string[] = [];
    // Every call makes what is due by then: the period can turn between two of them. What one finds
    // open is for a person, and ends the run there: the partitions are made, and none is dropped.
    let fn = PARTITION_FUNCTION;
    const next = async (kept: PartitionDescriptionLike): Promise<Answer> => {
      const answer = await ask(client, ms, maintenanceBy(fn, entity, kept, instant, options));
      created.push(...answer.created);
      if (answer.open !== undefined) throw partitionsLeftOpen(entity.table, answer.open);
      return answer;
    };
    await next(create).catch(async (error: unknown) => {
      // Until `x db gen` and `x db migrate` have run after the upgrade there is the earlier one alone,
      // and a role that owns the table goes on with that.
      if (!(await hasEarlierAlone(client, error))) throw error;
      fn = EARLIER_PARTITION_FUNCTION;
      await next(create);
    });
    const dropped: string[] = [];
    if (partition.retain === undefined || options.from !== undefined) return { created, dropped };
    let answer = await next(partition);
    // The function retires one per call and stops answering any: every turn is a partition fewer.
    while (answer.dropped.length > 0) {
      dropped.push(...answer.dropped);
      answer = await next(partition);
    }
    const keepMs = Math.trunc(partition.retain.afterMs);
    for (const { name, schema, state } of answer.expired) {
      const spelled = (own: string): string =>
        [...(schema === undefined ? [] : [schema]), own]
          .map((each) => identifier(each).text)
          .join('.');
      const by = { parent: spelled(entity.table), column: partition.column, instant, keepMs };
      if (await retire(client, ms, by, spelled(name), state)) dropped.push(name);
    }
    return { created, dropped };
  } catch (error) {
    throw await partitionRoleRefused(client, entity, error, options.from);
  }
}
