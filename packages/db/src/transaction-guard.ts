// Single responsibility: whether a transaction's scope may go on. What it is told by: how it and the
// ones around it ended, the statement that aborted it, the ambient store. What it says: the refusals a
// statement, a nested scope or a COMMIT meets before anything is sent. Never on `runOn`:
// `settleFailure` and a job step's fenced write send past the abort through that funnel on purpose.

import { abandonment, asyncContext } from '@ultimat3/core';
import { sqlState } from './sqlstate';
// Type-only: `transaction.ts` imports this module, and a runtime edge would close the cycle.
import type { TxState } from './transaction';
import { transactionAborted, txClosed } from './transaction-errors';

/**
 * How the ROOT transaction ended, shared by every nested scope. An effect registered by a straggler
 * — a promise chain `fn` forgot to await, still inside the store after the scope closed — runs at
 * once after a COMMIT and is dropped after a ROLLBACK, rather than waiting on a list nobody reads.
 */
export type TxOutcome = { value: 'open' | 'ending' | 'committed' | 'rolled-back' | 'unknown' };

/**
 * How one savepoint ended, linked to the one it was taken in. The server keeps them as a stack: the end
 * of a scope is the end of every savepoint inside it, running or not. The root's own stays `'open'`.
 */
export interface ScopeEnd {
  value: 'open' | 'released' | 'rolled-back';
  readonly around?: ScopeEnd | undefined;
  /**
   * What failed in this scope with its savepoint gone: the one around it was released first, so its
   * rows are this scope's and nothing undoes them alone. This scope may no longer commit.
   */
  spoiled?: { readonly by: unknown } | undefined;
}

/**
 * Over with its rows gone: it rolled back, or one around it did, whether it still ran by then or had been
 * released into it. What it wrote next would be half a unit of work, and its handle takes no more: a
 * statement is refused, an effect has no commit to wait for, an undo is due at once. What a task opens
 * from there is a unit of its own (`openScope`).
 */
export function isCutOff(end: ScopeEnd | undefined): boolean {
  for (let at = end; at !== undefined; at = at.around) {
    if (at.value === 'rolled-back') return true;
  }
  return false;
}

/**
 * The scope a nested one opened from `state` is a savepoint in. A task can outlive the savepoint it
 * began in, and a savepoint the one around it: what it opens then stands in the innermost scope with
 * nothing ended around it, commits with that one, takes its turn among ITS children, and leaves it its
 * effects. Under one that ended it had neither.
 */
export function openScope(state: TxState): TxState {
  let scope = state;
  for (let at = state; at.parent !== undefined; at = at.parent) {
    if (at.over.value !== 'open') scope = at.parent;
  }
  return scope;
}

/**
 * The first statement the server refused inside the transaction, kept until a `ROLLBACK TO
 * SAVEPOINT` undoes it. Postgres aborts the whole transaction on ANY statement error; every later
 * statement answers `25P02`, and `COMMIT` answers `ROLLBACK` with no error at all.
 */
export type TxAbort = { value: boolean; first: unknown };

/**
 * Only a failure that carries a SQLSTATE: that is the server refusing a statement it READ, which is
 * what aborts. A refusal raised before the send (a ragged array parameter) left the transaction
 * untouched, and a dead socket is reported by the COMMIT that follows it.
 */
function noteFailure(abort: TxAbort, error: unknown): void {
  if (abort.value || sqlState(error) === undefined) return;
  abort.value = true;
  abort.first = error;
}

/** One statement on the scope's connection, its refusal remembered before the caller can drop it. */
export async function watched<T>(abort: TxAbort, sent: Promise<T>): Promise<T> {
  try {
    return await sent;
  } catch (error) {
    noteFailure(abort, error);
    throw error;
  }
}

/** `completeTransaction()`'s mark on a root. */
export type TxMark = { readonly value: boolean };

// Core's one lazy seam, never a construction here: a module-scope `new` threw at EVALUATION in a
// browser bundle, where the bundler stubs `node:async_hooks` to `{}`, and took every importer of
// `@ultimat3/db` with it. `get()` still answers `undefined` outside a scope, so the server pays
// nothing for the deferral.
export const storage = asyncContext<TxState>('a database transaction');

/** A `DbTx` statement after its scope ended, committed and rolled back alike: one rule. */
export function refuseIfFinished(id: string, outcome: string): void {
  if (outcome !== 'open') throw txClosed(id, outcome);
}

/** The same rule for a savepoint that rolled back, or that one around it took along. */
export function refuseIfCutOff(id: string, over: ScopeEnd): void {
  if (isCutOff(over)) throw txClosed(id, 'rolled-back');
}

/** Refuses the end of a scope that cannot be kept whole, before its RELEASE or COMMIT is sent. */
export function refuseAborted(abort: TxAbort, over: ScopeEnd): void {
  if (abort.value) throw transactionAborted(abort.first);
  if (over.spoiled !== undefined) throw transactionAborted(over.spoiled.by, 'scope');
}

/** The mark of the root still OPEN on this async context; a finished one exempts nothing. */
function openRootMark(): TxMark | undefined {
  const state = storage.get();
  return state?.live.value === true ? state.completing : undefined;
}

/**
 * Throws the signal's own reason, the same object: no wrapper and no new code. A marked root is
 * owed its COMMIT, so it passes. `completing` is the scope's own for a `DbTx` statement; omitted, a
 * write with no handle (entity's `writing()`, the enqueue facade) answers to the ambient root.
 */
export function refuseAbandoned(completing: TxMark | undefined = openRootMark()): void {
  if (completing?.value === true) return;
  const reason = abandonment();
  if (reason !== undefined) throw reason;
}

/**
 * Whether the scope this was taken in may still write, asked each time it is called: what a statement on
 * its handle meets. For a write that opens a transaction of its own only to be whole, and so sends
 * nothing on that handle: one opened from an ended scope stands in the one around it (`openScope`), which
 * is right for a unit of work the caller opened and would keep half of one it did not. Taken before that
 * transaction and asked inside it, since the scope may end while it waits for a sibling's turn.
 */
export function ambientScopeGuard(): () => void {
  const state = storage.get();
  return () => {
    if (state === undefined) return;
    refuseIfFinished(state.tx.id, state.outcome.value);
    refuseIfCutOff(state.tx.id, state.over);
  };
}
