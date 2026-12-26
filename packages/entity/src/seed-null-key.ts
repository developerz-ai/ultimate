// Single responsibility: the writes of a seed's `upsert` whose natural key holds a NULL. A unique
// index is `NULLS DISTINCT`, so `on conflict` never matches such a row and inserted one more copy on
// every changed replay; the row the seed has read is written by its primary key instead, and the
// first one is inserted under a lock, since no index settles which of two runs does.

import { driverError, SQLSTATE } from '@ultimat3/db';
import { upsertPlan } from './bulk-write';
import type { EntityCore } from './entity';
import { isNullish } from './is-null';
import type { Repo, RepoOptions, Tx } from './repo';
import { touch } from './touch';
import type { RowPatch } from './types';

/** Whether the natural key holds a NULL, so that no `on conflict` can match it. */
export const holdsNullKey = <Row>(row: Row, by: readonly (keyof Row & string)[]): boolean =>
  by.some((property) => isNullish(row[property]));

/**
 * How often a seed reads the key again after its row went. Each time is another writer's progress;
 * the bound only stops a row whose own key never matches it.
 */
export const MAX_KEY_READS = 16;

/** The lost race, as Postgres says it under serializable isolation: retryable, coded alike. */
export const keyNeverHeld = (table: string): Error =>
  driverError(`seed upsert ${table}`, {
    code: SQLSTATE.serializationFailure,
    message: `the row this seed read by its key was gone before each of ${MAX_KEY_READS} writes — nothing was written; run the seed again`,
  });

/**
 * `work`, alone among the runs that insert the first row of such a key: it reads the key again, and
 * finds what the run before it committed. One lock for the table and not one per key: a seed of
 * thousands of rows, in one transaction, would fill the server's lock table, and two that hold theirs
 * in another order would deadlock. The tenant is the one the read of the key names. A driver without
 * locks answers `undefined`, and the caller writes as it is.
 *
 * Made once for each run, whose own rows take turns here: a seed that upserts them all at once would
 * have each wait for the lock on a connection, or in a savepoint, and those waits have a deadline.
 */
export const nullKeyTurns = () => {
  let last: Promise<unknown> = Promise.resolve();
  return <Row, R>(
    entity: EntityCore<Row>,
    repo: Repo<Row>,
    where: Readonly<Record<string, unknown>>,
    undo: RepoOptions,
    work: (tx: Tx) => Promise<R>,
  ): Promise<R> | undefined => {
    const { lockKey } = repo;
    if (lockKey === undefined) return undefined;
    const tenant = entity.$tenantColumn === null ? undefined : where[entity.$tenantColumn];
    const options = typeof tenant === 'string' ? { ...undo, orgId: tenant } : undo;
    const locked = (): Promise<R> =>
      lockKey.call(repo, 'seed:null-key', work, options) as Promise<R>;
    const turn = last.then(locked, locked);
    last = turn;
    return turn;
  };
};

export interface NullKeyWrite<Row> {
  /** The row the key read. Its primary key is the address of the write. */
  readonly stored: Row;
  /** What the seed asks for, already parsed. */
  readonly row: Row;
  /** The columns of the natural key. */
  readonly by: readonly (keyof Row & string)[];
  readonly overwrites: readonly (keyof Row & string)[];
  readonly undo: RepoOptions;
}

const pick = <Row>(row: Row, properties: readonly string[]): RowPatch<Row> =>
  Object.fromEntries(
    properties.map((property) => [property, (row as Readonly<Record<string, unknown>>)[property]]),
  ) as RowPatch<Row>;

/**
 * Whether it wrote the row. `false` when the row went, or took another key, between the read and
 * this write: the natural key is part of the address, or a plan just moved to another region would
 * get this one's price. The caller reads the key again. What a collision may overwrite is
 * `upsertPlan`'s answer, its refusals included, so a NULL in the key changes the address of the
 * write and nothing else.
 */
export const updateByNullKey = async <Row>(
  entity: EntityCore<Row>,
  repo: Repo<Row>,
  { stored, row, by, overwrites, undo }: NullKeyWrite<Row>,
): Promise<boolean> => {
  const { set } = upsertPlan(entity, [row], by, 'update', overwrites);
  const address = { ...pick(row, by), ...pick(stored, entity.$primaryKey) };
  return (await repo.updateWhere(address, pick(touch(entity, row), set), undo)) > 0;
};
