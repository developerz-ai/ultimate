// Single responsibility: the writes of a seed's `upsert` whose natural key holds a NULL, and the lock
// all seeds share. A unique index is `NULLS DISTINCT`, so `on conflict` never matches such a row: the
// one a seed has read is written by its primary key, and the first is inserted under that lock,
// since no index settles which of two runs does.

import { currentTx, driverError, SQLSTATE } from '@ultimat3/db';
import { upsertPlan } from './bulk-write';
import { kindOf } from './cursor';
import type { EntityCore } from './entity';
import { isNullish } from './is-null';
import { literalJson } from './json-operand';
import { SEED_LOCK } from './lock-key';
import type { Repo, RepoOptions, Tx } from './repo';
import type { Predicate } from './tenancy';
import { touch } from './touch';
import type { RowPatch } from './types';

/** One part of a row's own key, as the predicate that finds the row again compares it. */
export const keyOperand = <Row>(entity: EntityCore<Row>, property: string, part: unknown) =>
  kindOf(entity, property) === 'jsonb' && !isNullish(part) ? literalJson(part) : part;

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
 * finds what the run before it committed. One lock for them all (`SEED_LOCK`) and not one per row
 * or table: a seed holds it to its commit, thousands would fill the server's lock table, and two seeds
 * that take theirs in another order would deadlock. The memory driver's is a table's, in one process.
 * A driver without locks answers `undefined`, and the caller writes as it is.
 *
 * Made once for each run, whose own rows take turns here: a seed that upserts them all at once would
 * have each wait for the lock on a connection, or in a savepoint, and those waits have a deadline.
 */
export const nullKeyTurns = () => {
  let last: Promise<unknown> = Promise.resolve();
  return <Row, R>(
    repo: Repo<Row>,
    undo: RepoOptions,
    work: (tx: Tx) => Promise<R>,
  ): Promise<R> | undefined => {
    const { lockKey } = repo;
    if (lockKey === undefined) return undefined;
    const options = { ...undo, ...SEED_LOCK };
    const locked = (): Promise<R> => lockKey.call(repo, 'seed', work, options) as Promise<R>;
    const turn = last.then(locked, locked);
    last = turn;
    return turn;
  };
};

/**
 * The seeds' lock, held by a seed in an open transaction from its FIRST write, whatever it writes, to
 * that transaction's end. Taken only by the write that needs it, it closed a circle: one seed held
 * it and waited for a row another had written, and that one waited for the lock (`40P01`). What a
 * seed will still write is not known at its first write, so every seed in a transaction takes it.
 *
 * Answers whether this call took it: it may have waited, and what the caller has read is then old.
 * With no transaction open each write commits alone, and holds nothing another seed could wait for.
 * Made once for each run; a savepoint is a transaction of its own here, since its rollback releases
 * the lock.
 */
export const seedLockHolder = () => {
  const held = new WeakMap<object, Promise<void>>();
  return async <Row>(repo: Repo<Row>): Promise<boolean> => {
    const open = currentTx();
    if (open === undefined || repo.holdKey === undefined) return false;
    const known = held.get(open);
    const taken = known ?? repo.holdKey('seed', SEED_LOCK);
    held.set(open, taken);
    await taken;
    return known === undefined;
  };
};

export interface NullKeyWrite<Row> {
  /** The row the key read. Its primary key is the address of the write. */
  readonly stored: Row;
  /** What the seed asks for, already parsed. */
  readonly row: Row;
  /** The columns of the natural key, and the predicates that read it. */
  readonly by: readonly (keyof Row & string)[];
  readonly where: readonly Predicate[];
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
 * get this one's price. It is asked as the read asked it, since a sealed part is found by its lookup
 * and by no equality filter. The caller reads the key again. What a collision may overwrite is
 * `upsertPlan`'s answer, its refusals included, so a NULL in the key changes the address of the
 * write and nothing else.
 */
export const updateByNullKey = async <Row>(
  entity: EntityCore<Row>,
  repo: Repo<Row>,
  { stored, row, by, where, overwrites, undo }: NullKeyWrite<Row>,
): Promise<boolean> => {
  const { set } = upsertPlan(entity, [row], by, 'update', overwrites);
  const address = pick(stored, entity.$primaryKey);
  const patch = pick(touch(entity, row), set);
  return (await repo.updateWhere(address, patch, { ...undo, where })) > 0;
};
