// Single responsibility: a memory transaction after one of its statements failed. Postgres aborts
// the whole scope: every later statement is refused (`25P02`) and the commit is a rollback, whoever
// caught the error. This driver carried on, so "insert, on duplicate update" in one transaction was
// green in memory and lost everything live. Strict it answers as Postgres does, else it says so once.

import { driverError, sqlState, transactionAborted } from '@ultimat3/db';
import { isMemoryTxCutOff, memoryJournal, openMemoryTx } from './memory-journal';
import { isStrictParity, noteDivergence } from './memory-parity';
import type { Tx } from './repo';

/** `in_failed_sql_transaction`. */
const IN_FAILED_TRANSACTION = '25P02';

/** The first failure of each scope still running after it. A scope is a transaction or savepoint. */
const failures = new WeakMap<Tx, unknown>();
/** What failed in a scope once its own savepoint was gone. */
const spoiled = new WeakMap<Tx, unknown>();

const SAVEPOINT_FIX =
  'await driver.transactor().run(() => repo.insert(row)).catch(fallback)   # a nested run is a SAVEPOINT, so only it rolls back — or rethrow the error';

const noteCarriedOn = (entity: string, subject: string, what: string): void =>
  noteDivergence({
    code: 'X_DB_TRANSACTION_ABORTED',
    entity,
    subject,
    cause: `${what} after a statement of the same transaction had failed and its error was caught, and the memory driver kept every row: Postgres refuses it with 25P02 and rolls the whole transaction back`,
    fix: SAVEPOINT_FIX,
  });

/**
 * One repository call as the statement it stands for: refused in a scope that has already failed,
 * and marking its scope when the driver refuses it with a SQLSTATE. A refusal the app side makes
 * (an invariant, a missing row) sends no statement on Postgres either, so it aborts nothing.
 */
export const asStatement =
  <A extends readonly unknown[], R>(
    entity: string,
    op: string,
    call: (...args: A) => Promise<R>,
  ): ((...args: A) => Promise<R>) =>
  async (...args) => {
    const scope = memoryJournal();
    if (scope === undefined) return call(...args);
    if (failures.has(scope)) {
      if (isStrictParity()) {
        throw driverError(`${op} ${entity}`, {
          code: IN_FAILED_TRANSACTION,
          message:
            'current transaction is aborted, commands ignored until end of transaction block',
        });
      }
      noteCarriedOn(entity, `after-failure:${op}`, `${entity}.${op}() ran`);
    }
    try {
      return await call(...args);
    } catch (error) {
      if (sqlState(error) !== undefined && !failures.has(scope)) failures.set(scope, error);
      throw error;
    }
  };

/**
 * The end of a scope whose body returned: a failure it swallowed is what COMMIT answers with
 * ROLLBACK, never a success. Thrown inside the scope, so its rows are undone.
 */
export const settleScope = (scope: Tx): void => {
  if (!failures.has(scope)) return;
  if (isStrictParity()) throw transactionAborted(failures.get(scope));
  noteCarriedOn('transaction', 'commit', 'a transaction committed');
};

/**
 * `failed` is undone alone. Where a scope around it was released first, Postgres has no savepoint left
 * for that, and the one its rows are in by now may not commit: `@ultimat3/db`'s `ScopeEnd.spoiled`.
 */
export const spoilAround = (failed: Tx, error: unknown): void => {
  const around = openMemoryTx(failed);
  if (around !== failed && !isMemoryTxCutOff(failed) && !spoiled.has(around)) {
    spoiled.set(around, error);
  }
};

/** `settleScope` of a transaction or a nested one, which a savepoint inside it may have spoiled. */
export const settleTransaction = (scope: Tx): void => {
  settleScope(scope);
  if (!spoiled.has(scope)) return;
  if (isStrictParity()) throw transactionAborted(spoiled.get(scope), 'scope');
  noteDivergence({
    code: 'X_DB_TRANSACTION_ABORTED',
    entity: 'transaction',
    subject: 'outlived-savepoint',
    cause:
      'a transaction committed after a nested one that had outlived the scope around it failed, and the memory driver undid the rows of that one alone: Postgres has no savepoint left for them and refuses the commit',
    fix: 'await driver.transactor().run(work)   # in the body that opens it, so that it ends before the scope around it',
  });
};

/**
 * `work` as a savepoint of `outer` that shares its journal — a lock's callback. What failed inside
 * it is undone with it, so `outer` is as sound after as it was before; what it swallowed is its own
 * release refused.
 */
export const asSavepoint = async <R>(
  outer: Tx | undefined,
  work: () => Promise<R> | R,
): Promise<R> => {
  if (outer === undefined || failures.has(outer)) return work();
  try {
    const result = await work();
    settleScope(outer);
    return result;
  } finally {
    failures.delete(outer);
  }
};
