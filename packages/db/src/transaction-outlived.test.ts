// A task that outlives the savepoint it began in, while the root is open, and opens a transaction from
// there. It stood under a scope that had ended: its writes committed with the root and what waited for
// that commit was dropped. On a real Postgres in-process, which keeps or destroys a savepoint itself.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { type DbClient, db, setDbClient } from './client';
import { recordingClient } from './fake';
import { pgliteClient } from './pglite';
import { sql } from './sql';
import { withTransaction } from './transaction';
import type { DbTx } from './transaction-options';

// Foreign failures handed to the subject: test input, never its verdict.
const SCOPE_FAILED = new RangeError('the savepoint failed');
const ROOT_FAILED = new RangeError('the root failed');

const PGLITE_BOOT_MS = 30_000;

describe('a transaction opened by a task that outlived its savepoint', () => {
  const client = pgliteClient();
  const notes = async (): Promise<readonly string[]> =>
    (await client.query<{ note: string }>(sql`select note from outlived order by note`)).map(
      ({ note }) => note,
    );

  beforeEach(async () => {
    setDbClient(client);
    await client.execute(sql`drop table if exists outlived`);
    await client.execute(sql`create table outlived (note text primary key)`);
  }, PGLITE_BOOT_MS);

  afterAll(async () => {
    setDbClient(undefined);
    await client.close();
  });

  /** A unit of work of its own: one row, and one effect that says the row is there for good. */
  const write = (note: string, effects: string[]): Promise<void> =>
    withTransaction(async (tx) => {
      await tx.execute(sql`insert into outlived values (${note})`);
      tx.onCommit(() => effects.push(note));
    });

  /** A savepoint that ends as told and leaves `task` behind, resumed by `resume`. */
  const leaveBehind = async (
    fails: boolean,
    task: () => Promise<void>,
  ): Promise<{ resume(): Promise<void> }> => {
    const go = Promise.withResolvers<void>();
    let late = Promise.resolve();
    await withTransaction(async () => {
      late = go.promise.then(task);
      if (fails) throw SCOPE_FAILED;
    }).catch(() => undefined);
    return {
      resume: () => {
        go.resolve();
        return late;
      },
    };
  };

  for (const fails of [true, false]) {
    const ended = fails ? 'rolled back' : 'released';

    test(`${ended}: what it writes and what waits for its commit share the root’s end`, async () => {
      const effects: string[] = [];
      await withTransaction(async () => {
        const left = await leaveBehind(fails, () => write('late', effects));
        await left.resume();
        expect(effects).toEqual([]);
      });
      expect([await notes(), effects]).toEqual([['late'], ['late']]);

      await withTransaction(async () => {
        const left = await leaveBehind(fails, () => write('undone', effects));
        await left.resume();
        throw ROOT_FAILED;
      }).catch(() => undefined);
      expect([await notes(), effects]).toEqual([['late'], ['late']]);
    });

    test(`${ended}: it takes its turn among the scopes of the one around it`, async () => {
      const effects: string[] = [];
      await withTransaction(async () => {
        const left = await leaveBehind(fails, () => write('late', effects));
        // Both are open at once, unless one waits: a savepoint released takes the later one with it.
        await Promise.all([left.resume(), write('sibling', effects), write('third', effects)]);
      });
      expect(await notes()).toEqual(['late', 'sibling', 'third']);
      expect(effects.toSorted()).toEqual(['late', 'sibling', 'third']);
    });
  }

  test('one still waiting for its turn when its scope rolled back is no exception', async () => {
    const effects: string[] = [];
    let queued = Promise.resolve();
    await withTransaction(async () => {
      await withTransaction(async () => {
        const first = withTransaction(async () => {
          throw SCOPE_FAILED;
        });
        queued = write('queued', effects);
        await first;
      }).catch(() => undefined);
      await write('fallback', effects);
      await queued;
    });
    expect(await notes()).toEqual(['fallback', 'queued']);
    expect(effects.toSorted()).toEqual(['fallback', 'queued']);
  });

  for (const fails of [true, false]) {
    test(`one still running when the root ${fails ? 'rolled back' : 'committed'} went where its rows did`, async () => {
      const said: string[] = [];
      const wrote = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      let late: Promise<unknown> = Promise.resolve();
      await withTransaction(async () => {
        late = withTransaction(async (tx) => {
          await tx.execute(sql`insert into outlived values ('written')`);
          tx.onCommit(() => said.push('kept'));
          tx.onRollback(() => said.push('undone'));
          wrote.resolve();
          await go.promise;
          tx.onCommit(() => said.push('kept, told late'));
          throw SCOPE_FAILED;
        }).catch((error: unknown) => error);
        await wrote.promise;
        if (fails) throw ROOT_FAILED;
      }).catch(() => undefined);
      go.resolve();
      expect(await late).toBe(SCOPE_FAILED);
      expect(await notes()).toEqual(fails ? [] : ['written']);
      expect(said.toSorted()).toEqual(fails ? ['undone'] : ['kept', 'kept, told late']);
    });
  }

  // The same and more on both drivers: `packages/entity/src/outlived-savepoint.test.ts`.
  test('a scope rolled back around one that still runs: what that one opens is the root’s, with its effect', async () => {
    const effects: string[] = [];
    const begun = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<void>();
    let late: Promise<unknown> = Promise.resolve();
    await withTransaction(async () => {
      await withTransaction(async () => {
        late = withTransaction(async (tx) => {
          tx.onCommit(() => effects.push('its own'));
          begun.resolve();
          await go.promise;
          await write('late', effects).finally(opened.resolve);
          await end.promise;
        }).catch((error: unknown) => error);
        await begun.promise;
        throw SCOPE_FAILED;
      }).catch(() => undefined);
      go.resolve();
      await opened.promise;
    });
    // The root has committed, and the one around the write has yet to settle.
    expect([await notes(), effects]).toEqual([['late'], ['late']]);
    end.resolve();
    expect(await late).toMatchObject({ code: 'X_DB_TRANSACTION_CLOSED' });
    expect(effects).toEqual(['late']);
  });

  // A scope that rolled back is over, as a finished root is; a released one is part of the one around it.
  for (const [ended, ends] of [
    ['rolled back', { inner: 'fails', middle: 'returns' }],
    ['released into one that rolled back', { inner: 'returns', middle: 'fails' }],
    ['released', { inner: 'returns', middle: 'returns' }],
  ] as const) {
    test(`${ended}: what is sent and registered on its handle from then on goes where its rows went`, async () => {
      const said: string[] = [];
      let handle: DbTx | undefined;
      const settle = (how: 'fails' | 'returns'): void => {
        if (how === 'fails') throw SCOPE_FAILED;
      };
      const late = async (note: string): Promise<unknown> => {
        handle?.onCommit(() => said.push(`${note}: kept`));
        handle?.onRollback(() => said.push(`${note}: undone`));
        return handle?.execute(sql`insert into outlived values (${note})`).then(
          () => 'landed',
          (error: unknown) => (isUltimateError(error) ? error.code : error),
        );
      };
      const told: unknown[] = [];
      await withTransaction(async () => {
        await withTransaction(async () => {
          await withTransaction(async (tx) => {
            handle = tx;
            settle(ends.inner);
          }).catch(() => undefined);
          settle(ends.middle);
        }).catch(() => undefined);
        told.push(await late('root open'), [...said]);
      });
      told.push(await late('root committed'));
      const isKept = ended === 'released';
      expect(told).toEqual([
        isKept ? 'landed' : 'X_DB_TRANSACTION_CLOSED',
        isKept ? [] : ['root open: undone'],
        'X_DB_TRANSACTION_CLOSED',
      ]);
      expect(await notes()).toEqual(isKept ? ['root open'] : []);
      expect(said).toEqual(
        isKept
          ? ['root open: kept', 'root committed: kept']
          : ['root open: undone', 'root committed: undone'],
      );
    });
  }

  test('a scope still running in one that rolled back: an effect told once the root committed is none', async () => {
    const said: string[] = [];
    const begun = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let late: Promise<unknown> = Promise.resolve();
    await withTransaction(async () => {
      await withTransaction(async () => {
        late = withTransaction(async (tx) => {
          begun.resolve();
          await go.promise;
          tx.onRollback(() => said.push('undone'));
          tx.onCommit(() => said.push('kept'));
        }).catch((error: unknown) => error);
        await begun.promise;
        throw SCOPE_FAILED;
      }).catch(() => undefined);
    });
    go.resolve();
    expect(await late).toMatchObject({ code: 'X_DB_TRANSACTION_CLOSED' });
    expect(said).toEqual(['undone']);
  });

  for (const around of ['a nested scope', 'the root'] as const) {
    test(`still running in ${around} that rolled back: an undo registered then runs at once, and one from before at its end`, async () => {
      const said: string[] = [];
      const begun = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      const told = Promise.withResolvers<readonly string[]>();
      const end = Promise.withResolvers<void>();
      let late: Promise<unknown> = Promise.resolve();
      const rolledBack = async (): Promise<never> => {
        late = withTransaction(async (tx) => {
          tx.onRollback(() => said.push('before'));
          begun.resolve();
          await go.promise;
          tx.onRollback(() => said.push('after'));
          told.resolve([...said]);
          await end.promise;
        }).catch((error: unknown) => error);
        await begun.promise;
        throw SCOPE_FAILED;
      };
      const isNested = around === 'a nested scope';
      await withTransaction(isNested ? () => withTransaction(rolledBack) : rolledBack).catch(
        () => undefined,
      );
      go.resolve();
      expect(await told.promise).toEqual(['after']);
      end.resolve();
      expect(await late).toMatchObject({ code: 'X_DB_TRANSACTION_CLOSED' });
      // Once each.
      expect(said).toEqual(['after', 'before']);
    });
  }

  test('the root itself rolled back: an undo registered on its handle from then on is due at once', async () => {
    const said: string[] = [];
    let handle: DbTx | undefined;
    await withTransaction(async (tx) => {
      handle = tx;
      tx.onRollback(() => said.push('in time'));
      throw ROOT_FAILED;
    }).catch(() => undefined);
    handle?.onRollback(() => said.push('late'));
    handle?.onCommit(() => said.push('kept'));
    expect(said).toEqual(['in time', 'late']);
  });

  test('its handle is the root’s own: the client and the connection are the ones in use', async () => {
    let origin: DbClient | undefined;
    await withTransaction(async () => {
      const left = await leaveBehind(true, () =>
        withTransaction(async (tx) => {
          origin = tx.origin;
          expect(db()).toBe(tx);
        }),
      );
      await left.resume();
    });
    expect(origin).toBe(client);
  });
});

