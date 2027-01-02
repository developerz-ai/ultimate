// The refusals the typed handle's locks answer with: a hand-written `Repo` without `lock`, `lockKey`,
// `lockKeys`, `holdKey` or `holdKeys` (optional on the contract so such a driver still compiles,
// which is exactly why the handle has to say so), and a `holdKey` with no transaction to hold to.

import { EntityError } from './entity-error';
import type { HoldOptions } from './repo';

export const lockUnsupported = (
  entityName: string,
  method: 'lock' | 'lockKey' | 'lockKeys' | 'holdKey' | 'holdKeys',
): EntityError =>
  new EntityError({
    code: 'X_LOCK_UNSUPPORTED',
    cause: `${entityName}.${method}() reached a repository that does not implement it: a hand-written driver, which the contract lets omit`,
    fix: `database(entities, { driver: postgresDriver() })   # the shipped driver has every lock; a hand-written Repo implements ${method}`,
  });

/**
 * `holdKey`/`holdKeys` outside a transaction: a transaction-scoped lock taken in autocommit is
 * released by the same statement's implicit COMMIT, so it would read as a lock and hold nothing.
 */
export const lockHeldOutsideTx = (
  entityName: string,
  method: 'holdKey' | 'holdKeys',
  options?: HoldOptions,
): EntityError => {
  const key = method === 'holdKey' ? "'k'" : "['k']";
  const isShared = options?.shared === true;
  const held = `withTransaction(async () => { await db.${entityName}.${method}(${key}${isShared ? ', { shared: true }' : ''}); /* the ${isShared ? 'work' : 'writes'} it guards */ })`;
  // No lock that runs a callback is shared, so a shared one has no second way.
  const own = `   # or db.${entityName}.${method === 'holdKey' ? 'lockKey' : 'lockKeys'}(${key}, fn), which opens its own`;
  return new EntityError({
    code: 'X_LOCK_HOLD_OUTSIDE_TX',
    cause: `${entityName}.${method}() was called with no open transaction, so its transaction-scoped lock would be released the moment it was taken`,
    fix: isShared ? held : `${held}${own}`,
  });
};
