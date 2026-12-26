// Single responsibility: the writes of a seed's `upsert` whose natural key holds a NULL, and the lock
// all seeds share. A unique index is `NULLS DISTINCT`, so `on conflict` never matches such a row: the
// one a seed has read is written by its primary key, and the first is inserted under that lock,
// since no index settles which of two runs does.

import { currentTx, driverError, SQLSTATE } from '@ultimat3/db';
import { upsertPlan } from './bulk-write';
import { columnFor } from './column';
import type { EntityCore } from './entity';
import { EntityError } from './errors';
import { isSqlNull } from './json-null';
import { seedLock } from './lock-key';
import { memoryJournal, memoryRoot } from './memory-journal';
import type { Repo, RepoOptions, Tx } from './repo';
import type { Predicate } from './tenancy';
import { touch } from './touch';
import type { RowPatch } from './types';

/** Whether the natural key holds a SQL NULL, so that no `on conflict` can match it. */
export const holdsNullKey = <Row>(
  entity: EntityCore<Row>,
  row: Row,
  by: readonly (keyof Row & string)[],
): boolean =>
  by.some((property) => isSqlNull(columnFor(entity.$columns, property)?.$meta, row[property]));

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

/** The transaction a write made now would join, on either driver, and the root it is a part of. */
const openScope = (): { readonly scope: object; readonly root: unknown } | undefined => {
  const open = currentTx();
  if (open !== undefined) return { scope: open, root: open.id.split('/')[0] };
  const memory = memoryJournal();
  return memory === undefined ? undefined : { scope: memory, root: memoryRoot(memory) };
};

/** What a write in its turn runs in: its options, and the isolation the driver that locked said. */
export interface SeedTurn {
  readonly undo: RepoOptions;
  readonly isolation: string | undefined;
}

/**
 * The writes of one seed run, one after the other and under the ONE lock the seeds share
 * (`seedLock`): lock, read, write. In an open transaction every write is, whatever it writes, and
 * the lock is held to that transaction's end. Taken only by the write that needs it, it closed a
 * circle: one seed held it and waited for a row another had written, and that one waited for the
 * lock (`40P01`). With none open a write commits alone and holds nothing another seed could wait for,
 * so only one that `needsLock` takes it, in a transaction of its own (`lockKey`): the first row of a
 * key with a NULL, which no index settles. A driver without locks writes as it is, in turn.
 *
 * Not one lock per row or table: thousands would fill the server's lock table, and two seeds that
 * take theirs in another order would wait for each other. The turns are a transaction's, since one
 * that waits for the lock may wait for the end of another this same run has open.
 *
 * A transaction that wrote before it seeds can still meet another crosswise. The lock is one Postgres
 * looks for circles in, so one of the two is ended with the retryable deadlock and nothing is there
 * twice (`seed.live.test.ts`): seed first, then write.
 */
export const seedTurns = () => {
  const held = new WeakMap<object, SeedTurn>();
  const last = new Map<unknown, Promise<unknown>>();

  /** `undefined` where the open transaction is not this driver's, so nothing is held to its end. */
  const hold = async <Row>(
    repo: Repo<Row>,
    scope: object,
    undo: RepoOptions,
  ): Promise<SeedTurn | undefined> => {
    const known = held.get(scope);
    if (known !== undefined || repo.holdKey === undefined) return known;
    let isolation: string | undefined;
    const told = (level: string): void => {
      isolation = level;
    };
    try {
      await repo.holdKey('seed', seedLock(told));
    } catch (error) {
      if (error instanceof EntityError && error.code === 'X_LOCK_HOLD_OUTSIDE_TX') return undefined;
      throw error;
    }
    const turn = { undo, isolation };
    held.set(scope, turn);
    return turn;
  };

  return {
    /** Whether a read made now is under the lock already. */
    isHeld: (): boolean => {
      const open = openScope();
      return open !== undefined && held.has(open.scope);
    },

    write: <Row, R>(
      repo: Repo<Row>,
      undo: RepoOptions,
      needsLock: boolean,
      work: (turn: SeedTurn) => Promise<R>,
    ): Promise<R> => {
      const open = openScope();
      const free: SeedTurn = { undo, isolation: undefined };
      if (open === undefined && !needsLock) return work(free);
      const { lockKey } = repo;
      const locked = async (): Promise<R> => {
        const turn = open === undefined ? undefined : await hold(repo, open.scope, undo);
        if (turn !== undefined || !needsLock || lockKey === undefined) return work(turn ?? free);
        let isolation: string | undefined;
        const told = (level: string): void => {
          isolation = level;
        };
        const alone = (tx: Tx) => work({ undo: { ...undo, tx }, isolation });
        return (await lockKey.call(repo, 'seed', alone, { ...undo, ...seedLock(told) })) as R;
      };
      const turn = (last.get(open?.root) ?? Promise.resolve()).then(locked, locked);
      last.set(open?.root, turn);
      return turn;
    },
  };
};

/**
 * Refuses the first row of a key with a NULL where the transaction reads one snapshot: a row another
 * seed committed since is not in it, lock or no lock, and no index would refuse the second. Whether
 * this one waited says nothing, as the other may have committed before the lock was asked for.
 */
export const assertSeesCommitted = (table: string, { isolation }: SeedTurn): void => {
  if (isolation !== 'repeatable read' && isolation !== 'serializable') return;
  throw new EntityError({
    code: 'X_INVARIANT_VIOLATED',
    cause: `${table} seed upsert: its key holds a NULL and no row has it, as far as a ${isolation} transaction sees; one another seed has committed since is not in its snapshot, and no unique index refuses a second`,
    fix: "withTransaction(() => seed.run({ driver }), { isolation: 'read committed' })   // each read then sees what is committed",
  });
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
  // Its own value: a `json()` part would need the literal one, and no page reads a table keyed by it.
  const address = pick(stored, entity.$primaryKey);
  const patch = pick(touch(entity, row), set);
  return (await repo.updateWhere(address, patch, { ...undo, where })) > 0;
};
