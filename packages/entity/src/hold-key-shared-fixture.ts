// What a key held shared promises, once for every driver: `hold-key-shared.test.ts` runs it on the
// memory driver and `hold-key-shared.live.test.ts` on a real Postgres, so neither can answer a
// case the other way. Every order below is Postgres's own for a transaction's advisory lock.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, isUltimateError, runWithContext, userActor } from '@ultimat3/core';
import { uuid } from './columns';
import type { Database } from './database';
import { entity } from './entity';

export const sharedKeys = entity('hold_key_shared_things', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant() },
});
export const SHARED_ORG = '00000000-0000-7000-8000-00000000000a';

type Things = Pick<
  Database<{ readonly things: typeof sharedKeys }>['things'],
  'holdKey' | 'holdKeys' | 'lockKey'
>;

export interface SharedKeyRig {
  readonly things: () => Things;
  /** A transaction of its own, or a savepoint of the one that is open. */
  readonly tx: <T>(work: () => Promise<T>) => Promise<T>;
  /** Resolves once exactly `count` callers wait for the lock on `key`. */
  readonly parked: (key: string, count: number) => Promise<void>;
}

// A foreign failure handed to the subject: test input, never its verdict.
const SCOPE_FAILED = new Error('the scope failed');

const inOrg = <T>(work: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: userActor({ id: 'u', orgId: SHARED_ORG }) }), work);

const codeOf = (error: unknown): unknown => (isUltimateError(error) ? error.code : error);

/** A transaction kept open once `take` has its lock: `held` settles then, `end()` commits it. */
interface Open {
  readonly held: Promise<void>;
  readonly end: () => Promise<void>;
}

type Gate = ReturnType<typeof Promise.withResolvers<void>>;

