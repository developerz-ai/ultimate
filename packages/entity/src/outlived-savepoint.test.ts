// One script on both transactors: a nested transaction still running when one around it ended, and what
// it writes, opens and answers from then on. Every row a script writes has an effect of its own name, so
// a row that is kept and an effect that is not are a red test, whichever driver says it.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError, subscribe } from '@ultimat3/core';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { text } from './columns';
import { entity } from './entity';
import {
  MEMORY_PARITY,
  type MemoryParity,
  resetMemoryParityWarnings,
  setMemoryParity,
} from './memory-parity';
import { memoryRepo, memoryTransactor } from './memory-repo';
import { postgresRepo } from './pg-driver';
import { postgresTransactor } from './pg-transactor';
import { clearRegistry } from './registry';
import type { Repo, RepoOptions, Transactor, Tx } from './repo';

const PGLITE_BOOT_MS = 30_000;
const notes = entity('os_notes', { columns: { id: text().primaryKey(), body: text() } });
const CLOSED = 'X_DB_TRANSACTION_CLOSED';
const ABORTED = 'X_DB_TRANSACTION_ABORTED';

class Failed extends RangeError {}

interface Driver {
  readonly transactor: Transactor;
  readonly repo: Repo<{ id: string; body: string }>;
}

/**
 * A transaction stepped from outside its body, so that a script is the order things happen in. The steps
 * are a task the body leaves behind, so they go on once it has ended.
 */
interface Scope {
  /** `work` as that task: under this transaction, whatever became of it and of the ones around it. */
  within<T>(work: () => Promise<T>): Promise<T>;
  /** An effect with no row, which no commit may run where this transaction is gone. */
  tell(id: string): Promise<void>;
  /** A row, its effect and its undo, all three on this transaction. Answers `wrote` or a refusal's code. */
  write(id: string): Promise<string>;
  /** The row `id` with another body: what undoes it has to run in the order written, last first. */
  change(id: string, body: string): Promise<string>;
  open(): Promise<Scope>;
  /** One that holds the row `id` and writes through the `tx` a lock hands its callback. */
  lock(id: string): Promise<Scope>;
  /** Its body returns, or throws. Answers `ended`, `failed` or a refusal's code. */
  end(how?: 'fails'): Promise<string>;
}

const answerOf = (error: unknown): string =>
  error instanceof Failed
    ? 'failed'
    : isUltimateError(error)
      ? error.code
      : `threw ${String(error)}`;

/** What a script leaves behind: the rows, the rows whose effects ran, the rows whose undos ran. */
class Play {
  readonly wrote: string[] = [];
  readonly said: string[] = [];
  readonly undone: string[] = [];
  constructor(readonly driver: Driver) {}

  readonly rows = async (): Promise<readonly string[]> =>
    (await this.driver.repo.findMany({})).rows
      .map(({ id, body }) => (body === '' ? id : `${id}: ${body}`))
      .sort();

  readonly open = (): Promise<Scope> =>
    this.begin((body) => this.driver.transactor.run((tx) => body(tx, {})));

  private readonly lock = (id: string): Promise<Scope> =>
    this.begin(async (body) => this.driver.repo.lock?.(id, (_row, tx) => body(tx, { tx })));

  private async begin(
    run: (body: (tx: Tx, options: RepoOptions) => Promise<void>) => Promise<void>,
  ): Promise<Scope> {
    const begun = Promise.withResolvers<{ tx: Tx; options: RepoOptions }>();
    const over = Promise.withResolvers<void>();
    let next = Promise.withResolvers<() => Promise<unknown>>();
    const steps = async (): Promise<never> => {
      for (;;) {
        const step = await next.promise;
        next = Promise.withResolvers();
        await step();
      }
    };
    const ended = run((handed, named) => {
      begun.resolve({ tx: handed, options: named });
      void steps();
      return over.promise;
    }).then(() => 'ended', answerOf);
    const began = await Promise.race([begun.promise, ended]);
    if (typeof began === 'string') return expect.unreachable(`it never began: ${began}`);
    const { tx, options } = began;
    const within = <T>(work: () => Promise<T>): Promise<T> => {
      const done = Promise.withResolvers<T>();
      next.resolve(() => work().then(done.resolve, done.reject));
      return done.promise;
    };
    return {
      within,
      open: () => within(this.open),
      lock: (id) => within(() => this.lock(id)),
      tell: (id) => within(async () => tx.onCommit?.(() => this.said.push(id))),
      write: (id) =>
        within(async () => {
          await this.driver.repo.insert({ id, body: '' }, options);
          this.wrote.push(id);
          tx.onCommit?.(() => this.said.push(id));
          tx.onRollback(() => this.undone.push(id));
        }).then(() => 'wrote', answerOf),
      change: (id, body) =>
        within(() => this.driver.repo.update(id, { body }, options)).then(
          () => 'changed',
          answerOf,
        ),
      end: (how) => {
        if (how === undefined) over.resolve();
        else over.reject(new Failed(how));
        return ended;
      },
    };
  }
}

