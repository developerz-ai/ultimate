// Single responsibility: a memory transaction ends, as a Postgres one does. A write that outlives it
// is refused with the code a straggler on a finished `withTransaction` meets, an effect registered
// after COMMIT runs at once and one after ROLLBACK never, and a savepoint's effects wait for the root.
import { afterAll, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { text } from './columns';
import { entity } from './entity';
import { outsideMemoryJournal } from './memory-journal';
import { memoryRepo, memoryTransactor } from './memory-repo';
import { clearRegistry } from './registry';
import type { Tx } from './repo';

afterAll(() => {
  clearRegistry();
});

const notes = entity('mt_notes', { columns: { id: text().primaryKey(), body: text() } });

class Rollback extends TypeError {}

const ids = async (repo: ReturnType<typeof memoryRepo<{ id: string; body: string }>>) =>
  (await repo.findMany({})).rows.map((row) => `${row.id}:${row.body}`).sort();

const codeOf = (error: unknown): string | undefined =>
  isUltimateError(error) ? error.code : undefined;

/** `Tx.onCommit` is optional on the contract; the memory transactor always carries it. */
const afterCommit = (tx: Tx, effect: () => void): void => {
  if (tx.onCommit === undefined) expect.unreachable('a memory Tx with no onCommit');
  tx.onCommit(effect);
};

describe('a write that outlives its memory transaction', () => {
  test('after a ROLLBACK it is refused, X_DB_TRANSACTION_CLOSED, and lands nowhere', async () => {
    const repo = memoryRepo(notes);
    const go = Promise.withResolvers<void>();
    let late: Promise<unknown> | undefined;
    await memoryTransactor()
      .run(async () => {
        // Not awaited: the straggler `setTimeout(() => repo.insert(b))` is, released below.
        late = go.promise.then(() => repo.insert({ id: 'late', body: 'x' }));
        throw new Rollback('rollback');
      })
      .catch(() => undefined);
    go.resolve();
    expect(codeOf(await late?.catch((error: unknown) => error))).toBe('X_DB_TRANSACTION_CLOSED');
    expect(await ids(repo)).toEqual([]);
  });

  test('after a COMMIT it is refused too, update and delete alike: one rule', async () => {
    const repo = memoryRepo(notes);
    await repo.insert({ id: 'kept', body: 'before' });
    const go = Promise.withResolvers<void>();
    const late: Promise<unknown>[] = [];
    await memoryTransactor().run(async () => {
      late.push(go.promise.then(() => repo.update('kept', { body: 'late' })));
      late.push(go.promise.then(() => repo.delete('kept')));
      late.push(go.promise.then(() => repo.deleteWhere({ id: 'kept' })));
      late.push(go.promise.then(() => repo.lock?.('kept', async () => undefined)));
    });
    go.resolve();
    const settled = await Promise.all(late.map((each) => each.catch((error: unknown) => error)));
    expect(settled.map(codeOf)).toEqual(Array(4).fill('X_DB_TRANSACTION_CLOSED'));
    expect(await ids(repo)).toEqual(['kept:before']);
  });

  test('a nested run opened after the root ended is refused before its work runs', async () => {
    const go = Promise.withResolvers<void>();
    let ran = false;
    let late: Promise<unknown> | undefined;
    await memoryTransactor().run(async () => {
      late = go.promise.then(() =>
        memoryTransactor().run(async () => {
          ran = true;
        }),
      );
    });
    go.resolve();
    expect(codeOf(await late?.catch((error: unknown) => error))).toBe('X_DB_TRANSACTION_CLOSED');
    expect(ran).toBe(false);
  });
});

describe('an effect registered late', () => {
  test('after COMMIT it runs at once; after ROLLBACK it never runs', async () => {
    let committed: Tx | undefined;
    let rolledBack: Tx | undefined;
    await memoryTransactor().run(async (tx) => {
      committed = tx;
    });
    await memoryTransactor()
      .run(async (tx) => {
        rolledBack = tx;
        throw new Rollback('rollback');
      })
      .catch(() => undefined);
    const ran: string[] = [];
    if (committed === undefined || rolledBack === undefined) expect.unreachable('no tx handed out');
    afterCommit(committed, () => ran.push('committed'));
    afterCommit(rolledBack, () => ran.push('rolled back'));
    expect(ran).toEqual(['committed']);
  });
});

describe('a nested memory transaction is a savepoint', () => {
  test('rolled back, no effect registered on it later runs, nor on one released inside it', async () => {
    const late: Record<string, Tx> = {};
    const scope = (name: string, fails: boolean) =>
      memoryTransactor()
        .run(async (tx) => {
          late[name] = tx;
          await memoryTransactor().run(async (inner) => {
            late[`in ${name}`] = inner;
          });
          if (fails) throw new Rollback('rollback');
        })
        .catch(() => undefined);
    const ran: string[] = [];
    const register = (when: string): void => {
      for (const [name, tx] of Object.entries(late)) {
        afterCommit(tx, () => ran.push(`${name}, ${when}`));
      }
    };
    await memoryTransactor().run(async () => {
      await scope('kept', false);
      await scope('undone', true);
      register('root open');
      expect(ran).toEqual([]);
    });
    register('root committed');
    expect(ran).toEqual([
      'kept, root open',
      'in kept, root open',
      'kept, root committed',
      'in kept, root committed',
    ]);
  });

  test('its effects wait for the root, and a root ROLLBACK drops them', async () => {
    const ran: string[] = [];
    await memoryTransactor()
      .run(async () => {
        await memoryTransactor().run(async (tx) => {
          afterCommit(tx, () => ran.push('nested'));
        });
        expect(ran).toEqual([]);
        throw new Rollback('rollback');
      })
      .catch(() => undefined);
    expect(ran).toEqual([]);
  });

  test('a root COMMIT runs them, after the root work', async () => {
    const ran: string[] = [];
    await memoryTransactor().run(async () => {
      await memoryTransactor().run(async (tx) => {
        afterCommit(tx, () => ran.push('nested'));
      });
      ran.push('root work');
    });
    expect(ran).toEqual(['root work', 'nested']);
  });

  test('a write on its handle after it released, root still open, is the root’s to undo', async () => {
    const repo = memoryRepo(notes);
    await memoryTransactor()
      .run(async () => {
        let inner: Tx | undefined;
        await memoryTransactor().run(async (tx) => {
          inner = tx;
        });
        if (inner === undefined) expect.unreachable('the nested run handed out no tx');
        await repo.insert({ id: 'via-released', body: 'x' }, { tx: inner });
        throw new Rollback('rollback');
      })
      .catch(() => undefined);
    expect(await ids(repo)).toEqual([]);
  });
});

describe('a savepoint that outlives its root', () => {
  const outlived = async (rollBack: boolean, via: 'lock' | 'nested run') => {
    const repo = memoryRepo(notes);
    await repo.insert({ id: 'r', body: 'before' });
    const wrote = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let late: Promise<unknown> | undefined;
    await memoryTransactor()
      .run(async () => {
        const body = async (tx?: Tx): Promise<void> => {
          await repo.update('r', { body: 'inside' }, tx === undefined ? {} : { tx });
          wrote.resolve();
          await go.promise;
        };
        late =
          via === 'lock'
            ? repo.lock?.('r', (_row, tx) => body(tx))
            : memoryTransactor().run(() => body());
        await wrote.promise;
        if (rollBack) throw new Rollback('rollback');
      })
      .catch(() => undefined);
    go.resolve();
    return { code: codeOf(await late?.catch((error: unknown) => error)), rows: await ids(repo) };
  };

  for (const via of ['lock', 'nested run'] as const) {
    test(`${via}: refused at its end; the rows it wrote before the root COMMITTED are kept`, async () => {
      expect(await outlived(false, via)).toEqual({
        code: 'X_DB_TRANSACTION_CLOSED',
        rows: ['r:inside'],
      });
    });

    test(`${via}: refused at its end; the rows it wrote are undone with the root’s ROLLBACK`, async () => {
      expect(await outlived(true, via)).toEqual({
        code: 'X_DB_TRANSACTION_CLOSED',
        rows: ['r:before'],
      });
    });
  }

  // The same questions to Postgres: `packages/db/src/transaction-outlived.test.ts`.
  for (const fails of [true, false]) {
    test(`its rows and its effects share the root’s ${fails ? 'ROLLBACK' : 'COMMIT'}, though its own work fails`, async () => {
      const repo = memoryRepo(notes);
      const said: string[] = [];
      const wrote = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      let late: Promise<unknown> | undefined;
      await memoryTransactor()
        .run(async () => {
          late = memoryTransactor().run(async (tx) => {
            await repo.insert({ id: 'w', body: 'x' });
            afterCommit(tx, () => said.push('kept'));
            wrote.resolve();
            await go.promise;
            afterCommit(tx, () => said.push('kept, told late'));
            throw new Rollback('the savepoint failed');
          });
          await wrote.promise;
          if (fails) throw new Rollback('rollback');
        })
        .catch(() => undefined);
      go.resolve();
      expect(await late?.catch((error: unknown) => error)).toBeInstanceOf(Rollback);
      expect(await ids(repo)).toEqual(fails ? [] : ['w:x']);
      expect(said.toSorted()).toEqual(fails ? [] : ['kept', 'kept, told late']);
    });
  }
});

describe('a task that outlives its savepoint, the root still open', () => {
  /** A savepoint that ends as told and leaves `task` behind, resumed by what this answers. */
  const leaveBehind = async (
    fails: boolean,
    task: () => Promise<unknown>,
  ): Promise<() => Promise<unknown>> => {
    const go = Promise.withResolvers<void>();
    let late: Promise<unknown> = Promise.resolve();
    await memoryTransactor()
      .run(async () => {
        late = go.promise.then(task);
        if (fails) throw new Rollback('the savepoint failed');
      })
      .catch(() => undefined);
    return () => {
      go.resolve();
      return late;
    };
  };

  for (const fails of [true, false]) {
    const ended = fails ? 'rolled back' : 'released';

    test(`${ended}: a transaction it opens is the root’s, its effects included`, async () => {
      const repo = memoryRepo(notes);
      const said: string[] = [];
      const write = () =>
        memoryTransactor().run(async (tx) => {
          await repo.insert({ id: 'late', body: 'x' });
          afterCommit(tx, () => said.push('late'));
        });
      await memoryTransactor()
        .run(async () => {
          await (await leaveBehind(fails, write))();
          throw new Rollback('rollback');
        })
        .catch(() => undefined);
      expect([await ids(repo), said]).toEqual([[], []]);
      await memoryTransactor().run(async () => {
        await (await leaveBehind(fails, write))();
        expect(said).toEqual([]);
      });
      expect([await ids(repo), said]).toEqual([['late:x'], ['late']]);
    });

    test(`${ended}: a lock it takes is let go with the root, never held for good`, async () => {
      const repo = memoryRepo(notes);
      await repo.insert({ id: 'r', body: 'x' });
      await memoryTransactor().run(async () => {
        const resume = await leaveBehind(fails, async () => {
          await repo.lock?.('r', async () => undefined);
          await repo.lockKey?.('k', async () => undefined);
          // One statement and no savepoint of its own, so it is the ended one's, as a write is.
          return repo.holdKey?.('k').then(() => 'held', codeOf);
        });
        expect(await resume()).toBe(fails ? 'X_DB_TRANSACTION_CLOSED' : 'held');
      });
      await repo.update('r', { body: 'free' });
      await repo.lockKey?.('k', async () => undefined);
      expect(await ids(repo)).toEqual(['r:free']);
    });
  }

  for (const op of ['update', 'delete'] as const) {
    test(`rolled back: its ${op} of a row another root holds is refused at once, and waits for nobody`, async () => {
      const repo = memoryRepo(notes);
      await repo.insert({ id: 'r', body: 'x' });
      const free = Promise.withResolvers<void>();
      const locked = Promise.withResolvers<void>();
      let other: Promise<unknown> = Promise.resolve();
      await memoryTransactor().run(async () => {
        const resume = await leaveBehind(true, () =>
          op === 'update' ? repo.update('r', { body: 'late' }) : repo.delete('r'),
        );
        other = outsideMemoryJournal(async () =>
          repo.lock?.('r', async () => {
            locked.resolve();
            await free.promise;
          }),
        );
        await locked.promise;
        const late = resume().catch(codeOf);
        // A refusal takes no turn of the event loop, and the row is free only after this one.
        const turn = new Promise((resolve) => setImmediate(resolve, 'it waits'));
        expect(await Promise.race([late, turn])).toBe('X_DB_TRANSACTION_CLOSED');
        free.resolve();
      });
      await other;
      expect(await ids(repo)).toEqual(['r:x']);
    });
  }

  test('rolled back while a hold of its waited: the key goes back, and the root’s commit strands nobody', async () => {
    const repo = memoryRepo(notes);
    const [asked, held, free] = [0, 1, 2].map(() => Promise.withResolvers<void>());
    const other = repo.lockKey?.('k', async () => {
      held?.resolve();
      await free?.promise;
    });
    await held?.promise;
    let waited: Promise<unknown> = Promise.resolve();
    await memoryTransactor().run(async () => {
      await memoryTransactor()
        .run(async () => {
          waited = Promise.resolve(repo.holdKey?.('k')).then(() => 'held', codeOf);
          asked?.resolve();
          throw new Rollback('the savepoint failed');
        })
        .catch(() => undefined);
      await asked?.promise;
      free?.resolve();
      expect(await waited).toBe('X_DB_TRANSACTION_CLOSED');
    });
    await other;
    expect(await repo.lockKey?.('k', async () => 'free')).toBe('free');
  });
});
