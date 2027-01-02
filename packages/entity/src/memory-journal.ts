// Single responsibility: the memory transaction this async chain is inside, ambient as
// `@ultimat3/db`'s `withTransaction` is — a write that names no `tx` joins it, so a handler that
// passes none is still undone when the transaction rolls back — with what undoes its writes, and how
// each scope ENDED: the async chain outlives the scope, so the store's presence is not an open one.

import { asyncContext } from '@ultimat3/core';
import { DbError } from '@ultimat3/db';
import type { Tx } from './repo';

/** What undoes one write, and its place among all of its transaction's. */
interface Undo {
  readonly at: number;
  readonly run: () => void;
}

/** A transaction, shared by reference with every scope inside it. */
interface Root {
  readonly tx: Tx;
  outcome: 'open' | 'committed' | 'rolled-back';
  /** How many undos its scopes have filed, the ones run since among them. */
  filed: number;
}

/** A memory `Tx` handed out, or a batch's or a lock's savepoint: a hand-written `Tx` has none. */
interface Scope {
  readonly root: Root;
  /** The one it is a savepoint in; absent on the root. */
  readonly around?: Tx | undefined;
  /** How the savepoint ended. The root's is `outcome`. */
  end: 'open' | 'released' | 'rolled-back';
  /**
   * Of its own writes and of those released into it. Never one list of the root's: a rollback looked
   * for its own in it, and many of them cost the square of their number.
   */
  undos: Undo[];
  /** The savepoints in it that have not ended. */
  readonly inside: Set<Scope>;
}

const journal = asyncContext<Tx>('an open memory transaction');
const scopes = new WeakMap<Tx, Scope>();

/** The open memory transaction this async chain writes under, or `undefined` outside one. */
export const memoryJournal = (): Tx | undefined => journal.get();

/** `work` with `tx` as the ambient memory transaction. `memoryTransactor` is the one caller. */
export const inMemoryJournal = <T>(tx: Tx, work: () => T): T => journal.run(tx, work);

/** `work` under no memory transaction: an effect after COMMIT writes as its own unit of work. */
export const outsideMemoryJournal = <T>(work: () => T): T => journal.exit(work);

/** The scope `scope` is a part of by now: itself, or where it was released into. */
const standing = (scope: Scope): Scope => {
  const { around, end } = scope;
  const outer = around === undefined || end !== 'released' ? undefined : scopes.get(around);
  return outer === undefined ? scope : standing(outer);
};

/** The open scope around a savepoint, which may not be the one it was taken in. */
const outerOf = ({ around }: Scope): Scope | undefined => {
  const outer = around === undefined ? undefined : scopes.get(around);
  return outer && standing(outer);
};

/** Files `tx` as a savepoint in `around`; with no memory transaction there, as one of its own. */
export const enrolMemoryTx = (tx: Tx, around: Tx | undefined): void => {
  const outer = around === undefined ? undefined : scopes.get(around);
  const root = outer?.root ?? { tx, outcome: 'open', filed: 0 };
  const scope: Scope = {
    root,
    around: outer && around,
    end: 'open',
    undos: [],
    inside: new Set(),
  };
  scopes.set(tx, scope);
  outerOf(scope)?.inside.add(scope);
};

/** What puts a row back, and so may run again. What a caller registered may not. */
const restores = new WeakSet<() => void>();

/** Files what puts a row of `tx` back as it was, whatever it is by then. */
export const undoRow = (tx: Tx | undefined, run: () => void): void => {
  restores.add(run);
  tx?.onRollback(run);
};

/** Files what undoes a write of `tx`, which may no longer take one. */
export const noteMemoryUndo = (tx: Tx, run: () => void): void => {
  refuseIfMemoryTxClosed(tx);
  const scope = scopes.get(tx);
  if (scope === undefined) return;
  standing(scope).undos.push({ at: scope.root.filed, run });
  scope.root.filed += 1;
};

/** The undos of `scope` and of every one inside it, in the order written, and none left with them. */
const drain = (scope: Scope): readonly Undo[] => {
  const drained: Undo[] = [];
  const scopesLeft = [scope];
  for (let each = scopesLeft.pop(); each !== undefined; each = scopesLeft.pop()) {
    for (const undo of each.undos) drained.push(undo);
    for (const inner of each.inside) scopesLeft.push(inner);
    each.undos = [];
    each.inside.clear();
  }
  return drained.sort((one, other) => one.at - other.at);
};

/**
 * Out of the journal: what undoes the writes of `tx` and of every scope inside it, in the order
 * written. A scope still running is among them, as its savepoint is when one around it rolls back.
 *
 * Another scope may have written since the first of them, and over the same row: what undoes that holds
 * the value written here. So what puts a row back stays with the scope around as well, in its place: if
 * that one rolls back too, the last of its undos is the one to the row as it was.
 */
export const takeMemoryUndos = (tx: Tx): readonly (() => void)[] => {
  const scope = scopes.get(tx);
  if (scope === undefined) return [];
  const taken = drain(scope);
  const outer = outerOf(scope);
  outer?.inside.delete(scope);
  const { filed } = scope.root;
  const isOvertaken = filed - (taken[0]?.at ?? filed) > taken.length;
  if (isOvertaken) for (const undo of taken) if (restores.has(undo.run)) outer?.undos.push(undo);
  return taken.map(({ run }) => run);
};

/** `tx` ended: a savepoint for itself, a root for every scope in it. After a COMMIT nothing is undone. */
export const endMemoryTx = (tx: Tx, how: 'released' | 'rolled-back'): void => {
  const scope = scopes.get(tx);
  if (scope === undefined) return;
  if (scope.around === undefined) {
    scope.root.outcome = how === 'released' ? 'committed' : 'rolled-back';
    if (how === 'released') drain(scope);
    return;
  }
  scope.end = how;
  if (how === 'rolled-back') return;
  const outer = standing(scope);
  outer.inside.delete(scope);
  for (const undo of scope.undos) outer.undos.push(undo);
  for (const inner of scope.inside) outer.inside.add(inner);
  scope.undos = [];
  scope.inside.clear();
};

/** How the root of a memory `tx` ended, or `undefined` for any other `Tx`. */
export const memoryOutcomeOf = (tx: Tx): Root['outcome'] | undefined =>
  scopes.get(tx)?.root.outcome;

/** `@ultimat3/db`'s `isCutOff`: it rolled back, or one around it did, and its rows went along. */
export const isMemoryTxCutOff = (tx: Tx): boolean => {
  for (let at: Tx | undefined = tx; at !== undefined; at = scopes.get(at)?.around) {
    if (scopes.get(at)?.end === 'rolled-back') return true;
  }
  return false;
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

/** Refuses a write on a memory `tx` whose root has ended, or that is cut off. */
export const refuseIfMemoryTxClosed = (tx: Tx | undefined): void => {
  refuseIfMemoryRootClosed(tx);
  if (tx !== undefined && isMemoryTxCutOff(tx)) throw memoryTxClosed(tx.id, 'rolled-back');
};
