// Single responsibility: `lock`, `lockKey`, `lockKeys`, `holdKey` and `holdKeys` on the typed handle. The
// refusal lives here because the repository contract lets a hand-written driver omit them, so only
// this layer can say so.

import { lockUnsupported } from './lock-unsupported';
import type { HoldOptions, Repo, RepoOptions, Tx } from './repo';
import type { IdOf } from './types';

export interface TableLocks<Row> {
  /**
   * `db.posts.lock(id, async (post, tx) => db.posts.update(id, next(post), { tx }))`: the row, locked
   * for `fn`, so a read-modify-write loses no update. `fn`'s answer is the answer; a throw rolls back.
   * Absent or another tenant's is `X_NOT_FOUND`. Nested in `withTransaction` the lock lasts to the
   * root COMMIT. No wait option: the bound is the role's `statement_timeout`, and a deadlock is
   * `X_DB_SERIALIZATION_FAILURE`.
   */
  lock<R>(
    id: IdOf<Row>,
    fn: (row: Row, tx: Tx) => Promise<R> | R,
    options?: RepoOptions,
  ): Promise<R>;
  /**
   * `fn` alone among callers of `key` in this table and this tenant, for work no one row names. Org
   * A's key never blocks org B. On a tenant-scoped entity with no actor it is `X_TENANCY_UNSCOPED`.
   */
  lockKey<R>(key: string, fn: (tx: Tx) => Promise<R> | R, options?: RepoOptions): Promise<R>;
  /**
   * `lockKey` over several keys, for work that spans them — a transfer between two accounts:
   * `db.accounts.lockKeys(['acct:' + from, 'acct:' + to], (tx) => …)`. Every key held for `fn`, in
   * ONE transaction, taken in sorted order so two callers naming them in any order never deadlock.
   * Same table, tenant and hashing as `lockKey`; an empty list and more than 64 keys are refused.
   */
  lockKeys<R>(
    keys: readonly string[],
    fn: (tx: Tx) => Promise<R> | R,
    options?: RepoOptions,
  ): Promise<R>;
  /**
   * `lockKey`'s lock (same table, tenant and hashing) taken in the transaction the caller already
   * holds, and held to its root's COMMIT or ROLLBACK: no callback, no savepoint, one statement.
   * A savepoint it was taken in that is released keeps it; one rolled back to releases it, as
   * Postgres does for every lock taken after that savepoint.
   *
   * One way for each case: inside `withTransaction`, where the caller owns the rollback and a throw
   * undoes the whole unit, `holdKey`. A callback whose writes must roll back on their own when its
   * throw is caught and the outer transaction commits anyway, `lockKey` — that savepoint is what
   * it costs. Outside a transaction it is `X_LOCK_HOLD_OUTSIDE_TX`: an autocommit lock would be
   * released at once.
   *
   * ```ts
   * await withTransaction(async () => {
   *   await db.members.holdKey('owners');   // select pg_advisory_xact_lock(…)
   *   await db.members.update(id, { role });
   * });                                     // BEGIN, lock, update, COMMIT
   * ```
   *
   * `{ shared: true }`: any number of transactions hold the key at once, and one that wants it
   * alone (`holdKey`, `lockKey`) waits until they have all ended. For the many that rely on what a
   * key guards, while the one that changes it takes it alone. A shared hold that comes after a
   * waiting exclusive one waits behind it, unless its transaction has the key already: that one never
   * waits for the line. Take the key alone from the start where the same
   * transaction will change what it read: two that hold it shared and both ask for it alone wait for
   * each other, which Postgres ends with `X_DB_SERIALIZATION_FAILURE` for one of them.
   */
  holdKey(key: string, options?: HoldOptions): Promise<void>;
  /**
   * `holdKey` over several keys, taken in `lockKeys`' sorted order in one statement, so two
   * transactions whose only overlapping keys are these never deadlock, in whatever order they name
   * them. `{ shared: true }` holds every one of them shared. Keys already held from earlier calls in the same transaction are outside that order: two
   * transactions holding `a` and `b` apiece still wait on each other. An empty list and more than
   * 64 keys are refused.
   */
  holdKeys(keys: readonly string[], options?: HoldOptions): Promise<void>;
}

/** Called as methods and refused in an `async` body, so a class-shaped driver keeps its `this`. */
export const tableLocks = <Row>(
  entity: { readonly $name: string },
  repo: Repo<Row>,
): TableLocks<Row> => ({
  lock: async (id, fn, options) => {
    if (repo.lock === undefined) throw lockUnsupported(entity.$name, 'lock');
    return repo.lock(id, fn, options);
  },
  lockKey: async (key, fn, options) => {
    if (repo.lockKey === undefined) throw lockUnsupported(entity.$name, 'lockKey');
    return repo.lockKey(key, fn, options);
  },
  lockKeys: async (keys, fn, options) => {
    if (repo.lockKeys === undefined) throw lockUnsupported(entity.$name, 'lockKeys');
    return repo.lockKeys(keys, fn, options);
  },
  holdKey: async (key, options) => {
    if (repo.holdKey === undefined) throw lockUnsupported(entity.$name, 'holdKey');
    return repo.holdKey(key, options);
  },
  holdKeys: async (keys, options) => {
    if (repo.holdKeys === undefined) throw lockUnsupported(entity.$name, 'holdKeys');
    return repo.holdKeys(keys, options);
  },
});
