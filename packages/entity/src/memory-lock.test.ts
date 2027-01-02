// The memory driver's lock on its own: the queue, the reentrancy and the bound. The bound takes a
// parameter so this file does not wait out the 5 s every caller gets.

import { describe, expect, jest, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { MEMORY_LOCK_WAIT_MS, memoryLocks } from './memory-lock';
import { memoryTransactor } from './memory-transactor';
import type { Tx } from './repo';

// A foreign failure handed to the subject: test input, never its verdict.
const CALLBACK_FAILED = new Error('the callback failed');
const INNER_CALLBACK_FAILED = new Error('the inner callback failed');
const ROOT_FAILED = new Error('the root failed');

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

describe('unit · memoryLocks', () => {
  test('a key is a queue, first come first served', async () => {
    const locks = memoryLocks();
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        locks.run('k', undefined, async () => {
          await tick();
          order.push(n);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3]);
  });

  test('two keys do not wait on each other', async () => {
    const locks = memoryLocks();
    const release = Promise.withResolvers<void>();
    const held = locks.run('a', undefined, () => release.promise);
    expect(await locks.run('b', undefined, async () => 'free')).toBe('free');
    release.resolve();
    await held;
  });

  test('two instances hold separate locks: one driver never blocks another', async () => {
    const release = Promise.withResolvers<void>();
    const held = memoryLocks().run('k', undefined, () => release.promise);
    expect(await memoryLocks().run('k', undefined, async () => 'free')).toBe('free');
    release.resolve();
    await held;
  });

  test('reentrant within one async chain', async () => {
    const locks = memoryLocks();
    const answer = await locks.run('k', undefined, () =>
      locks.run('k', undefined, async () => 'inner'),
    );
    expect(answer).toBe('inner');
  });

  test('a waiter past its bound is what a statement_timeout is, and the queue survives it', async () => {
    const locks = memoryLocks(5);
    const release = Promise.withResolvers<void>();
    const held = locks.run('k', undefined, () => release.promise);
    const waited = await locks
      .run('k', undefined, async () => 'ran')
      .catch((error: unknown) => error);
    if (!isUltimateError(waited)) expect.unreachable('the waiter gives up');
    expect(waited.code).toBe('X_DB_STATEMENT_TIMEOUT');
    release.resolve();
    await held;
    expect(await locks.run('k', undefined, async () => 'next')).toBe('next');
  });

  test('a patient turn waits past the bound, and holds its key until its work is done', async () => {
    const locks = memoryLocks(1);
    const order: string[] = [];
    const release = Promise.withResolvers<void>();
    const held = locks.turn('k', undefined, async () => {
      await release.promise;
      order.push('holder done');
    });
    const patient = locks.turn('k', undefined, () => order.push('patient ran'), true);
    // The one beside it has the bound, so once it gave up the bound is past for both.
    const bounded = locks.turn('k', undefined, () => order.push('never'));
    expect(await bounded.catch(() => 'gave up')).toBe('gave up');
    // The holder's work is under way still, and so nothing behind it began.
    expect(order).toEqual([]);
    release.resolve();
    await Promise.all([held, patient]);
    expect(order).toEqual(['holder done', 'patient ran']);
  });

  test('a sole waiter giving up leaves the holder holding: a newcomer still waits', async () => {
    const locks = memoryLocks(20);
    const order: string[] = [];
    const release = Promise.withResolvers<void>();
    const holder = locks.run('k', undefined, async () => {
      await release.promise;
      order.push('holder done');
    });
    // The bound is the newcomer's as well: on a clock that runs by itself it gave up too, on a slow machine.
    jest.useFakeTimers();
    try {
      const waiter = locks.run('k', undefined, async () => undefined).catch(() => 'gave up');
      jest.advanceTimersByTime(20);
      expect(await waiter).toBe('gave up');
      const newcomer = locks.run('k', undefined, async () => {
        order.push('newcomer ran');
      });
      jest.advanceTimersByTime(19);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      expect(order).toEqual([]);
      release.resolve();
      await Promise.all([holder, newcomer]);
    } finally {
      jest.useRealTimers();
    }
    expect(order).toEqual(['holder done', 'newcomer ran']);
  });

  test('every caller gets the five seconds the slice states', () => {
    expect(MEMORY_LOCK_WAIT_MS).toBe(5_000);
  });

  test('a throw frees the key', async () => {
    const locks = memoryLocks();
    await locks
      .run('k', undefined, async () => {
        throw CALLBACK_FAILED;
      })
      .catch(() => undefined);
    expect(await locks.run('k', undefined, async () => 'free')).toBe('free');
  });

  test('joined to a tx it is a savepoint: its own undo on a throw, the root’s on a rollback', async () => {
    const locks = memoryLocks();
    const undone: string[] = [];
    await memoryTransactor()
      .run(async (root) => {
        await locks
          .run('a', root, async (tx) => {
            tx.onRollback(() => undone.push('inner'));
            throw INNER_CALLBACK_FAILED;
          })
          .catch(() => undefined);
        expect(undone).toEqual(['inner']);
        await locks.run('b', root, async (tx) => {
          tx.onRollback(() => undone.push('kept'));
        });
        expect(undone).toEqual(['inner']);
        throw ROOT_FAILED;
      })
      .catch(() => undefined);
    expect(undone).toEqual(['inner', 'kept']);
  });

  test('joined to a tx the key is held to the root’s end, as a row lock is', async () => {
    const locks = memoryLocks();
    const order: string[] = [];
    const nested = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    const root = memoryTransactor().run(async (tx) => {
      await locks.run('k', tx, async () => {
        order.push('nested');
      });
      nested.resolve();
      await end.promise;
      order.push('root ending');
    });
    await nested.promise;
    // Another caller, outside the root: it waits for the root, not for the scope that took the key.
    const second = locks.run('k', undefined, async () => {
      order.push('second');
    });
    await tick();
    end.resolve();
    await root;
    await second;
    expect(order).toEqual(['nested', 'root ending', 'second']);
  });

  test('a key taken in a savepoint is the root’s: the root writes it again with no wait', async () => {
    const locks = memoryLocks(5);
    await memoryTransactor().run(async () => {
      await memoryTransactor().run(() => locks.run('k', undefined, async () => undefined));
      expect(await locks.turn('k', undefined, () => 'free')).toBe('free');
      expect(await locks.run('k', undefined, async () => 'again')).toBe('again');
    });
  });

  // A rollback to a savepoint gives back what was locked in it, on Postgres and here, however long its
  // callback runs on: the key it then asks for again is somebody else's.
  for (const op of ['run', 'turn'] as const) {
    test(`${op}: a callback whose savepoint rolled back has lost its key, and waits for it again`, async () => {
      const locks = memoryLocks();
      const order: string[] = [];
      const [begun, go, held, free] = Array.from({ length: 4 }, () =>
        Promise.withResolvers<void>(),
      );
      let late: Promise<unknown> = Promise.resolve();
      const first = memoryTransactor().run(async (root) => {
        await memoryTransactor()
          .run(async () => {
            late = locks
              .run('k', undefined, async () => {
                begun?.resolve();
                await go?.promise;
                await locks[op]('k', root, async () => order.push('the callback'));
              })
              .catch((error: unknown) => error);
            await begun?.promise;
            throw CALLBACK_FAILED;
          })
          .catch(() => undefined);
        await late;
      });
      await begun?.promise;
      const second = locks.run('k', undefined, async () => {
        held?.resolve();
        await free?.promise;
        order.push('the other root');
      });
      await held?.promise;
      go?.resolve();
      await tick();
      expect(order).toEqual([]);
      free?.resolve();
      await Promise.all([first, second]);
      expect(order).toEqual(['the other root', 'the callback']);
      expect(isUltimateError(await late) && (await late)).toMatchObject({
        code: 'X_DB_TRANSACTION_CLOSED',
      });
    });
  }

  test('a hand-written Tx that cannot say when it ends: its key is gone with the callback that held it', async () => {
    const locks = memoryLocks();
    const order: string[] = [];
    const go = Promise.withResolvers<void>();
    const free = Promise.withResolvers<void>();
    const bare: Tx = { id: 'hand-written', onRollback: () => undefined };
    let late: Promise<unknown> = Promise.resolve();
    await locks.run('k', bare, async () => {
      // In the callback the key is its own.
      await locks.run('k', undefined, async () => order.push('within'));
      late = go.promise.then(() => locks.run('k', bare, async () => order.push('the callback')));
    });
    const other = locks.run('k', undefined, async () => {
      go.resolve();
      await free.promise;
      order.push('the other root');
    });
    await go.promise;
    await tick();
    expect(order).toEqual(['within']);
    free.resolve();
    await Promise.all([late, other]);
    expect(order).toEqual(['within', 'the other root', 'the callback']);
  });

  test('the same tx may take its own key again after the scope that took it ended', async () => {
    const locks = memoryLocks(5);
    await memoryTransactor().run(async (root) => {
      await locks.run('k', root, async () => undefined);
      expect(await locks.run('k', root, async () => 'again')).toBe('again');
    });
  });
});

describe('unit · memoryLocks · hold', () => {
  const OUTSIDE = new Error('no transaction to hold to');

  test('two that hold it shared and both want it alone: the bound ends it, and the key is free', async () => {
    const locks = memoryLocks(20);
    const settled = async (): Promise<void> => {
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    };
    const answers: unknown[] = [];
    const both = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const upgrade = (mine: number): Promise<unknown> =>
      memoryTransactor()
        .run(async (tx) => {
          await locks.hold(['k'], tx, () => OUTSIDE, 'shared');
          both[mine]?.resolve();
          await Promise.all(both.map((one) => one.promise));
          await locks.hold(['k'], tx, () => OUTSIDE);
          return 'held';
        })
        .catch((error: unknown) => (isUltimateError(error) ? error.code : error))
        .then((answer) => answers.push(answer));
    jest.useFakeTimers();
    try {
      const upgrades = [upgrade(0), upgrade(1)];
      await settled();
      expect([locks.waiting('k'), answers]).toEqual([2, []]);
      jest.advanceTimersByTime(19);
      await settled();
      expect([locks.waiting('k'), answers]).toEqual([2, []]);
      jest.advanceTimersByTime(1);
      await Promise.all(upgrades);
    } finally {
      jest.useRealTimers();
    }
    // The one that gave up first let the other in, or both had waited their time.
    expect(answers).toContain('X_DB_STATEMENT_TIMEOUT');
    expect(await locks.run('k', undefined, () => 'free')).toBe('free');
  });

  // Each arrival and each release looked at everybody in line, so 4,000 callers took 5 s and 20,000 far
  // over the time a test has. Looking at the front alone, they take a fraction of a second.
  test('a burst of 20,000 on one key is let through one by one, in order', async () => {
    const locks = memoryLocks(60_000);
    let next = 0;
    const turns = Array.from({ length: 20_000 }, (_, n) =>
      locks.turn('k', undefined, () => {
        next += next === n ? 1 : 0;
      }),
    );
    await Promise.all(turns);
    expect([next, locks.waiting('k')]).toEqual([20_000, 0]);
  });

  test('no transaction, or a hand-written Tx that cannot say when it ends, is the refusal', async () => {
    const locks = memoryLocks();
    const bare = { id: 'hand-written', onRollback: () => undefined };
    for (const outer of [undefined, bare]) {
      const refused = await locks
        .hold(['k'], outer, () => OUTSIDE)
        .catch((error: unknown) => error);
      expect(refused).toBe(OUTSIDE);
    }
  });

  test('an ended transaction is refused before the wait, as its statement would be', async () => {
    const locks = memoryLocks();
    let ended: Tx | undefined;
    await memoryTransactor().run(async (tx) => {
      ended = tx;
    });
    const refused = await locks.hold(['k'], ended, () => OUTSIDE).catch((error: unknown) => error);
    expect(isUltimateError(refused) ? refused.code : refused).toBe('X_DB_TRANSACTION_CLOSED');
  });

  test('held until the root commits, then the next holder runs', async () => {
    const locks = memoryLocks();
    const order: string[] = [];
    const release = Promise.withResolvers<void>();
    const root = memoryTransactor().run(async (tx) => {
      await locks.hold(['a', 'b'], tx, () => OUTSIDE);
      await locks.hold(['a'], tx, () => OUTSIDE);
      await release.promise;
      order.push('commit');
    });
    await tick();
    const next = locks.run('b', undefined, () => {
      order.push('next');
    });
    await tick();
    expect(order).toEqual([]);
    release.resolve();
    await Promise.all([root, next]);
    expect(order).toEqual(['commit', 'next']);
  });
});
