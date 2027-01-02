// Single responsibility: the transaction a repository write opens for itself, because several statements
// have to be one, or because the app judges what was stored and a refusal has to take it back. It is a
// part of the scope the write was called in, never a unit of work of its own: where that scope has rolled
// back it is refused, as one statement on that scope's handle is.

import { ambientScopeGuard, type DbClient, type DbTx, withTransaction } from '@ultimat3/db';

/**
 * `work` in one transaction: a SAVEPOINT inside an open one. `pinned` is where it opens when the
 * repository has a client of its own; the caller resolves the connection first, so that a repository
 * pinned to another client than the open transaction's is refused before anything opens.
 */
export const writeTransaction = <T>(
  pinned: DbClient | undefined,
  work: (tx: DbTx) => Promise<T>,
): Promise<T> => {
  const refuseEnded = ambientScopeGuard();
  return withTransaction(
    async (tx) => {
      refuseEnded();
      return work(tx);
    },
    pinned === undefined ? {} : { client: pinned },
  );
};
