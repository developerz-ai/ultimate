// Single responsibility: the memory transaction this async chain is inside, ambient as
// `@ultimat3/db`'s `withTransaction` is — a write that names no `tx` joins it, so a handler that
// passes none is still undone when the transaction rolls back — with what undoes its writes, and how
// each scope ENDED: the async chain outlives the scope, so the store's presence is not an open one.

import { asyncContext } from '@ultimat3/core';
import { DbError } from '@ultimat3/db';
import type { Tx } from './repo';

/** What undoes one write, and the scope that wrote it. */
interface Undo {
  readonly by: Tx;
  readonly run: () => void;
}

/** A transaction, shared by reference with every scope inside it. */
interface Root {
  readonly tx: Tx;
  outcome: 'open' | 'committed' | 'rolled-back';
  /** Of every scope, in the order written: what a rollback takes back is found by who wrote it. */
  undos: Undo[];
}

/** A memory `Tx` handed out, or a batch's or a lock's savepoint: a hand-written `Tx` has none. */
interface Scope {
  readonly root: Root;
  /** The one it is a savepoint in; absent on the root. */
  readonly around?: Tx | undefined;
  /** How the savepoint ended. The root's is `outcome`. */
  end: 'open' | 'released' | 'rolled-back';
}

const journal = asyncContext<Tx>('an open memory transaction');
const scopes = new WeakMap<Tx, Scope>();

/** The open memory transaction this async chain writes under, or `undefined` outside one. */
export const memoryJournal = (): Tx | undefined => journal.get();

/** `work` with `tx` as the ambient memory transaction. `memoryTransactor` is the one caller. */
export const inMemoryJournal = <T>(tx: Tx, work: () => T): T => journal.run(tx, work);

/** `work` under no memory transaction: an effect after COMMIT writes as its own unit of work. */
export const outsideMemoryJournal = <T>(work: () => T): T => journal.exit(work);

/** Files `tx` as a savepoint in `around`; with no memory transaction there, as one of its own. */
export const enrolMemoryTx = (tx: Tx, around: Tx | undefined): void => {
  const root = around === undefined ? undefined : scopes.get(around)?.root;
  scopes.set(
    tx,
    root === undefined
      ? { root: { tx, outcome: 'open', undos: [] }, end: 'open' }
      : { root, around, end: 'open' },
  );
};

/** The scopes around `tx`, the nearest first. */
function* scopesAround(tx: Tx): Generator<Scope> {
  let at = scopes.get(tx)?.around;
  while (at !== undefined) {
    const scope = scopes.get(at);
    if (scope === undefined) return;
    yield scope;
    at = scope.around;
  }
}

const isInside = (by: Tx, tx: Tx): boolean => {
  for (let at: Tx | undefined = by; at !== undefined; at = scopes.get(at)?.around) {
    if (at === tx) return true;
  }
  return false;
};

/** Files what undoes a write of `tx`, which may no longer take one. */
export const noteMemoryUndo = (tx: Tx, run: () => void): void => {
  refuseIfMemoryTxClosed(tx);
  scopes.get(tx)?.root.undos.push({ by: tx, run });
};

/**
 * Out of the journal: what undoes the writes of `tx` and of every scope inside it, in the order
 * written. A scope still running is among them, as its savepoint is when one around it rolls back.
 */
export const takeMemoryUndos = (tx: Tx): readonly (() => void)[] => {
  const root = scopes.get(tx)?.root;
  if (root === undefined) return [];
  const taken: (() => void)[] = [];
  const left: Undo[] = [];
  for (const undo of root.undos) {
    if (isInside(undo.by, tx)) taken.push(undo.run);
    else left.push(undo);
  }
  root.undos = left;
  return taken;
};

/** `tx` ended: a savepoint for itself, a root for every scope in it. After a COMMIT nothing is undone. */
export const endMemoryTx = (tx: Tx, how: 'released' | 'rolled-back'): void => {
  const scope = scopes.get(tx);
  if (scope === undefined) return;
  if (scope.around !== undefined) {
    scope.end = how;
    return;
  }
  scope.root.outcome = how === 'released' ? 'committed' : 'rolled-back';
  if (how === 'released') scope.root.undos = [];
};

/** How the root of a memory `tx` ended, or `undefined` for any other `Tx`. */
export const memoryOutcomeOf = (tx: Tx): Root['outcome'] | undefined =>
  scopes.get(tx)?.root.outcome;

/** `@ultimat3/db`'s `isCutOff`: still running when a scope around it rolled back, its rows with it. */
export const isMemoryTxCutOff = (tx: Tx): boolean => {
  const scope = scopes.get(tx);
  if (scope?.end === 'released' && scope.around !== undefined)
    return isMemoryTxCutOff(scope.around);
  return scope?.end === 'open' && [...scopesAround(tx)].some(({ end }) => end === 'rolled-back');
};

/**
 * The transaction a scope opened from `tx` belongs to, `@ultimat3/db`'s `openScope`: a task can
 * outlive the savepoint it began in, and a savepoint the one around it. It stands in the innermost one
 * with nothing ended around it from then on.
 */
export const openMemoryTx = (tx: Tx): Tx => {
  let open = tx;
  for (let at = scopes.get(tx); at?.around !== undefined; at = scopes.get(at.around)) {
    if (at.end !== 'open') open = at.around;
  }
  return open;
};

/**
 * Whether the root of a memory `tx` has neither committed nor rolled back. A `Tx` the memory
 * transactor never handed out has no root here, so it answers `true`, the same pass
 * `refuseIfMemoryTxClosed` gives it. Off the barrel: `@ultimat3/entity/internal/memory-tx`.
 */
export const memoryTxOpen = (tx: Tx): boolean => (memoryOutcomeOf(tx) ?? 'open') === 'open';

/** The root a memory `tx` belongs to — what a lock is held to — or `tx` itself for any other. */
export const memoryRoot = (tx: Tx): Tx => scopes.get(tx)?.root.tx ?? tx;

/**
 * The same refusal a statement on a finished `DbTx` meets (`X_DB_TRANSACTION_CLOSED`): one mistake,
 * one code on both drivers. The cause names the memory scope, because that is what outlived it.
 */
const memoryTxClosed = (id: string, outcome: string): DbError =>
  new DbError({
    code: 'X_DB_TRANSACTION_CLOSED',
    cause: `a write was sent on memory transaction ${id} after its scope ended (${outcome}): an un-awaited promise, or the loser of a Promise.all, outlived memoryTransactor().run, and it was never part of that unit of work`,
    fix: 'await memoryTransactor().run(async () => { await repo.insert(row); })   # await every write inside the body; one meant to outlive the scope goes after run() resolves',
    meta: { tx: id, outcome },
  });

/** Refuses what a memory `tx` whose root has ended would open; any other `tx` passes. */
export const refuseIfMemoryRootClosed = (tx: Tx | undefined): void => {
  const outcome = tx === undefined ? undefined : memoryOutcomeOf(tx);
  if (tx === undefined || outcome === undefined || outcome === 'open') return;
  throw memoryTxClosed(tx.id, outcome);
};

/** Refuses a write on a memory `tx` whose root has ended, or that ended with a scope around it. */
export const refuseIfMemoryTxClosed = (tx: Tx | undefined): void => {
  refuseIfMemoryRootClosed(tx);
  if (tx !== undefined && isMemoryTxCutOff(tx)) throw memoryTxClosed(tx.id, 'rolled-back');
};
