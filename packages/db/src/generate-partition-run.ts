// Single responsibility: one partitioned table's maintenance, run: create ahead under a bounded
// `lock_timeout` (`55P03` is `X_DB_LOCK_TIMEOUT`, which the job retries), then retire what expired.
// The table's owner never blocks the parent: mark, `detach … concurrently`, outside any transaction,
// drop. A serving role that owns nothing asks the function, one partition and one short lock each.

import { finiteCount } from '@ultimat3/core';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { type PartitionMaintenanceOptions, partitionMaintenance } from './generate-partition';
import { RETIRING_COMMENT } from './partition-function';
import { identifier, literal, raw, type SqlFragment } from './sql';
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

type Expired = { readonly name: string; readonly state: 'attached' | 'pending' | 'detached' };
const RETIREMENT_STATES: readonly string[] = ['attached', 'pending', 'detached'];

const names = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : [];

const expiredOf = (value: unknown): readonly Expired[] =>
  (Array.isArray(value) ? value : []).flatMap((each: unknown): Expired[] => {
    if (typeof each !== 'object' || each === null) return [];
    const { name, state: stage } = each as Record<string, unknown>;
    return typeof name === 'string' &&
      typeof stage === 'string' &&
      RETIREMENT_STATES.includes(stage)
      ? [{ name, state: stage as Expired['state'] }]
      : [];
  });

/** One transaction whose every lock wait is bounded: a blocked DDL fails fast, the table keeps serving. */
const bounded = <T>(client: DbClient, ms: number, work: (tx: DbTx) => Promise<T>): Promise<T> =>
  withTransaction(
    async (tx) => {
      await tx.execute(raw(`set local lock_timeout = ${ms}`));
      return work(tx);
    },
    { client },
  );

interface Answer {
  readonly created: readonly string[];
  readonly expired: readonly Expired[];
  /** What the function retired itself. Never more than one, and none for the table's owner. */
  readonly dropped: readonly string[];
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
  };
}

/** The owner's way: the parent keeps serving, because `concurrently` never locks it exclusively. */
async function retire(
  client: DbClient,
  ms: number,
  table: string,
  { name, state }: Expired,
): Promise<void> {
  const parent = identifier(table).text;
  const child = identifier(name).text;
  if (state === 'attached') {
    await bounded(client, ms, (tx) =>
      tx.execute(raw(`comment on table ${child} is ${literal(RETIRING_COMMENT).text}`)),
    );
    await client.execute(raw(`alter table ${parent} detach partition ${child} concurrently`));
  } else if (state === 'pending') {
    await client.execute(raw(`alter table ${parent} detach partition ${child} finalize`));
  }
  await bounded(client, ms, (tx) => tx.execute(raw(`drop table if exists ${child}`)));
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
  const create = partitionMaintenance(
    { ...entity, partition: { ...partition, retain: undefined } },
    instant,
    options,
  );
  const judge = partitionMaintenance(entity, instant, options);
  if (create === null || judge === null) return { created: [], dropped: [] };
  const ms = finiteCount(
    'maintainPartitions',
    'lockTimeoutMs',
    options.lockTimeoutMs ?? PARTITION_LOCK_TIMEOUT_MS,
    1,
  );
  try {
    const { created } = await ask(client, ms, create);
    const dropped: string[] = [];
    if (partition.retain === undefined || options.from !== undefined) return { created, dropped };
    let answer = await ask(client, ms, judge);
    // The function retires one per call and stops answering any: every turn is a partition fewer.
    while (answer.dropped.length > 0) {
      dropped.push(...answer.dropped);
      answer = await ask(client, ms, judge);
    }
    for (const expired of answer.expired) {
      await retire(client, ms, entity.table, expired);
      dropped.push(expired.name);
    }
    return { created, dropped };
  } catch (error) {
    // Loaded by the run that was refused, never by every role's boot (`serve-graph.test.ts`).
    const { partitionRoleRefused } = await import('./partition-refused');
    throw await partitionRoleRefused(client, entity, error, options.from);
  }
}
