// Single responsibility: the memory driver's lock. A queue per key, in Postgres's own order, held
// alone or shared, reentrant within one async chain, and bounded: Postgres has `statement_timeout`
// for a stuck waiter and deadlock detection for a cycle, and this driver has neither, so a wait that
// lasts is the refusal instead.

import { asyncContext } from '@ultimat3/core';
import { driverError, refuseAbandoned } from '@ultimat3/db';
import type { EntityCore } from './entity';
import { holdInOrder, lockKeyInput, lockKeysInput } from './lock-key';
import { lockHeldOutsideTx } from './lock-unsupported';
import { asSavepoint } from './memory-abort';
import { undoingBatch } from './memory-batch';
import {
  memoryJournal,
  memoryRoot,
  openMemoryTx,
  refuseIfMemoryRootClosed,
  refuseIfMemoryTxClosed,
} from './memory-journal';
import { memoryTransactor } from './memory-transactor';
import type { Repo, Tx } from './repo';

/** Past this a waiter gives up. Generous for a test, and a cycle reaches it every time. */
export const MEMORY_LOCK_WAIT_MS = 5_000;

export interface MemoryLocks {
  /**
   * `work` under `key`, in a transaction: its own, or joined as a savepoint to `outer`, or to the
   * one this async chain's lock already opened. Joined, the key is held to that transaction's end,
   * because a Postgres lock taken in a savepoint lives to the root.
   */
  run<R>(key: string, outer: Tx | undefined, work: (tx: Tx) => Promise<R> | R): Promise<R>;
  /**
   * A plain write's turn at `key`, the wait an `update` does for a row lock on Postgres: waits for a
   * holder, runs `work`, holds nothing after it. No wait when this chain or `outer` holds the key.
   * `isPatient` is a wait with no bound, for one that holds nothing another could wait for.
   */
  turn<R>(
    key: string,
    outer: Tx | undefined,
    work: () => Promise<R> | R,
    isPatient?: boolean,
  ): Promise<R>;
  /**
   * `work` under every key, in the order given (`lockKeysInput` sorts them), in ONE transaction:
   * the first key's `run` opens it and each later one joins it, so all are held to its end.
   */
  runAll<R>(
    keys: readonly string[],
    outer: Tx | undefined,
    work: (tx: Tx) => Promise<R> | R,
  ): Promise<R>;
  /**
   * Every key, in the order given (`lockKeysInput` sorts them), taken in the OPEN transaction
   * (`outer`, this chain's lock, or the ambient one) and held to its root's end, or to the end
   * of a savepoint scope that rolls back, as on Postgres: `holdKey`, which
   * Postgres sends as one statement with no savepoint. No transaction, or a hand-written one with
   * no `onCommit` to say when it ends, and `outside()` is the refusal: there is nothing to hold
   * the keys to. One already ended is `X_DB_TRANSACTION_CLOSED`, as its statement would be.
   * `shared`: beside every other root that holds the key shared, and no one who has it alone.
   */
  hold(
    keys: readonly string[],
    outer: Tx | undefined,
    outside: () => Error,
    mode?: Mode,
  ): Promise<void>;
  /** TEST SEAM: how many wait for this key of this instance now. `memoryLockWaiters` counts them all. */
  waiting(key: string): number;
}

type Mode = 'alone' | 'shared';

/** One caller's claim on a key. Claims of one `owner`, a root transaction, never stand against each other. */
interface Claim {
  readonly owner: object;
  readonly mode: Mode;
  readonly grant: () => void;
}

/** Who has a key, and who waits for it. Nobody is looked for one by one: a burst on one key is linear. */
interface Queue {
  readonly holders: Map<object, Set<Claim>>;
  /** How many of the holders' claims have the key alone. */
  alone: number;
  /** In the order they are let in: a holder that asks for more, and then whoever holds nothing yet. */
  readonly again: Set<Claim>;
  readonly waiters: Set<Claim>;
}

/** No other owner has the key in a way that stands against `claim`. */
const isFree = ({ holders, alone }: Queue, { owner, mode }: Claim): boolean =>
  holders.size === (holders.has(owner) ? 1 : 0) || (mode === 'shared' && alone === 0);

