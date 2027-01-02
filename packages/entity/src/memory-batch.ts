// Single responsibility: the memory driver's one-statement promise for a batch judged as it lands.
// Postgres refuses a statement as one; rows the memory driver can only judge one at a time are
// undone here when a later one is refused, and are the surrounding `tx`'s to undo when none is.

import { spoilAround } from './memory-abort';
import {
  endMemoryTx,
  enrolMemoryTx,
  memoryJournal,
  memoryOutcomeOf,
  noteMemoryUndo,
  refuseIfMemoryTxClosed,
  takeMemoryUndos,
} from './memory-journal';
import type { Tx } from './repo';

/**
 * `work` under a scope collecting its undos: run on a throw or a rejection, the transaction's when it
 * succeeds. An effect with nowhere to wait runs at once, what `Tx.onCommit` promises a bare `Tx`.
 * Async work settles the scope when it settles; a lock's savepoint is this scope too.
 */
export const undoingBatch = <T>(given: Tx | undefined, work: (scope: Tx) => T): T => {
  // No `tx` named: the ambient rollback scope, when one is open, is the surrounding transaction.
  const tx = given ?? memoryJournal();
  // Before a row moves, as `@ultimat3/db` refuses before a statement is sent.
  refuseIfMemoryTxClosed(tx);
  const scope: Tx = {
    id: tx?.id ?? 'batch',
    onRollback: (undo) => noteMemoryUndo(scope, undo),
    onCommit: (effect) => (tx?.onCommit === undefined ? effect() : tx.onCommit(effect)),
  };
  // Inside the transaction's own journal, so its rollback finds these rows while `work` still runs.
  enrolMemoryTx(scope, tx);
  const isJoined = tx !== undefined && memoryOutcomeOf(tx) !== undefined;
  const undo = (error: unknown): void => {
    spoilAround(scope, error);
    if (isJoined) endMemoryTx(scope, 'rolled-back');
    for (const each of takeMemoryUndos(scope).toReversed()) each();
  };
  const settle = (): void => {
    // The scope outlived its transaction, as a RELEASE sent after COMMIT or ROLLBACK is refused.
    // Its rows went where that one's did: kept by a commit, undone already by a rollback.
    refuseIfMemoryTxClosed(scope);
    if (isJoined) endMemoryTx(scope, 'released');
    // A hand-written `tx` has no journal to have joined: it is handed each of them.
    else for (const each of takeMemoryUndos(scope)) tx?.onRollback(each);
  };
  try {
    const result = work(scope);
    if (result instanceof Promise) {
      return result.then(
        (value) => {
          settle();
          return value;
        },
        (error: unknown) => {
          undo(error);
          throw error;
        },
      ) as T;
    }
    settle();
    return result;
  } catch (error) {
    undo(error);
    throw error;
  }
};
