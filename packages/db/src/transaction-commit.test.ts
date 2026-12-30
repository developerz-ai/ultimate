// Single responsibility: `onCommit` — work that must happen only once a transaction's writes are
// durable. The dev row observer reported a write the moment the repository made it, so a live
// query saw a row its transaction then rolled back. And `beforeAnswer`, the same for a read the caller of
// `withTransaction` waits for.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: the context a forgotten promise keeps, entered again at a moment the test chooses.
import { AsyncLocalStorage } from 'node:async_hooks';
import { installLogSink } from '@ultimat3/core';
import { setDbClient } from './client';
import { dbUnavailable } from './errors';
import { recordingClient } from './fake';
import { reservableOver } from './fake-reservable-fixture';
import { withTransaction } from './transaction';
import { beforeAnswer } from './transaction-answer';

beforeEach(() => {
  setDbClient(recordingClient());
}); // The ambient client is process state: left installed, the next file on a shared worker
// starts with this file's fake as its `db()`.
afterEach(() => setDbClient(undefined));

/** `after` and the message of each effect that failed while `run` did. */
const failedDuring = async (run: () => Promise<void>): Promise<readonly string[]> => {
  const said: string[] = [];
  const restore = installLogSink((line) => said.push(line));
  try {
    await run();
  } finally {
    restore();
  }
  return said
    .filter((line) => line.includes('db.transaction.effect_failed'))
    .map((line) => JSON.parse(line) as { after: string; error: string })
    .map(({ after, error }) => `${after}: ${error}`);
};

describe('onCommit', () => {
  test('fires after COMMIT, in registration order, and not before', async () => {
    const fired: string[] = [];
    await withTransaction(async (tx) => {
      tx.onCommit(() => fired.push('a'));
      tx.onCommit(() => fired.push('b'));
      expect(fired).toEqual([]);
    });
    expect(fired).toEqual(['a', 'b']);
  });

  test('never fires when the transaction rolls back', async () => {
    const fired: string[] = [];
    await withTransaction(async (tx) => {
      tx.onCommit(() => fired.push('a'));
      throw new RangeError('the unit of work failed');
    }).catch(() => undefined);
    expect(fired).toEqual([]);
  });

  test('a nested scope that commits waits for the ROOT; one that rolls back is discarded', async () => {
    const fired: string[] = [];
    await withTransaction(async () => {
      await withTransaction(async (inner) => {
        inner.onCommit(() => fired.push('kept'));
      });
      await withTransaction(async (inner) => {
        inner.onCommit(() => fired.push('dropped'));
        throw new RangeError('savepoint rolled back');
      }).catch(() => undefined);
      expect(fired).toEqual([]);
    });
    expect(fired).toEqual(['kept']);
  });

  test('a throwing effect does not fail a transaction that already committed, and is said', async () => {
    const fired: string[] = [];
    const said = await failedDuring(async () => {
      const answer = await withTransaction(async (tx) => {
        tx.onCommit(() => {
          throw new RangeError('observer failed');
        });
        tx.onCommit(() => fired.push('still'));
        return 42;
      });
      expect(answer).toBe(42);
    });
    expect(fired).toEqual(['still']);
    expect(said).toEqual([expect.stringMatching(/^commit: .*observer failed/)]);
  });

  test('a throwing undo leaves the caller the error that rolled it back, and is said', async () => {
    const said = await failedDuring(async () => {
      const failed = withTransaction(async (tx) => {
        tx.onRollback(() => {
          throw dbUnavailable('undo failed');
        });
        throw dbUnavailable('the unit of work failed');
      });
      await expect(failed).rejects.toThrow('the unit of work failed');
    });
    expect(said).toEqual([expect.stringMatching(/^rollback: .*undo failed/)]);
  });

  test('a straggler registering after COMMIT runs at once; after ROLLBACK it is dropped', async () => {
    const fired: string[] = [];
    let late: ((effect: () => void) => void) | undefined;
    await withTransaction(async (tx) => {
      late = (effect) => tx.onCommit(effect);
    });
    late?.(() => fired.push('after-commit'));
    await withTransaction(async (tx) => {
      late = (effect) => tx.onCommit(effect);
      throw new RangeError('rolled back');
    }).catch(() => undefined);
    late?.(() => fired.push('after-rollback'));
    expect(fired).toEqual(['after-commit']);
  });

  test('a straggler of a savepoint answers for the savepoint: undone, it never runs', async () => {
    const fired: string[] = [];
    const late: Record<string, (name: string) => void> = {};
    /** One savepoint that ends as told, with one that was released inside it. */
    const scope = (name: string, fails: boolean) =>
      withTransaction(async (outer) => {
        late[name] = (when) => outer.onCommit(() => fired.push(`${name}, ${when}`));
        await withTransaction(async (inner) => {
          late[`in ${name}`] = (when) => inner.onCommit(() => fired.push(`in ${name}, ${when}`));
        });
        if (fails) throw dbUnavailable('savepoint rolled back');
      }).catch(() => undefined);
    await withTransaction(async () => {
      await scope('kept', false);
      await scope('undone', true);
      for (const register of Object.values(late)) register('before COMMIT');
      expect(fired).toEqual([]);
    });
    for (const register of Object.values(late)) register('after COMMIT');
    expect(fired).toEqual([
      'kept, before COMMIT',
      'in kept, before COMMIT',
      'kept, after COMMIT',
      'in kept, after COMMIT',
    ]);
  });

  test('an undo registered on a savepoint that ended is run by the scope around it', async () => {
    for (const fails of [false, true]) {
      const undone: string[] = [];
      let late: (() => void) | undefined;
      await withTransaction(async () => {
        await withTransaction(async (inner) => {
          late = () => inner.onRollback(() => undone.push('late'));
          if (fails) throw dbUnavailable('savepoint rolled back');
        }).catch(() => undefined);
        late?.();
        throw dbUnavailable('the root rolled back');
      }).catch(() => undefined);
      expect(undone).toEqual(['late']);
    }
  });
});