const give = (queue: Queue, claim: Claim): void => {
  queue.holders.set(claim.owner, (queue.holders.get(claim.owner) ?? new Set<Claim>()).add(claim));
  if (claim.mode === 'alone') queue.alone += 1;
  claim.grant();
};

/**
 * In line: at the end, so shared claims that keep coming never pass one that waits to have the key
 * alone. But an owner that holds the key already waits for the other holders only: behind one that
 * waits for it, each would wait for the other.
 */
const enqueue = (queue: Queue, claim: Claim): void => {
  const isHolder = queue.holders.has(claim.owner);
  const isNext = isHolder || queue.again.size + queue.waiters.size === 0;
  if (isNext && isFree(queue, claim)) give(queue, claim);
  else (isHolder ? queue.again : queue.waiters).add(claim);
};

/**
 * Given back, or given up. Then whoever may go goes, from the front and no further than the first that
 * may not: what stands against that one, or that one itself, stands against all behind it.
 */
const leave = (queue: Queue, claim: Claim): void => {
  for (const line of [queue.again, queue.waiters]) line.delete(claim);
  const mine = queue.holders.get(claim.owner);
  if (mine?.delete(claim) === true) {
    if (claim.mode === 'alone') queue.alone -= 1;
    if (mine.size === 0) queue.holders.delete(claim.owner);
  }
  for (const line of [queue.again, queue.waiters])
    for (const next of line) {
      if (!isFree(queue, next)) return;
      line.delete(next);
      give(queue, next);
    }
};

/** A key held: the queue's release, and how many scopes still rely on it. At none it was given back. */
interface Held {
  readonly release: () => void;
  scopes: number;
}

/** What this async chain took, and the transaction its innermost lock runs in. */
interface Chain {
  readonly held: ReadonlyMap<string, Held>;
  readonly tx: Tx;
}

const heldByChain = asyncContext<Chain>('the memory locks this chain holds');

let instances = 0;

/** `57014`, what a Postgres waiter past its `statement_timeout` is: one code for one mistake. */
const timedOut = (key: string, waitMs: number): Error =>
  driverError(`memory lock "${key}"`, {
    code: '57014',
    message: `canceling statement: waited ${waitMs} ms for a lock another caller still holds, usually two locks taken in opposite order`,
  });

/** Lock requests queued behind a holder right now, across every memory driver in the process. */
let waiting = 0;

/**
 * TEST SEAM: how many memory lock requests are blocked behind a holder this moment — what a
 * conformance check waits on to know a contender has REACHED the lock, never a clock. Postgres'
 * twin is `pg_stat_activity.wait_event_type = 'Lock'`.
 */
export const memoryLockWaiters = (): number => waiting;

