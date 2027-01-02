// Single responsibility: what one transaction scope runs once it has ended, `onCommit` and `onRollback`,
// and whose they are by then. A promise the body forgot to await still registers on its scope later on:
// a released savepoint's are its parent's, and one cut off (`isCutOff`) has no commit to follow. A scope
// such a promise OPENS is no scope of the ended one (`openScope`), so its effects run.

import { logger, renderThrowable } from '@ultimat3/core';
import { isCutOff, type ScopeEnd, storage, type TxOutcome } from './transaction-guard';

type Effect = () => void;

export interface ScopeEffects {
  onCommit(effect: Effect): void;
  onRollback(undo: Effect): void;
  /** RELEASE answered: not durable before the root's COMMIT, so both lists go to the parent. */
  released(): void;
  /** The root's COMMIT answered: runs what waited for it, in the order registered. */
  committed(): void;
  /** Runs the undos, last first. */
  rolledBack(): void;
}

/** Best-effort, all of them: the transaction ended as it did, and one that throws is a line. */
function run(after: 'commit' | 'rollback', effects: readonly Effect[]): void {
  for (const effect of effects) {
    try {
      effect();
    } catch (error) {
      logger.error('db.transaction.effect_failed', { after, error: renderThrowable(error) });
    }
  }
}

/** `outcome` is the root's, shared by every scope in it; `parent` and `over` are a savepoint's. */
export function scopeEffects(
  outcome: TxOutcome,
  parent?: ScopeEffects,
  over?: ScopeEnd,
): ScopeEffects {
  const commits: Effect[] = [];
  const undos: Effect[] = [];
  let ended: 'released' | 'rolled-back' | undefined;
  return {
    onCommit(effect) {
      if (isCutOff(over)) return;
      if (ended === 'released') return parent?.onCommit(effect);
      // Off the straggler's dead store: the effect is after the COMMIT, so `db()` in it is the pool.
      if (outcome.value === 'committed') storage.exit(() => run('commit', [effect]));
      // 'ending' too: an in-flight COMMIT runs this list once answered, a ROLLBACK never does.
      else if (outcome.value === 'open' || outcome.value === 'ending') commits.push(effect);
    },
    onRollback(undo) {
      // Whatever a straggler still writes on a released scope is the parent's, so its undo is as well.
      if (ended === 'released') parent?.onRollback(undo);
      // Its rows are gone, with its own rollback or one around it: due now, as an effect is once the
      // COMMIT has answered, and not when a body that still runs comes to its end.
      else if (ended === 'rolled-back' || isCutOff(over) || outcome.value === 'rolled-back') {
        run('rollback', [undo]);
      } else undos.push(undo);
    },
    released() {
      ended = 'released';
      for (const undo of undos) parent?.onRollback(undo);
      for (const effect of commits) parent?.onCommit(effect);
    },
    committed: () => run('commit', commits),
    rolledBack() {
      ended = 'rolled-back';
      run('rollback', undos.toReversed());
    },
  };
}