test('a savepoint rolled back while the COMMIT was sent behind it has no effect to run', async () => {
  const committing = Promise.withResolvers<void>();
  const recording = recordingClient();
  const server: DbClient = {
    ...recording,
    execute: async (fragment) => {
      const done = await recording.execute(fragment);
      if (fragment.text === 'COMMIT') committing.resolve();
      // Answered, as a busy server does, only once the next statement is on the wire too.
      if (fragment.text.startsWith('ROLLBACK TO')) await committing.promise;
      return done;
    },
  };
  const said: string[] = [];
  let late: Promise<unknown> = Promise.resolve();
  await withTransaction(
    async () => {
      const failing = Promise.withResolvers<void>();
      late = withTransaction(async (tx) => {
        tx.onCommit(() => said.push('told'));
        tx.onRollback(() => said.push('undone'));
        failing.resolve();
        throw SCOPE_FAILED;
      }).catch((error: unknown) => error);
      await failing.promise;
      while (!recording.texts.some((text) => text.startsWith('ROLLBACK TO'))) await Bun.sleep(0);
    },
    { client: server },
  );
  expect(await late).toBe(SCOPE_FAILED);
  expect(recording.texts.slice(-2)).toEqual(['ROLLBACK TO SAVEPOINT x_sp_1', 'COMMIT']);
  expect(said).toEqual(['undone']);
});
