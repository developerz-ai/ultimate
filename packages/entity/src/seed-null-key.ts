// Single responsibility: seeds that run at once, and the key that holds a NULL. A unique index is
// `NULLS DISTINCT`, so `on conflict` never matches such a row: one a seed has read is written by its
// primary key, and the first is inserted under the lock all seeds share. A memory driver isolates
// nothing, so there whole runs take turns, dry ones included.

import { asyncContext, isUltimateError, logger, renderFixLiteral } from '@ultimat3/core';
import { currentTx, driverError, SQLSTATE } from '@ultimat3/db';
import { upsertPlan } from './bulk-write';
import { columnFor } from './column';
import type { Driver } from './database';
import type { EntityCore } from './entity';
import { EntityError } from './errors';
import { isSqlNull } from './json-null';
import { seedLock } from './lock-key';
import { lockHeldOutsideTx } from './lock-unsupported';
import { memoryJournal, memoryRoot } from './memory-journal';
import { type MemoryLocks, memoryLocks } from './memory-lock';
import type { Repo, RepoOptions, Transactor, Tx } from './repo';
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
 * Says, once a run, that two rows hold a key with a NULL: earlier runs left one more each time a value
 * changed, no index refuses them, and only the one with the lowest id is kept up to date. Both are
 * named, by their primary keys alone.
 */
export const sayTwoRows = <Row>(
  said: Set<string>,
  entity: EntityCore<Row>,
  [kept, other]: readonly [Row, Row],
): void => {
  const at = (row: Row, properties: readonly string[]) =>
    properties.map((property) => [property, (row as Record<string, unknown>)[property]] as const);
  const [keep, more] = [kept, other].map((row) =>
    at(row, entity.$primaryKey)
      .map(([, value]) => String(value))
      .join('/'),
  );
  if (said.has(`${entity.$name} ${more}`)) return;
  said.add(`${entity.$name} ${more}`);
  // A chain names its tenant.
  const { $tenantColumn: tenant } = entity;
  const address = at(other, [...new Set([...entity.$primaryKey, ...(tenant ? [tenant] : [])])])
    .map(([property, value]) => `${property}: ${renderFixLiteral(value, '<value>')}`)
    .join(', ');
  logger.warn('entity.seed.two_rows', {
    table: entity.$table,
    kept: keep,
    other: more,
    cause: `two rows of ${entity.$table} hold the key a seed upserts by, which has a NULL in it, so no unique index refuses the second: the seed keeps ${keep} up to date and not ${more}; 34.0.0 refuses such a seed`,
    fix: `db.${entity.$name}.where({ ${address} }).deleteAll()   // once what points at it points at ${keep}, and the one to keep is that one`,
  });
};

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

/** The root of a transaction, by the id each savepoint in it begins with. */
const rootOf = (open: Tx): string => open.id.split('/')[0] ?? open.id;

/** What a write in its turn runs in: its options, and the isolation the driver that locked said. */
export interface SeedTurn {
  readonly undo: RepoOptions;
  readonly isolation: string | undefined;
}

/** The turns the writes of a run take. */
export interface SeedTurns {
  /** Whether a read made now is in one, or under the lock, already. */
  isHeld(): boolean;
  write<Row, R>(
    repo: Repo<Row>,
    undo: RepoOptions,
    needsLock: boolean,
    work: (turn: SeedTurn) => Promise<R>,
  ): Promise<R>;
}

/**
 * The last write of each root transaction, whichever run asked for it: they share its session, so
 * the lock keeps none of them from another. Those of a run with none open stand under that run.
 */
const lastWrites = new Map<unknown, Promise<unknown>>();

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
 * that waits for the lock may wait for the end of another this same run has open. A memory driver has
 * no use for any of it: its runs take turns whole (`wholeSeed`).
 *
 * A transaction that wrote before it seeds can still meet another crosswise. The lock is one Postgres
 * looks for circles in, so one of the two is ended with the retryable deadlock and nothing is there
 * twice (`seed.live.test.ts`): seed first, then write.
 */
