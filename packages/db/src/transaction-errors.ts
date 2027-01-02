// Single responsibility: the two refusals a transaction's END can raise — the server rolled it back
// while the body carried on, and the answer to COMMIT never arrived. Split from `errors.ts` at the
// file-size rule; both are thrown by `transaction.ts`, the first by the two statement funnels too.

import { renderThrowable } from '@ultimat3/core';
import { DbError } from './errors';
import { sqlState } from './sqlstate';

const ABORTED_FIX =
  'await withTransaction(() => fallible()).catch(fallback)   # a nested scope is a SAVEPOINT, so ' +
  'only it rolls back — or rethrow the statement error instead of catching it';
const OUTLIVED_FIX =
  'await withTransaction(fn)   # in the body that opens it: un-awaited, it outlived the scope its ' +
  'savepoint was in, and could no longer be rolled back alone';

/**
 * Postgres aborts the WHOLE transaction on any statement error and answers the `COMMIT` that
 * follows with the tag `ROLLBACK` and no error, so a body that caught the failure and returned was
 * reported committed with nothing stored. `first` is the statement the body threw away — rendered
 * into the cause, deliberately NOT chained as `sourceError`: `sqlState()` unwraps that chain, and a
 * caller asking "was this a unique violation" would be answered yes by an error that means the
 * whole unit of work is gone.
 *
 * A `'scope'` that failed is one whose savepoint had gone with the scope around it.
 */
export const transactionAborted = (
  first?: unknown,
  failed: 'statement' | 'scope' = 'statement',
): DbError => {
  const state = sqlState(first);
  const meta = state === undefined ? {} : { meta: { sqlState: state } };
  if (failed === 'scope') {
    return new DbError({
      code: 'X_DB_TRANSACTION_ABORTED',
      cause: `a nested scope failed after the one around it had ended, so no savepoint was left to undo its rows alone, and the scope they had become part of was rolled back: ${renderThrowable(first)}`,
      fix: OUTLIVED_FIX,
      ...meta,
    });
  }
  return new DbError({
    code: 'X_DB_TRANSACTION_ABORTED',
    cause:
      first === undefined
        ? 'COMMIT was answered with ROLLBACK: a statement failed earlier in this transaction, its error was caught, and the server had already rolled the whole unit of work back'
        : `a statement failed inside the transaction and the error was caught rather than rethrown, so the server rolled the whole unit of work back: ${renderThrowable(first)}`,
    fix: ABORTED_FIX,
    ...meta,
  });
};

/**
 * A nested scope gave up waiting for the sibling holding the turn. Names both: the scope that
 * waited is identified by its parent (it never opened, so it has no savepoint of its own), and the
 * holder by the savepoint it is inside. Terminal: the usual cause is a body awaiting a sibling
 * queued behind it, and the same call made again waits for the same cycle.
 */
export const siblingScopeTimeout = (
  parent: string,
  holder: string | undefined,
  waitedMs: number,
): DbError =>
  new DbError({
    code: 'X_DB_SIBLING_SCOPE_TIMEOUT',
    cause: `a nested scope under ${parent} waited ${waitedMs}ms for its sibling ${holder ?? 'scope'} to finish and never got a turn — sibling scopes run one after the other, so a body that awaits a sibling started after it waits for itself`,
    fix: 'await withTransaction(first); await withTransaction(second)   # one after the other, never a nested body awaiting a sibling — or raise the wait: withTransaction(fn, { siblingWaitMs: 120000 })',
    meta: { parent, waitedMs, ...(holder === undefined ? {} : { holder }) },
  });

/**
 * A statement on a handle whose scope is over: an un-awaited promise or the loser of a `Promise.all`
 * outlived `withTransaction`. It used to fall through the pin's `held` fence to the pool and
 * autocommit, a row for a unit of work that had rolled back. Terminal: the same call sent again
 * reaches the same dead handle.
 */
export const txClosed = (id: string, outcome: string): DbError =>
  new DbError({
    code: 'X_DB_TRANSACTION_CLOSED',
    cause: `a statement was sent on transaction ${id} after its scope ended (${outcome}): an un-awaited promise, or the loser of a Promise.all, outlived withTransaction, and it was never part of that unit of work`,
    fix: 'await outsideTransaction(fn)   # for work that must outlive the scope; anything else: await it inside withTransaction(fn)',
    meta: { tx: id, outcome },
  });

/**
 * `COMMIT` was sent and rejected with no SQLSTATE — the socket went before the answer did. The
 * transaction is durable or it is not, and nothing on this side can say which, so neither list
 * runs: an `onRollback` undo would revert state the database may have kept, and an `onCommit`
 * effect would announce rows it may not have.
 */
export const commitUnknown = (sourceError: unknown): DbError =>
  new DbError({
    code: 'X_DB_COMMIT_UNKNOWN',
    cause: `the connection failed while COMMIT was in flight, so the transaction is either durable or rolled back and this process cannot tell which; neither onCommit effects nor onRollback undos ran. Only the data can say which — a row the transaction wrote is present if it committed and absent if it did not: ${renderThrowable(sourceError)}`,
    // A session, never a `-c "<placeholder>"`: which row proves it is the caller's knowledge, and
    // a placeholder inside a command is a command that does not run.
    fix: 'psql "$DATABASE_URL"   # a session on that database: select a row the transaction wrote, and re-run the unit of work only when it is absent',
    sourceError,
  });

/**
 * A nested scope for another tenant, each side by its kind: an id in a cause would reach logs and a
 * monitor. `sayTenantChange` logs it, and says from when on it is thrown. Terminal: the same call
 * finds the same transaction open around it.
 */
export const tenantChanged = (outer: string, inner: string): DbError =>
  new DbError({
    code: 'X_DB_TENANT_CHANGED',
    cause: `a transaction for ${inner} was opened inside one opened for ${outer}. Postgres is told whose rows it may touch once, at the outermost BEGIN, so with row security on it always judges by the outer one in here, be it the narrower or the wider: inside one tenant's, an insert for another is refused and a read or an update does not find its rows; inside every tenant's, a read or an update finds the rows of them all. 34.0.0 refuses it, with and without row security`,
    fix: "await withTransaction(audit); await withTransaction(tenantWork)   # one after the other, each opened under its own actor: a tenant's transaction is the outermost one",
  });
