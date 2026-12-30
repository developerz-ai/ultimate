// Single responsibility: what a transaction's caller waits for after the COMMIT. `onCommit` starts work
// and nobody awaits it, so whoever `withTransaction` answers may overtake it. This is the other kind: a
// read that has to be older than anything the caller does next.

import { logger, renderThrowable } from '@ultimat3/core';
import { storage } from './transaction-guard';

/** Never on the transaction's own connection: that is back in the pool, and this may be waiting for it. */
type Settle = () => Promise<unknown>;

export interface AnswerQueue {
  add(settle: Settle): void;
  /** Starts them all, in the order asked for, and resolves when each has ended. Never rejects. */
  drain(): Promise<void>;
}

/**
 * What was to run after the end of a transaction threw. A line and never a throw: the transaction ended
 * as it did, and its caller has to hear that and not this.
 */
export const effectFailed = (after: 'commit' | 'rollback', error: unknown): void =>
  logger.error('db.transaction.effect_failed', { after, error: renderThrowable(error) });

const ended = async (settle: Settle): Promise<void> => {
  try {
    await settle();
  } catch (error) {
    effectFailed('commit', error);
  }
};

export function createAnswerQueue(): AnswerQueue {
  let waiting: Settle[] | undefined = [];
  return {
    add(settle) {
      // Asked for once the caller is answered, by a promise the body forgot to await: it still runs.
      if (waiting === undefined) void ended(settle);
      else waiting.push(settle);
    },
    async drain() {
      const all = waiting ?? [];
      waiting = undefined;
      await Promise.all(all.map(ended));
    },
  };
}

/**
 * `settle` once the open transaction has committed, awaited before `withTransaction` answers: for a read
 * that must not see what its caller does next. As `onCommit`, never after a rollback, a savepoint's
 * included. It holds the caller up, so it brings its own bound. Nothing with no transaction open.
 */
export function beforeAnswer(settle: () => Promise<unknown>): void {
  const state = storage.get();
  state?.tx.onCommit(() => state.answers.add(settle));
}