export const seedTurns = (): SeedTurns => {
  const held = new WeakMap<object, SeedTurn>();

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
    isHeld: () => {
      const open = currentTx();
      return open !== undefined && held.has(open);
    },

    write: <Row, R>(
      repo: Repo<Row>,
      undo: RepoOptions,
      needsLock: boolean,
      work: (turn: SeedTurn) => Promise<R>,
    ): Promise<R> => {
      const open = currentTx();
      const free: SeedTurn = { undo, isolation: undefined };
      if (open === undefined && !needsLock) return work(free);
      const { lockKey } = repo;
      const locked = async (): Promise<R> => {
        const turn = open === undefined ? undefined : await hold(repo, open, undo);
        if (turn !== undefined || !needsLock || lockKey === undefined) return work(turn ?? free);
        let isolation: string | undefined;
        const told = (level: string): void => {
          isolation = level;
        };
        const alone = (tx: Tx) => work({ undo: { ...undo, tx }, isolation });
        return (await lockKey.call(repo, 'seed', alone, { ...undo, ...seedLock(told) })) as R;
      };
      const queue = open === undefined ? held : rootOf(open);
      const turn = (lastWrites.get(queue) ?? Promise.resolve()).then(locked, locked);
      lastWrites.set(queue, turn);
      const leave = (): void => {
        if (lastWrites.get(queue) === turn) lastWrites.delete(queue);
      };
      void turn.then(leave, leave);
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

/** What is done one after the other: the runs on a driver, or the writes and the runs in one run. */
interface Line {
  /** The driver's, and what tells one driver from another. */
  readonly locks: MemoryLocks;
  readonly name: string;
  /** The transaction the line was opened in: it is over with the line, or after it. */
  readonly root: Tx | undefined;
  /** The run this one stands in, on whatever driver. */
  readonly outer: Line | undefined;
  isOpen: boolean;
}

const drivers = new WeakMap<Transactor, Line>();
const inside = asyncContext<Line>('the seed this code is a part of');
let runs = 0;

/**
 * A memory driver's transactor, by which its seeds find their line. Not the driver itself: one that
 * wraps it is another object, and hands on this very transactor (`Driver.transactor`).
 */
export const queueSeeds = (transactor: Transactor, waitMs?: number): Transactor => {
  const line = { name: 'seeds', root: undefined, outer: undefined, isOpen: true };
  drivers.set(transactor, { ...line, locks: memoryLocks(waitMs) });
  return transactor;
};

/** The line of a memory driver's runs; `undefined` for a driver that has isolation of its own. */
const lineOf = (driver: Driver): Line | undefined => {
  try {
    return drivers.get(driver.transactor());
  } catch (error) {
    // A store that declares no transactions: only a dry run needs one, and refuses there.
    if (isUltimateError(error) && error.code === 'X_DRIVER_UNSUPPORTED') return undefined;
    throw error;
  }
};

const isPartOf = (line: Line | undefined, whole: Line): boolean =>
  line !== undefined && (line === whole || isPartOf(line.outer, whole));

/** The first run around this code that is still open, `ofDriver` where that is asked for. */
const openAround = (ofDriver?: Line): Line | undefined => {
  let at = inside.get();
  while (at !== undefined && !(at.isOpen && (ofDriver ?? at).locks === at.locks)) at = at.outer;
  return at;
};

/**
 * Where work asked for here stands: in the innermost run on the driver, whose end nothing in it may
 * wait for. That is the run around this code, or `own`, whose context it was asked through, where
 * that one is further in, or where this code is in none.
 */
const lineHere = (driver: Line, own: Line | undefined): Line => {
  const around = openAround(driver);
  if (own?.isOpen === true && (around === undefined || isPartOf(own, around))) return own;
  return around ?? driver;
};

/**
 * `work` once all that was asked for before it in the line is done. In a transaction that was open
 * before, the place is held to that one's end, since a rollback takes back what the work wrote; what
 * else the transaction does there stands in a line of its own.
 */
const inTurn = async <R>(
  driver: Line,
  own: Line | undefined,
  work: () => Promise<R>,
): Promise<R> => {
  const line = lineHere(driver, own);
  const { locks, name } = line;
  const tx = memoryJournal();
  if (tx !== undefined && memoryRoot(tx) !== line.root) {
    await locks.hold([name], tx, () => lockHeldOutsideTx(name, 'holdKey'));
    return locks.turn(`${name} ${memoryRoot(tx).id}`, undefined, work, true);
  }
  // A run inside another driver's could close a circle, so its wait is bounded. Any other waits for
  // as long as a seed takes.
  return locks.turn(name, undefined, work, line !== driver || openAround() === undefined);
};

/** A whole run, from before a dry one's transaction to after its rollback. */
export const wholeSeed = <R>(driver: Driver, run: () => Promise<R>): Promise<R> => {
  const line = lineOf(driver);
  return line === undefined ? run() : inTurn(line, undefined, run);
};

/**
 * The body of a run, given the turns its writes take in it, or `undefined` where the driver's own
 * lock decides them. The line is empty before the run is over: a write that stood beside one that
 * threw is still under way, and the next seed would read half of it.
 */
export const seedBody = async (
  driver: Driver,
  build: (turns: SeedTurns | undefined) => Promise<void>,
): Promise<void> => {
  const whole = lineOf(driver);
  if (whole === undefined) return build(undefined);
  const { locks } = whole;
  const tx = memoryJournal();
  runs += 1;
  const line: Line = {
    locks,
    name: `seed ${String(runs)}`,
    root: tx && memoryRoot(tx),
    outer: inside.get(),
    isOpen: true,
  };
  const turns: SeedTurns = {
    // Whatever a write reads is read in its turn.
    isHeld: () => true,
    write: (_repo, undo, _needsLock, work) =>
      inTurn(whole, line, () => work({ undo, isolation: undefined })),
  };
  try {
    await inside.run(line, () => build(turns));
  } finally {
    line.isOpen = false;
    await locks.turn(line.name, undefined, () => undefined, true);
  }
};