export function sharedKeyTests(rig: SharedKeyRig): void {
  const gates: Gate[] = [];
  const running: Promise<unknown>[] = [];
  const gate = (): Gate => {
    const made = Promise.withResolvers<void>();
    gates.push(made);
    return made;
  };
  const ran = <T>(work: Promise<T>): Promise<T> => {
    running.push(work);
    return work;
  };
  // A test that failed half way has transactions open: each holds a connection, and its keys, for the
  // tests behind it. Let go and waited for, whatever became of the test.
  afterEach(async () => {
    for (const one of gates.splice(0)) one.resolve();
    await Promise.allSettled(running.splice(0));
  });
  const open = (log: string[], name: string, take: () => Promise<unknown>): Open => {
    const held = Promise.withResolvers<void>();
    const release = gate();
    const done = ran(
      inOrg(() =>
        rig.tx(async () => {
          await take();
          log.push(name);
          held.resolve();
          await release.promise;
          log.push(`${name} ends`);
        }),
      ),
    );
    done.catch(held.reject);
    return {
      held: held.promise,
      end: () => {
        release.resolve();
        return done;
      },
    };
  };
  const shared = { shared: true } as const;

  test('two transactions hold it shared at once, and an exclusive one waits for both', async () => {
    const log: string[] = [];
    const first = open(log, 'first', () => rig.things().holdKey('both', shared));
    await first.held;
    const second = open(log, 'second', () => rig.things().holdKey('both', shared));
    await second.held;
    const alone = open(log, 'alone', () => rig.things().holdKey('both'));
    await rig.parked('both', 1);
    await first.end();
    await rig.parked('both', 1);
    await second.end();
    await alone.held;
    await alone.end();
    expect(log).toEqual(['first', 'second', 'first ends', 'second ends', 'alone', 'alone ends']);
  });

  test('it is the key lockKey takes: a shared hold waits for a callback, and a callback for it', async () => {
    const log: string[] = [];
    const go = gate();
    const entered = Promise.withResolvers<void>();
    const callback = ran(
      inOrg(() =>
        rig.things().lockKey('one', async () => {
          entered.resolve();
          await go.promise;
          log.push('callback done');
        }),
      ),
    );
    await entered.promise;
    const reader = open(log, 'reader', () => rig.things().holdKey('one', shared));
    await rig.parked('one', 1);
    go.resolve();
    await callback;
    await reader.held;
    const next = ran(inOrg(() => rig.things().lockKey('one', () => log.push('next callback'))));
    await rig.parked('one', 1);
    await reader.end();
    await next;
    expect(log).toEqual(['callback done', 'reader', 'reader ends', 'next callback']);
  });

  test('a shared one that comes after a waiting exclusive one waits behind it, so none starves', async () => {
    const log: string[] = [];
    const first = open(log, 'first', () => rig.things().holdKey('turn', shared));
    await first.held;
    const alone = open(log, 'alone', () => rig.things().holdKey('turn'));
    await rig.parked('turn', 1);
    const late = [1, 2].map((n) =>
      open(log, 'late', () =>
        rig
          .things()
          .holdKey('turn', shared)
          .then(() => n),
      ),
    );
    await rig.parked('turn', 3);
    await first.end();
    await alone.held;
    await rig.parked('turn', 2);
    await alone.end();
    await Promise.all(late.map((one) => one.held));
    await Promise.all(late.map((one) => one.end()));
    expect(log.slice(0, 6)).toEqual(['first', 'first ends', 'alone', 'alone ends', 'late', 'late']);
  });

  test('the holder asks again, shared and then alone, and is not put behind the one that waits', async () => {
    const log: string[] = [];
    const more = Promise.withResolvers<void>();
    const mine = open(log, 'mine', () => rig.things().holdKey('again', shared));
    const holder = open(log, 'holder', async () => {
      await rig.things().holdKey('upgrade', shared);
      more.resolve();
      await rig.parked('upgrade', 1);
      await rig.things().holdKey('upgrade', shared);
      await rig.things().holdKey('upgrade');
      expect(await rig.things().lockKey('upgrade', () => 'joined')).toBe('joined');
    });
    await Promise.all([mine.held, more.promise]);
    const waiter = open(log, 'waiter', () => rig.things().holdKey('upgrade'));
    await holder.held;
    await rig.parked('upgrade', 1);
    await holder.end();
    await waiter.held;
    await Promise.all([waiter.end(), mine.end()]);
    expect(log.filter((line) => !line.startsWith('mine'))).toEqual([
      'holder',
      'holder ends',
      'waiter',
      'waiter ends',
    ]);
  });

  test('asked for shared and alone at once, with another in line between the two: no one waits in a circle', async () => {
    const log: string[] = [];
    const inLine = gate();
    const first = open(log, 'first', () => rig.things().holdKey('circle'));
    await first.held;
    const both = open(log, 'both', () =>
      Promise.all([
        rig.things().holdKey('circle', shared),
        inLine.promise.then(() => rig.things().holdKey('circle')),
      ]),
    );
    await rig.parked('circle', 1);
    const between = open(log, 'between', () => rig.things().holdKey('circle'));
    await rig.parked('circle', 2);
    inLine.resolve();
    // One session asks one thing at a time, so its second wait is not in line yet.
    await rig.parked('circle', 2);
    await first.end();
    await both.held;
    await rig.parked('circle', 1);
    await both.end();
    await between.held;
    await between.end();
    expect(log).toEqual(['first', 'first ends', 'both', 'both ends', 'between', 'between ends']);
  });

  test('a holder that wants it alone waits for the others that hold it shared', async () => {
    const log: string[] = [];
    const other = open(log, 'other', () => rig.things().holdKey('rest', shared));
    await other.held;
    const upgrading = open(log, 'alone', async () => {
      await rig.things().holdKey('rest', shared);
      await rig.things().holdKey('rest');
    });
    await rig.parked('rest', 1);
    await other.end();
    await upgrading.held;
    await upgrading.end();
    expect(log).toEqual(['other', 'other ends', 'alone', 'alone ends']);
  });

  test('a savepoint gives back what it took and no more: the exclusive lock, or the shared one', async () => {
    const log: string[] = [];
    const undone = (take: () => Promise<void>): Promise<unknown> =>
      rig
        .tx(async () => {
          await take();
          throw SCOPE_FAILED;
        })
        .catch((error: unknown) => error);
    const holder = open(log, 'holder', async () => {
      await rig.things().holdKey('scope', shared);
      expect(await undone(() => rig.things().holdKey('scope'))).toBe(SCOPE_FAILED);
      expect(await undone(() => rig.things().holdKey('gone', shared))).toBe(SCOPE_FAILED);
    });
    await holder.held;
    // Shared still, so another shared one is let in and an exclusive one is not.
    const reader = open(log, 'reader', () => rig.things().holdKey('scope', shared));
    await reader.held;
    const alone = open(log, 'alone', () => rig.things().holdKey('scope'));
    await rig.parked('scope', 1);
    expect(await inOrg(() => rig.things().lockKey('gone', () => 'free'))).toBe('free');
    await holder.end();
    await reader.end();
    await alone.held;
    await alone.end();
    expect(log.at(-2)).toBe('alone');
  });

  test('holdKeys: sets that overlap are held shared at once, and every key of them is held', async () => {
    const log: string[] = [];
    const first = open(log, 'first', () => rig.things().holdKeys(['b', 'a'], shared));
    await first.held;
    const second = open(log, 'second', () => rig.things().holdKeys(['b', 'c'], shared));
    await second.held;
    const waiters = ['a', 'b', 'c'].map((key) =>
      open(log, key, () => rig.things().holdKeys([key])),
    );
    await Promise.all(['a', 'b', 'c'].map((key) => rig.parked(key, 1)));
    await first.end();
    await waiters[0]?.held;
    await rig.parked('b', 1);
    await second.end();
    await Promise.all(waiters.map((one) => one.held));
    await Promise.all(waiters.map((one) => one.end()));
    expect(log.slice(0, 4)).toEqual(['first', 'second', 'first ends', 'a']);
  });

  test('outside a transaction it is refused, and the fix keeps it shared', async () => {
    for (const take of [
      () => rig.things().holdKey('k', shared),
      () => rig.things().holdKeys(['k'], shared),
    ]) {
      const refused = await inOrg(take).catch((error: unknown) => error);
      expect(codeOf(refused)).toBe('X_LOCK_HOLD_OUTSIDE_TX');
      expect(isUltimateError(refused) ? refused.fix : '').toContain('{ shared: true }');
    }
  });
}