type Script = (play: Play) => Promise<unknown>;

describe('a nested transaction that outlives one around it', () => {
  const client = pgliteClient();
  let before: MemoryParity;
  const drivers = (): Readonly<Record<'memory' | 'postgres', Driver>> => ({
    memory: { transactor: memoryTransactor(), repo: memoryRepo(notes) },
    postgres: { transactor: postgresTransactor(), repo: postgresRepo(notes) },
  });

  beforeAll(async () => {
    setDbClient(client);
    const { up } = generateMigration({ entities: [notes.$describe()], name: 'outlived' });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  }, PGLITE_BOOT_MS);
  beforeEach(async () => {
    before = setMemoryParity('strict');
    await client.execute(raw('truncate os_notes'));
  });
  afterEach(() => {
    setMemoryParity(before);
  });
  afterAll(async () => {
    setDbClient(undefined);
    await client.close();
  });

  /** The script on both: what it was told on the way, and the rows it left. */
  const bothAnswer = async (
    script: Script,
    expected: { readonly told: unknown; readonly rows: readonly string[] },
  ): Promise<void> => {
    for (const [name, driver] of Object.entries(drivers())) {
      const play = new Play(driver);
      const told = await script(play);
      const rows = await play.rows();
      expect({ name, told, rows }).toEqual({ name, ...expected });
      // A row kept is a row told of, and one that is gone was undone, in both of them.
      const kept = play.wrote.filter((id) => rows.some((row) => row.split(':')[0] === id));
      expect({ name, said: play.said.toSorted() }).toEqual({ name, said: kept.toSorted() });
      expect({ name, undone: play.undone.toSorted() }).toEqual({
        name,
        undone: play.wrote.filter((id) => !kept.includes(id)).toSorted(),
      });
    }
  };

  /** The root, one in it that will end first, and one in that. */
  const three = async (play: Play) => {
    const root = await play.open();
    const outer = await root.open();
    return { root, outer, inner: await outer.open() };
  };

  test('the one around it rolled back: what it opens next is the root’s, its effect as well', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const told = [await outer.end('fails')];
        const late = await inner.open();
        told.push(await late.write('late'), await late.end(), await root.end());
        return [...told, await inner.end()];
      },
      { told: ['failed', 'wrote', 'ended', 'ended', CLOSED], rows: ['late'] },
    ));

  test('two levels down, and the one around both rolled back: the same', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const innermost = await inner.open();
        const told = [await innermost.write('gone'), await outer.end('fails')];
        const late = await innermost.open();
        told.push(await late.write('late'), await late.end());
        // Each ends as the savepoint it was: gone, and the root none the worse for it.
        told.push(await innermost.end(), await inner.end());
        return [...told, await root.write('root'), await root.end()];
      },
      {
        told: ['wrote', 'failed', 'wrote', 'ended', CLOSED, CLOSED, 'wrote', 'ended'],
        rows: ['late', 'root'],
      },
    ));

  for (const first of ['it', 'the root'] as const) {
    test(`the one around it rolled back: what it wrote went along, and ${first} ends first`, () =>
      bothAnswer(
        async (play) => {
          const { root, outer, inner } = await three(play);
          const told: unknown[] = [await inner.write('gone'), await outer.end('fails')];
          // At once, not when the one that wrote it ends.
          told.push(await root.within(play.rows));
          // Half a unit of work is none: the rest of it is refused.
          told.push(await inner.write('half'), await root.write('root'));
          const ends = first === 'it' ? [inner, root] : [root, inner];
          for (const scope of ends) told.push(await scope.end());
          return told;
        },
        {
          told: [
            ...['wrote', 'failed', [], CLOSED, 'wrote'],
            ...(first === 'it' ? [CLOSED, 'ended'] : ['ended', CLOSED]),
          ],
          rows: ['root'],
        },
      ));
  }

  test('itself rolled back: its handle writes no more, and no commit runs what it is told', () =>
    bothAnswer(
      async (play) => {
        const root = await play.open();
        const inner = await root.open();
        const told = [await inner.write('gone'), await inner.end('fails')];
        told.push(await inner.write('half'), await root.write('root'));
        await inner.tell('before the root ended');
        told.push(await root.end());
        await inner.tell('after');
        return [...told, await inner.write('later')];
      },
      { told: ['wrote', 'failed', CLOSED, 'wrote', 'ended', CLOSED], rows: ['root'] },
    ));

  test('itself released: what its handle writes next is the scope’s around it, and goes with that one', () =>
    bothAnswer(
      async (play) => {
        const root = await play.open();
        const outer = await root.open();
        const inner = await outer.open();
        const told = [await inner.end(), await inner.write('outer’s'), await outer.end('fails')];
        told.push(await inner.write('half'));
        const sibling = await root.open();
        told.push(await sibling.end(), await sibling.write('root’s'), await root.end());
        await inner.tell('after');
        return told;
      },
      {
        told: ['ended', 'wrote', 'failed', CLOSED, 'ended', 'wrote', 'ended'],
        rows: ['root’s'],
      },
    ));

  test('still running in one that rolled back: an effect it is told once the root committed is none', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const told = [await outer.end('fails'), await root.end()];
        await inner.tell('after');
        return [...told, await inner.end()];
      },
      { told: ['failed', 'ended', CLOSED], rows: [] },
    ));

  test('the one around it was released: it is the root’s, and both commit', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const told = [await inner.write('before'), await outer.end(), await inner.write('after')];
        return [...told, await inner.end(), await root.write('root'), await root.end()];
      },
      {
        told: ['wrote', 'ended', 'wrote', 'ended', 'wrote', 'ended'],
        rows: ['after', 'before', 'root'],
      },
    ));

  test('the one around it was released and the root committed: its rows are kept, and told of', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const told = [await inner.write('kept'), await outer.end(), await root.end()];
        return [...told, await inner.write('late'), await inner.end()];
      },
      { told: ['wrote', 'ended', 'ended', CLOSED, CLOSED], rows: ['kept'] },
    ));

  test('the root committed around two that still run: both keep their rows', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const told = [await outer.write('outer'), await inner.write('inner'), await root.end()];
        return [...told, await outer.end('fails'), await inner.end('fails')];
      },
      { told: ['wrote', 'wrote', 'ended', 'failed', 'failed'], rows: ['inner', 'outer'] },
    ));

  for (const via of ['a nested one', 'a lock'] as const) {
    test(`the one around it was released, then ${via} fails: no savepoint is left, so the root may not commit`, () =>
      bothAnswer(
        async (play) => {
          const root = await play.open();
          const told = [await root.write('row')];
          const outer = await root.open();
          const inner = await (via === 'a lock' ? outer.lock('row') : outer.open());
          told.push(await inner.write('gone'), await outer.end(), await inner.end('fails'));
          return [...told, await root.end()];
        },
        { told: ['wrote', 'wrote', 'ended', 'failed', ABORTED], rows: [] },
      ));
  }

  test('by default the memory driver undoes that one alone, and says once what Postgres refuses', async () => {
    setMemoryParity('warn');
    resetMemoryParityWarnings();
    const said: unknown[] = [];
    const stop = subscribe('log.record', ({ payload }) => {
      if (payload.message === MEMORY_PARITY) said.push(payload.fields['code']);
    });
    try {
      for (const id of ['first', 'second']) {
        const play = new Play(drivers().memory);
        const { root, outer, inner } = await three(play);
        await inner.write('gone');
        await outer.end();
        await inner.end('fails');
        await root.write(id);
        expect([await root.end(), await play.rows()]).toEqual(['ended', [id]]);
      }
      expect(said).toEqual([ABORTED]);
    } finally {
      stop();
    }
  });

  test('and the rollback of another savepoint in the root does not change that', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const told = [await inner.write('gone'), await outer.end()];
        const sibling = await root.open();
        told.push(await inner.end('fails'), await sibling.end('fails'));
        return [...told, await root.end()];
      },
      { told: ['wrote', 'ended', 'failed', 'failed', ABORTED], rows: [] },
    ));

  test('released into one that rolls back later, it goes with that one', () =>
    bothAnswer(
      async (play) => {
        const root = await play.open();
        const middle = await root.open();
        const outer = await middle.open();
        const inner = await outer.open();
        const told: unknown[] = [await inner.write('gone'), await outer.end()];
        told.push(await middle.end('fails'), await root.within(play.rows));
        return [...told, await inner.write('half'), await inner.end(), await root.end()];
      },
      { told: ['wrote', 'ended', 'failed', [], CLOSED, CLOSED, 'ended'], rows: [] },
    ));

  test('a row both of them changed is put back in the order it was written', () =>
    bothAnswer(
      async (play) => {
        const root = await play.open();
        const told: unknown[] = [await root.write('row')];
        const outer = await root.open();
        const inner = await outer.open();
        told.push(await outer.change('row', 'one'));
        told.push(await inner.change('row', 'two'), await outer.change('row', 'three'));
        told.push(await outer.end('fails'), await root.within(play.rows));
        return [...told, await inner.end(), await root.end()];
      },
      {
        told: ['wrote', 'changed', 'changed', 'changed', 'failed', ['row'], CLOSED, 'ended'],
        rows: ['row'],
      },
    ));

  // What undoes the later write holds the earlier one's value, and the earlier one is undone by then.
  for (const [first, isReleased] of [
    ['one in a released scope', true],
    ['one in the root', false],
  ] as const) {
    for (const commits of isReleased ? [false, true] : [false]) {
      test(`a row changed by ${first}, then by the root: that one fails, the root ${commits ? 'may not commit' : 'fails too'}, and the row is as before`, () =>
        bothAnswer(
          async (play) => {
            await play.driver.repo.insert({ id: 'row', body: 'before' });
            const root = await play.open();
            const outer = isReleased ? await root.open() : root;
            const inner = await outer.open();
            const told = [await inner.change('row', 'inner')];
            if (isReleased) told.push(await outer.end());
            told.push(await root.change('row', 'root'), await inner.end('fails'));
            return [...told, await root.end(commits ? undefined : 'fails')];
          },
          {
            told: [
              ...['changed', ...(isReleased ? ['ended'] : []), 'changed', 'failed'],
              commits ? ABORTED : 'failed',
            ],
            rows: ['row: before'],
          },
        ));
    }
  }

  test('and by default the memory driver leaves no write of it behind either', async () => {
    setMemoryParity('warn');
    const play = new Play(drivers().memory);
    await play.driver.repo.insert({ id: 'row', body: 'before' });
    const { root, outer, inner } = await three(play);
    await inner.change('row', 'inner');
    await outer.end();
    await root.change('row', 'root');
    // Told once, though its row is put back twice.
    await inner.write('gone');
    await root.write('also gone');
    await inner.end('fails');
    await root.end('fails');
    expect([await play.rows(), play.undone]).toEqual([['row: before'], ['gone', 'also gone']]);
  });

  test('a lock whose callback still runs: what it wrote goes too, and the row is free', () =>
    bothAnswer(
      async (play) => {
        const root = await play.open();
        const told: unknown[] = [await root.write('row')];
        const outer = await root.open();
        const holder = await outer.lock('row');
        told.push(await holder.change('row', 'held'), await holder.write('gone'));
        told.push(await outer.end('fails'), await root.within(play.rows));
        told.push(await holder.change('row', 'half'), await root.change('row', 'free'));
        const late = await holder.lock('row');
        told.push(await late.write('late'), await late.end());
        return [...told, await holder.end(), await root.end()];
      },
      {
        told: [
          ...['wrote', 'changed', 'wrote', 'failed', ['row'], CLOSED, 'changed'],
          ...['wrote', 'ended', CLOSED, 'ended'],
        ],
        rows: ['late', 'row: free'],
      },
    ));

  test('the root rolled back: the rows are gone before the one that wrote them ends', () =>
    bothAnswer(
      async (play) => {
        const { root, outer, inner } = await three(play);
        const told: unknown[] = [await inner.write('gone'), await root.end('fails')];
        return [...told, await play.rows(), await inner.end(), await outer.end()];
      },
      { told: ['wrote', 'failed', [], CLOSED, CLOSED], rows: [] },
    ));
});

afterAll(() => {
  clearRegistry();
});
