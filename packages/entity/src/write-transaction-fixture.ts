// A write that takes a transaction of its own to be whole, sent by a task that outlived the scope it
// began in. One set of scenarios for memory, PGlite and a server: `write-transaction{,.live}.test.ts`.

import { beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { MAX_BIND_PARAMETERS } from './bulk-write';
import { text } from './columns';
import { entity } from './entity';
import { invariant } from './invariants';
import { MAX_ROWS_PER_COPY } from './pg-copy';
import type { Repo, Transactor } from './repo';

interface Note {
  readonly id: string;
  readonly body: string;
}

const isShort = (body: unknown): boolean => typeof body === 'string' && body.length < 20;

/** One statement holds any write of it, up to the bind count. */
export const wide = entity('wt_wide', { columns: { id: text().primaryKey(), body: text() } });
/** Every row of it is judged by the app once stored, so each write of it has its transaction. */
export const judged = entity('wt_judged', {
  columns: { id: text().primaryKey(), body: text() },
  invariants: (c) => [invariant('body_short', c.satisfies(isShort, ['body']))],
});

interface Repos {
  readonly wide: Repo<Note>;
  readonly judged: Repo<Note>;
}

export interface WriteTransactionRig extends Repos {
  readonly transactor: Transactor;
  /** Both tables empty. */
  clear(): Promise<unknown>;
}

const CLOSED = 'X_DB_TRANSACTION_CLOSED';
/** What no statement carries: two columns a row. */
const TOO_WIDE = Math.floor(MAX_BIND_PARAMETERS / 2) + 1;

const many = (count: number): readonly Note[] =>
  Array.from({ length: count }, (_, at) => ({ id: `late-${at}`, body: 'late' }));

/** Tens of thousands of rows through an embedded server, on a machine that does other work too. */
const WIDE_MS = 30_000;

class Failed extends RangeError {}

const answerOf = (error: unknown): string =>
  isUltimateError(error) ? error.code : `threw ${String(error)}`;

const LATE = { id: 'row', patch: { body: 'late' } } as const;

/** Each write that opens a transaction; every one of them would change the row `row`, or add one. */
const WRITES: Readonly<Record<string, (repos: Repos) => Promise<unknown>>> = {
  'insertAll past the bind count': ({ wide: on }) => on.insertAll(many(TOO_WIDE)),
  'insertAllCount past the bind count': async ({ wide: on }) => on.insertAllCount?.(many(TOO_WIDE)),
  'copyAll past one copy': async ({ wide: on }) => on.copyAll?.(many(MAX_ROWS_PER_COPY + 1)),
  'updateMany past the bind count': async ({ wide: on }) =>
    on.updateMany?.([LATE, ...many(TOO_WIDE).map(({ id, body }) => ({ id, patch: { body } }))]),
  'updateWhereReturning of a filter': async ({ wide: on }) =>
    on.updateWhereReturning?.({ body: 'before' }, { body: 'late' }),
  'update under a rule of the app': ({ judged: on }) => on.update('row', { body: 'late' }),
  'upsertAll under a rule of the app': ({ judged: on }) =>
    on.upsertAll([{ id: 'row', body: 'late' }], { onConflict: ['id'] }),
  'updateMany under a rule of the app': async ({ judged: on }) => on.updateMany?.([LATE]),
};

export function writesOfAnEndedScope(label: string, rigOf: () => WriteTransactionRig): void {
  describe(`${label}: a write with a transaction of its own, sent by a task its scope left behind`, () => {
    let rig: WriteTransactionRig;

    beforeEach(async () => {
      rig = rigOf();
      await rig.clear();
      for (const repo of [rig.wide, rig.judged]) await repo.insert({ id: 'row', body: 'before' });
    });

    /** How many rows each table has, and what the one that was there says. */
    const stored = async (): Promise<unknown> => ({
      rows: [await rig.wide.count(), await rig.judged.count()],
      said: [(await rig.wide.findById('row'))?.body, (await rig.judged.findById('row'))?.body],
    });
    const UNTOUCHED = { rows: [1, 1], said: ['before', 'before'] };

    /** `send` by that task, once the nested scope it began in has ended. The root commits. */
    const leftBehind = async (fails: boolean, send: () => Promise<unknown>): Promise<string> => {
      const { transactor } = rig;
      const go = Promise.withResolvers<void>();
      let late: Promise<string> = Promise.resolve('never sent');
      return transactor.run(async () => {
        await transactor
          .run(async () => {
            late = go.promise.then(send).then(() => 'wrote', answerOf);
            if (fails) throw new Failed();
          })
          .catch(() => undefined);
        go.resolve();
        return late;
      });
    };

    for (const [what, send] of Object.entries(WRITES)) {
      test(
        `${label}: ${what}, of a scope that rolled back, is refused and the root keeps none of it`,
        async () => {
          expect(await leftBehind(true, () => send(rig))).toBe(CLOSED);
          expect(await stored()).toEqual(UNTOUCHED);
        },
        WIDE_MS,
      );
    }

    test(
      `${label}: of a scope that was released it is the root's, as a single statement is`,
      async () => {
        expect(await leftBehind(false, () => rig.wide.insertAll(many(TOO_WIDE)))).toBe('wrote');
        expect(await stored()).toEqual({ ...UNTOUCHED, rows: [TOO_WIDE + 1, 1] });
      },
      WIDE_MS,
    );

    test(`${label}: a transaction the task opens itself is a unit of its own, and lands`, async () => {
      const own = () => rig.transactor.run(() => rig.judged.update('row', { body: 'late' }));
      expect(await leftBehind(true, own)).toBe('wrote');
      expect(await stored()).toEqual({ ...UNTOUCHED, said: ['before', 'late'] });
    });

    // On a server it waits for the sibling, so its scope is over when its savepoint is taken.
    test(`${label}: one still waiting for a sibling's turn when its scope rolled back leaves no row`, async () => {
      const { transactor } = rig;
      const holding = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      let sibling: Promise<unknown> = Promise.resolve();
      let late: Promise<unknown> = Promise.resolve();
      await transactor.run(async () => {
        await transactor
          .run(async () => {
            sibling = transactor
              .run(async () => {
                holding.resolve();
                await go.promise;
              })
              .catch(() => undefined);
            await holding.promise;
            late = rig.judged.update('row', { body: 'late' }).catch(() => undefined);
            await Bun.sleep(0);
            throw new Failed();
          })
          .catch(() => undefined);
        go.resolve();
        await Promise.all([sibling, late]);
      });
      expect(await stored()).toEqual(UNTOUCHED);
    });
  });
}
