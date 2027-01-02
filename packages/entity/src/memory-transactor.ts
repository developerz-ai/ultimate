// Single responsibility: the in-memory `Transactor`. Undo closures a driver registered run on a
// throw, commit effects after the ROOT succeeded, and a write that outlives the scope is refused as
// `@ultimat3/db` refuses a statement on a finished transaction. Beside `memory-repo.ts` rather than
// in it, because the lock needs a transaction and the repository needs the lock.

import { settleTransaction, spoilAround } from './memory-abort';
import {
  endMemoryTx,
  enrolMemoryTx,
  inMemoryJournal,
  isMemoryTxCutOff,
  memoryJournal,
  memoryOutcomeOf,
  noteMemoryUndo,
  openMemoryTx,
  outsideMemoryJournal,
  refuseIfMemoryRootClosed,
  refuseIfMemoryTxClosed,
  takeMemoryUndos,
} from './memory-journal';
import type { Transactor, Tx } from './repo';

let txCounter = 0;

/** Best-effort and off the journal, as `@ultimat3/db` runs them: the work is already durable. */
const runEffects = (effects: readonly (() => void)[]): void =>
  outsideMemoryJournal(() => {
    for (const effect of effects) {
      try {
        effect();
      } catch {
        // an effect is a report about a durable write; it may not fail the write
      }
    }
  });

/**
 * In-memory transactor: undo closures registered by drivers run on failure. Ambient, as
 * `withTransaction` is: a write inside `work` that names no `tx` joins this one. Nested, a commit is
 * a savepoint's release — its undos and its effects move to the enclosing transaction, so an effect
 * runs only once the root commits and never after the root rolls back.
 *
 * Ended, the scope still rides every promise `work` forgot to await. A write there is refused
 * (`X_DB_TRANSACTION_CLOSED`) once the root has ended, or this one or one around it has rolled back; on
 * a nested one that committed it is the enclosing transaction's, as a statement on a released
 * savepoint's handle is in Postgres, and so is a transaction opened from there. A nested one still
 * running when the root ends goes where the root goes, whatever it does next: a COMMIT keeps its rows and
 * runs its effects. One still running when a scope around it rolled back is refused at its end as well.
 * An effect registered after the root ended runs at once after a COMMIT and never after a ROLLBACK.
 */
export const memoryTransactor = (): Transactor => ({
  async run(work) {
    const ambient = memoryJournal();
    refuseIfMemoryRootClosed(ambient);
    const outer = ambient && openMemoryTx(ambient);
    const commits: (() => void)[] = [];
    let ended: 'released' | 'rolled-back' | undefined;
    txCounter += 1;
    const tx: Tx = {
      id: `tx-${txCounter}`,
      onRollback: (undo) => noteMemoryUndo(tx, undo),
      onCommit: (effect) => {
        const root = memoryOutcomeOf(tx);
        // The root's commit, to come or past, is no commit of a savepoint rolled back in it.
        if (root === 'rolled-back' || ended === 'rolled-back') return;
        if (root === 'committed' && outer === undefined) runEffects([effect]);
        else if (root === 'open' && ended === undefined) commits.push(effect);
        else outer?.onCommit?.(effect);
      },
    };
    enrolMemoryTx(tx, outer);
    const release = (): void => {
      ended = 'released';
      endMemoryTx(tx, 'released');
      if (outer === undefined) runEffects(commits);
      else for (const effect of commits) outer.onCommit?.(effect);
    };
    try {
      const result = await inMemoryJournal(tx, () => work(tx));
      refuseIfMemoryTxClosed(tx);
      settleTransaction(tx);
      release();
      return result;
    } catch (error) {
      // Undone with the scope around it, its effects included.
      if (isMemoryTxCutOff(tx)) {
        ended = 'rolled-back';
        throw error;
      }
      // The root's COMMIT kept every row this savepoint had: nothing is left to undo.
      if (memoryOutcomeOf(tx) === 'committed') {
        release();
        throw error;
      }
      spoilAround(tx, error);
      ended = 'rolled-back';
      endMemoryTx(tx, 'rolled-back');
      for (const undo of takeMemoryUndos(tx).toReversed()) undo();
      throw error;
    }
  },
});