export const memoryLocks = (waitMs: number = MEMORY_LOCK_WAIT_MS): MemoryLocks => {
  instances += 1;
  const instance = instances;
  const queues = new Map<string, Queue>();
  /**
   * What a root holds, per key: the queue's release and how many of its scopes rely on it. Same
   * root, same key, no wait; the key goes back to the queue when the last of those scopes ends.
   */
  const heldByTx = new WeakMap<Tx, Map<string, Held>>();
  /**
   * A key a root is still waiting for: a second call on it in the same root joins that wait
   * instead of queueing behind a holder only that root's end releases, which nothing inside the
   * root can reach. In either mode, as a Postgres session asks one thing at a time: asked for shared
   * and alone at once, the second would stand in line behind a caller that waits for the first.
   */
  const pendingByTx = new WeakMap<Tx, Map<string, Promise<void>>>();

  const inTx = <R>(outer: Tx, work: (tx: Tx) => Promise<R> | R): Promise<R> =>
    // The journal a write in `work` joins is the enclosing transaction's, not this scope's.
    Promise.resolve(undoingBatch(outer, (tx) => asSavepoint(memoryJournal(), () => work(tx))));

  /** Held once it answers. `owner` is the root it is for, or an object of its own where none is. */
  const acquire = async (
    name: string,
    owner: object,
    mode: Mode = 'alone',
    isPatient = false,
  ): Promise<() => void> => {
    const queue: Queue = queues.get(name) ?? {
      holders: new Map(),
      alone: 0,
      again: new Set(),
      waiters: new Set(),
    };
    queues.set(name, queue);
    const turn = Promise.withResolvers<void>();
    const claim: Claim = { owner, mode, grant: turn.resolve };
    const isHeld = (): boolean => queue.holders.get(owner)?.has(claim) === true;
    const giveUp = (): void => {
      leave(queue, claim);
      // With no holder nobody stands against the first waiter, so none is left waiting either.
      if (queue.holders.size === 0) queues.delete(name);
    };
    // Once: by then the key may have another queue.
    const release = (): void => {
      if (isHeld()) giveUp();
    };
    enqueue(queue, claim);
    if (isHeld()) return release;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      if (!isPatient) timer = setTimeout(() => reject(timedOut(name, waitMs)), waitMs);
    });
    waiting += 1;
    try {
      await Promise.race([turn.promise, bound]);
      return release;
    } catch (error) {
      // Its place is given up, so the waiter behind it is not held by a ghost.
      giveUp();
      throw error;
    } finally {
      waiting -= 1;
      clearTimeout(timer);
    }
  };

  /**
   * One more scope of the root relies on `held`, until `outer` ends: for a savepoint that commits
   * that is the root's end, for one that rolls back its own. The last one out releases the key.
   */
  const rely = (
    outer: Tx,
    onCommit: (effect: () => void) => void,
    name: string,
    held: Held,
  ): void => {
    held.scopes += 1;
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      held.scopes -= 1;
      if (held.scopes > 0) return;
      heldByTx.get(memoryRoot(outer))?.delete(name);
      held.release();
    };
    // A scope that ended while the key was waited for refuses the registration: the reference is
    // dropped at once, so a key no scope can release is never left held.
    try {
      onCommit.call(outer, end);
      outer.onRollback(end);
    } catch (error) {
      end();
      throw error;
    }
  };

  /**
   * `name` held by `outer` to its end: once more when its root holds it already, joined when the
   * root is waiting for it, else queued for. Filed under the root, so any scope of it finds the key,
   * and by mode, as Postgres counts them: a savepoint that had the key alone and rolled back leaves
   * the root what it holds shared.
   */
  const take = async (
    outer: Tx,
    onCommit: (effect: () => void) => void,
    name: string,
    mode: Mode = 'alone',
  ): Promise<Held> => {
    const root = memoryRoot(outer);
    const filed = mode === 'alone' ? name : `shared ${name}`;
    const held = heldByTx.get(root)?.get(filed);
    if (held !== undefined) {
      rely(outer, onCommit, filed, held);
      return held;
    }
    const pending = pendingByTx.get(root) ?? new Map<string, Promise<void>>();
    pendingByTx.set(root, pending);
    const joined = pending.get(name);
    if (joined !== undefined) {
      await joined;
      return take(outer, onCommit, name, mode);
    }
    const taking = acquire(name, root, mode).then((release) => {
      const byName = heldByTx.get(root) ?? new Map<string, Held>();
      byName.set(filed, { release, scopes: 0 });
      heldByTx.set(root, byName);
    });
    pending.set(name, taking);
    try {
      await taking;
    } finally {
      pending.delete(name);
    }
    return take(outer, onCommit, name, mode);
  };

  /** What this chain took and still has: its callback may run on once a rollback gave the key back. */
  const heldHere = (name: string, chain: Chain | undefined): Held | undefined => {
    const held = chain?.held.get(name);
    return held !== undefined && held.scopes > 0 ? held : undefined;
  };

  const holds = (name: string, chain: Chain | undefined, outer: Tx | undefined): boolean =>
    heldHere(name, chain) !== undefined ||
    (outer !== undefined && heldByTx.get(memoryRoot(outer))?.has(name)) === true;

  const locks: MemoryLocks = {
    async run(key, given, work) {
      const name = `${instance}:${key}`;
      const chain = heldByChain.get();
      // The ambient memory transaction last: a lock taken in one is a savepoint of it, held to its
      // root's end. Its own transaction instead released at that one's commit, and the root's
      // rollback then overwrote what the next holder had committed.
      const asked = given ?? chain?.tx ?? memoryJournal();
      // Before the wait, as a statement on a finished transaction is refused before it is sent.
      refuseIfMemoryRootClosed(asked);
      // Never a savepoint that ended: it would tell the key neither of a commit nor of a rollback.
      const outer = asked && openMemoryTx(asked);
      // No transaction at all: open one and take the key in it, so the key is filed under the
      // transaction `work` runs in and a `holdKey` inside it re-enters instead of queueing.
      if (outer === undefined) return memoryTransactor().run((tx) => locks.run(key, tx, work));
      // `work` runs knowing its own tx, so a lock nested in it with no options joins this one.
      const under = (held: Held) =>
        inTx(outer, (tx) =>
          heldByChain.run({ held: new Map([...(chain?.held ?? []), [name, held]]), tx }, () =>
            work(tx),
          ),
        );
      const mine = heldHere(name, chain);
      if (mine !== undefined) return under(mine);
      // Held to the root's end when there is one that can say so. A hand-written `Tx` with no
      // `onCommit` cannot, and the scope's own end is the only moment left.
      if (outer.onCommit !== undefined) return under(await take(outer, outer.onCommit, name));
      const held: Held = { release: await acquire(name, {}), scopes: 1 };
      try {
        return await under(held);
      } finally {
        held.scopes = 0;
        held.release();
      }
    },

    async turn(key, outer, work, isPatient) {
      const name = `${instance}:${key}`;
      const chain = heldByChain.get();
      if (holds(name, chain, outer ?? chain?.tx ?? memoryJournal())) return work();
      // Not the root's: two writes of one transaction to one row take their turns too.
      const release = await acquire(name, {}, 'alone', isPatient);
      try {
        return await work();
      } finally {
        release();
      }
    },

    async hold(keys, given, outside, mode) {
      // The ambient transaction before the lock chain's: inside a lock's callback, a savepoint the
      // callback opened is the scope a hold must end with, not the callback's own transaction.
      const asked = given ?? memoryJournal() ?? heldByChain.get()?.tx;
      refuseIfMemoryTxClosed(asked);
      const outer = asked && openMemoryTx(asked);
      if (outer?.onCommit === undefined) throw outside();
      // In order and one at a time: the sorted order is what keeps two holders from deadlocking.
      for (const key of keys) await take(outer, outer.onCommit, `${instance}:${key}`, mode);
    },

    waiting: (key) => {
      const queue = queues.get(`${instance}:${key}`);
      return queue === undefined ? 0 : queue.again.size + queue.waiters.size;
    },

    runAll: (keys, outer, work) =>
      holdInOrder(keys, (key, tx, body) => locks.run(key, tx, body), work, outer),
  };
  return locks;
};

