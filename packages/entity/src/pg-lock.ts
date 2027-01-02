// Single responsibility: the five locks on Postgres. `lock`, `lockKey` and `lockKeys` run in the
// driver's transactor (nested in `withTransaction`, a savepoint; the lock lives to the root COMMIT);
// `holdKey` and `holdKeys` send the lock alone into the caller's open transaction.
//
// No wait option: the bound is the role's `statement_timeout`, and a deadlock the server breaks is
// `X_DB_SERIALIZATION_FAILURE` through the funnel like any other statement.

import {
  currentTx,
  type DbClient,
  join,
  type SqlFragment,
  sql,
  withStatementAttribution,
} from '@ultimat3/db';
import type { EntityCore } from './entity';
import { notFound } from './errors';
import { lockKeyInput, lockKeysInput, seedLockTold } from './lock-key';
import { lockHeldOutsideTx } from './lock-unsupported';
import { decodeRow, type PhysicalRow } from './pg-row';
import { selectStatement } from './pg-sql';
import { postgresTransactor } from './pg-transactor';
import { idPlan } from './plan';
import type { HoldOptions, Repo } from './repo';

/** The read path's own statement, so tenant and soft delete are its own, `for update` after it. */
const lockedRow = <Row>(entity: EntityCore<Row>, plan: ReturnType<typeof idPlan>): SqlFragment =>
  sql`${selectStatement(entity, plan, { includeDeleted: false }, 1)} for update`;

/** Scoped to the transaction: COMMIT and ROLLBACK release it, and a dropped connection does too. */
const advisoryLock = (input: string, isShared = false): SqlFragment =>
  isShared
    ? sql`select pg_advisory_xact_lock_shared(hashtextextended(${input}::text, 0))`
    : sql`select pg_advisory_xact_lock(hashtextextended(${input}::text, 0))`;

/**
 * One key's lock. The seeds' says the isolation of its transaction in the same round trip: only the
 * driver whose transaction it is can (`seedLock`).
 */
const takeKey = async (
  client: DbClient,
  input: string,
  told: ReturnType<typeof seedLockTold>,
  isShared = false,
): Promise<void> => {
  if (told === undefined) {
    await client.query(advisoryLock(input, isShared));
    return;
  }
  const [row] = await client.query<{ readonly isolation: string }>(
    sql`select current_setting('transaction_isolation') as isolation, pg_advisory_xact_lock(hashtextextended(${input}::text, 0))`,
  );
  if (row !== undefined) told(row.isolation);
};

/**
 * Every input, one round trip, in the order given: a `values` list is scanned in list order and the
 * aggregate consumes its rows in that order, so the locks are taken in `lockKeysInput`'s sorted
 * order — the one global order that keeps two overlapping `lockKeys` calls from deadlocking.
 */
const advisoryLocks = (inputs: readonly string[], isShared = false): SqlFragment => {
  const keys = join(inputs.map((input) => sql`(${input}::text)`));
  return isShared
    ? sql`select count(pg_advisory_xact_lock_shared(hashtextextended(k, 0))) from (values ${keys}) as held(k)`
    : sql`select count(pg_advisory_xact_lock(hashtextextended(k, 0))) from (values ${keys}) as held(k)`;
};

/**
 * One lock statement into the open transaction, which `client()` resolves (and refuses a pinned
 * repository's foreign one). Built first, so a blank key or an unscoped tenant is refused as a
 * `lockKey` is; then the transaction, since autocommit would release the lock as it is taken.
 */
const held = async (
  entityName: string,
  op: 'holdKey' | 'holdKeys',
  options: HoldOptions | undefined,
  take: () => Promise<unknown>,
): Promise<void> => {
  if (currentTx() === undefined) throw lockHeldOutsideTx(entityName, op, options);
  await withStatementAttribution(entityName, op, take);
};

export const postgresLocks = <Row>(
  entity: EntityCore<Row>,
  pinned: DbClient | undefined,
  client: () => DbClient,
): Required<Pick<Repo<Row>, 'lock' | 'lockKey' | 'lockKeys' | 'holdKey' | 'holdKeys'>> => ({
  async lock(id, fn, options) {
    const plan = idPlan(entity, id, options, 'lock');
    return postgresTransactor(pinned === undefined ? {} : { client: pinned }).run(async (tx) => {
      const found = await withStatementAttribution(entity.$name, 'lock', () =>
        client().query<PhysicalRow>(lockedRow(entity, plan)),
      );
      const [row] = found;
      if (row === undefined) throw notFound(entity.$name, id);
      return fn(decodeRow(entity, row), tx);
    });
  },

  async lockKey(key, fn, options) {
    const input = lockKeyInput(entity, key, options);
    return postgresTransactor(pinned === undefined ? {} : { client: pinned }).run(async (tx) => {
      await withStatementAttribution(entity.$name, 'lockKey', () =>
        takeKey(client(), input, seedLockTold(options)),
      );
      return fn(tx);
    });
  },

  async lockKeys(keys, fn, options) {
    const inputs = lockKeysInput(entity, keys, options);
    return postgresTransactor(pinned === undefined ? {} : { client: pinned }).run(async (tx) => {
      await withStatementAttribution(entity.$name, 'lockKeys', () =>
        client().query(advisoryLocks(inputs)),
      );
      return fn(tx);
    });
  },

  holdKey: async (key, options) => {
    const input = lockKeyInput(entity, key, options);
    return held(entity.$name, 'holdKey', options, () =>
      takeKey(client(), input, seedLockTold(options), options?.shared),
    );
  },

  holdKeys: async (keys, options) => {
    const locks = advisoryLocks(lockKeysInput(entity, keys, options), options?.shared);
    return held(entity.$name, 'holdKeys', options, () => client().query(locks));
  },
});
