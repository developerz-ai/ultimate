// A task that outlives the savepoint it began in, while the root is open, and opens a transaction from
// there. It stood under a scope that had ended: its writes committed with the root and what waited for
// that commit was dropped. On a real Postgres in-process, which keeps or destroys a savepoint itself.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { type DbClient, db, setDbClient } from './client';
import { pgliteClient } from './pglite';
import { sql } from './sql';
import { withTransaction } from './transaction';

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