/**
 * A memory repository's key locks over one `memoryLocks()` queue: `lockKey`, `lockKeys`, `holdKey`
 * and `holdKeys`, with `lock-key.ts`'s inputs, the ones Postgres hashes.
 */
export const memoryKeyLocks = <Row>(
  entity: EntityCore<Row>,
  locks: MemoryLocks,
): Required<Pick<Repo<Row>, 'lockKey' | 'lockKeys' | 'holdKey' | 'holdKeys'>> => ({
  // Every key through the one-key queue, sorted, each inside the last: `lockKey`'s spelling.
  lockKeys: async (keys, fn, options) => {
    refuseAbandoned();
    return holdInOrder(
      lockKeysInput(entity, keys, options),
      (input, outer, body) => locks.run(`key:${input}`, outer, body),
      fn,
      options?.tx,
    );
  },

  lockKey: async (key, fn, options) => {
    refuseAbandoned();
    return locks.run(`key:${lockKeyInput(entity, key, options)}`, options?.tx, fn);
  },

  // The same queue's keys, held to the open transaction's end instead of for a callback.
  holdKey: async (key, options) => {
    refuseAbandoned();
    return locks.hold(
      [`key:${lockKeyInput(entity, key, options)}`],
      undefined,
      () => lockHeldOutsideTx(entity.$name, 'holdKey', options),
      options?.shared === true ? 'shared' : 'alone',
    );
  },

  holdKeys: async (keys, options) => {
    refuseAbandoned();
    return locks.hold(
      lockKeysInput(entity, keys, options).map((input) => `key:${input}`),
      undefined,
      () => lockHeldOutsideTx(entity.$name, 'holdKeys', options),
      options?.shared === true ? 'shared' : 'alone',
    );
  },
});