describe('beforeAnswer', () => {
  /** Long past any turn of the loop a finished transaction still owes. */
  const turns = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(0);
  };

  test('holds the answer until it has ended, with the connection already back in the pool', async () => {
    const said: string[] = [];
    const { client: pinned, pins } = reservableOver(recordingClient());
    const { promise: go, resolve: open } = Promise.withResolvers<void>();
    const answered = withTransaction(
      async (tx) => {
        beforeAnswer(async () => {
          said.push(`started, ${pins.releases} released`);
          await go;
          said.push('ended');
        });
        tx.onCommit(() => said.push('committed'));
      },
      { client: pinned },
    ).then(() => said.push('answered'));
    await turns();
    expect(said).toEqual(['committed', 'started, 1 released']);
    open();
    await answered;
    expect(said).toEqual(['committed', 'started, 1 released', 'ended', 'answered']);
  });

  test("is not run after a rollback, a savepoint's included, nor outside a transaction", async () => {
    const ran: string[] = [];
    const ask = (name: string) => beforeAnswer(async () => ran.push(name));
    await withTransaction(async () => {
      ask('root rolled back');
      throw dbUnavailable('the unit of work failed');
    }).catch(() => undefined);
    await withTransaction(async () => {
      await withTransaction(async () => ask('savepoint kept'));
      await withTransaction(async () => {
        ask('savepoint rolled back');
        throw dbUnavailable('savepoint rolled back');
      }).catch(() => undefined);
      expect(ran).toEqual([]);
    });
    ask('no transaction');
    await turns();
    expect(ran).toEqual(['savepoint kept']);
  });

  test('one that fails changes neither the answer nor the others, and is said', async () => {
    const ran: string[] = [];
    const said = await failedDuring(async () => {
      const answer = await withTransaction(async () => {
        beforeAnswer(async () => {
          throw dbUnavailable('the read failed');
        });
        beforeAnswer(async () => ran.push('still'));
        return 42;
      });
      expect(answer).toBe(42);
    });
    expect(ran).toEqual(['still']);
    expect(said).toEqual([expect.stringMatching(/^commit: .*the read failed/)]);
  });

  test('asked for while another is still running, it holds the answer too', async () => {
    const said: string[] = [];
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let ask: (() => void) | undefined;
    const answered = withTransaction(async () => {
      const inside = AsyncLocalStorage.snapshot();
      ask = () =>
        inside(() =>
          beforeAnswer(async () => {
            said.push('second started');
            await second.promise;
            said.push('second ended');
          }),
        );
      beforeAnswer(() => first.promise);
    }).then(() => said.push('answered'));
    await turns();
    ask?.();
    // At once, not when the first has ended.
    expect(said).toEqual(['second started']);
    first.resolve();
    await turns();
    expect(said).toEqual(['second started']);
    second.resolve();
    await answered;
    expect(said).toEqual(['second started', 'second ended', 'answered']);
  });

  test('asked for by a promise the body forgot to await, it still runs', async () => {
    const ran: string[] = [];
    const { promise: go, resolve: open } = Promise.withResolvers<void>();
    let forgotten: Promise<void> | undefined;
    await withTransaction(async () => {
      forgotten = go.then(() => beforeAnswer(async () => ran.push('late')));
    });
    open();
    await forgotten;
    await turns();
    expect(ran).toEqual(['late']);
  });
});
