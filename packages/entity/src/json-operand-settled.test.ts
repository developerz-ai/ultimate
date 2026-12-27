// A `json()` operand is read ONCE, in one place, for every operator, every spelling of a value and
// every statement of a call: what a guard judged is what is counted and written. A key lost on the
// way is noted there at any depth, and a write that would reach more rows by it is refused.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { type Database, type Driver, database, memoryDriver } from './database';
import type { EntityError } from './errors';
import { type JudgedJson, judgedJson, resetJsonTextNotices } from './json-operand';
import { declareDocs, docs, HELD, seedDocs } from './json-operand-fixture';
import { postgresDriver } from './pg-driver';
import { planFor } from './plan';
import { clearRegistry } from './registry';

const PGLITE_BOOT_MS = 30_000;

const client = pgliteClient();

beforeAll(async () => {
  declareDocs();
  setDbClient(client);
  const migration = generateMigration({
    entities: [docs.$describe()],
    name: 'json operand settled',
    now: new Date('2026-12-27T00:00:00.000Z'),
  });
  for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

const warn = spyOn(logger, 'warn').mockImplementation(() => {});

afterEach(() => {
  resetJsonTextNotices();
  warn.mockClear();
});

afterAll(() => warn.mockRestore());

type JsonOp = 'eq' | 'neq' | 'in' | 'contains' | 'contained-by';
const OPS: readonly JsonOp[] = ['eq', 'neq', 'in', 'contains', 'contained-by'];

/** A function is an object too, and `JSON.stringify` asks its `toJSON` as it asks any other's. */
const callable = (says: () => unknown) => Object.assign(() => 0, { toJSON: says });

const drivers: readonly (readonly [string, () => Driver])[] = [
  ['memory', () => memoryDriver()],
  ['postgres (embedded)', () => postgresDriver()],
];

describe.each(drivers)(
  'a json() operand is settled before anything is asked, on %s',
  (_n, open) => {
    let driver: Driver;
    let db: Database<{ docs: typeof docs }>;

    beforeAll(async () => {
      await client.execute(raw('truncate "json_operand_docs"'));
      driver = open();
      db = database({ docs }, { driver });
      await seedDocs(db);
    });

    const every = HELD.map(([label]) => label).sort();
    const labels = async (op: JsonOp, value: unknown) =>
      (await db.docs.andWhere('data', op, value).all()).map((row) => row.label).sort();
    const codeOf = (work: Promise<unknown>) =>
      work.then(
        () => 'resolved',
        (error: unknown) => (error as EntityError).code,
      );

    /** The writes a filter may bound: at the top, in a group, past a hop. */
    const chainsOf = (op: 'contains' | 'neq', value: unknown) => [
      db.docs.andWhere('data', op, value),
      db.docs.andWhereNode({
        or: [
          { column: 'label', op: 'eq', value: 'nobody' },
          { column: 'data', op, value },
        ],
      }),
      db.docs.andWhereNode({
        via: { column: 'data', entity: 'json_operand_docs', target: 'data' },
        where: [{ column: 'data', op, value }],
      }),
    ];

    /** How many rows a delete reached, taken back. */
    const deleted = async (chain: { deleteAll(): Promise<number> }): Promise<number> => {
      const undo = new RangeError('undone by the test');
      let reached = -1;
      await driver
        .transactor()
        .run(async () => {
          reached = await chain.deleteAll();
          throw undo;
        })
        .catch((error: unknown) => {
          if (error !== undo) throw error;
        });
      return reached;
    };

    const none = { kind: undefined, tag: undefined };
    const far = { b: { y: [1, { p: 0.1 }] } };
    const some: readonly (readonly [string, unknown, unknown])[] = [
      ['one key of two', { a: 1, tag: undefined }, { a: 1 }],
      ['one key of two in an object inside', { b: { ...far.b, gone: undefined } }, far],
      ['one key of two inside of a list', { b: { y: [1, { p: 0.1, gone: undefined }] } }, far],
      ['one key of two, by a toJSON', { toJSON: () => ({ a: 1, tag: undefined }) }, { a: 1 }],
      ['one key of two, by a function`s', callable(() => ({ a: 1, tag: undefined })), { a: 1 }],
    ];
    const emptied: readonly (readonly [string, unknown, unknown, string])[] = [
      ['the one key', { tag: undefined }, {}, 'the operand'],
      ['every key', none, {}, 'the operand'],
      ['every key, by a toJSON', { toJSON: () => none }, {}, 'the operand'],
      ['every key, by a function`s', callable(() => none), {}, 'the operand'],
      ['every key of an object inside', { b: none }, { b: {} }, 'b in the operand'],
      [
        'every key of one beside a key that stands',
        { a: null, b: none },
        { a: null, b: {} },
        'b in the operand',
      ],
      ['every key of an item', [1, none], [1, {}], '[1] in the operand'],
      [
        'every key of one far inside',
        { b: { y: [1, { toJSON: () => none }] } },
        { b: { y: [1, {}] } },
        'b.y[1] in the operand',
      ],
      [
        'every key of one after another object',
        { b: { y: [1] }, c: none },
        { b: { y: [1] }, c: {} },
        'c in the operand',
      ],
      // A key may be somebody's address: one that is no name is not repeated.
      [
        'every key of one under a key that is data',
        { 'a@b.c': none },
        { 'a@b.c': {} },
        '[…] in the operand',
      ],
    ];

    test.each([...some, ...emptied.map(([name, value, left]) => [name, value, left] as const)])(
      'a read leaves out %s that is undefined, and says so once',
      async (_case, value, left) => {
        for (const op of OPS) {
          const [given, plain] = op === 'in' ? [[value], [left]] : [value, left];
          expect([op, await labels(op, given)]).toEqual([op, await labels(op, plain)]);
        }
        expect(warn.mock.calls.map(([event]) => event)).toEqual(['entity.json.unset_key']);
      },
    );

    test.each(some)(
      'a write goes on without %s that is undefined, and says so once',
      async (_case, value, left) => {
        for (const op of ['contains', 'neq'] as const) {
          resetJsonTextNotices();
          warn.mockClear();
          const plain = chainsOf(op, left);
          for (const [at, chain] of chainsOf(op, value).entries()) {
            const wanted = (await plain[at]?.count()) ?? -1;
            expect(wanted).toBeGreaterThan(0);
            expect([op, at, await deleted(chain)]).toEqual([op, at, wanted]);
            expect([op, at, await chain.updateAll({ note: null })]).toEqual([op, at, wanted]);
          }
          expect(warn.mock.calls.map(([event]) => event)).toEqual(['entity.json.unset_key']);
        }
      },
    );

    test.each(emptied)(
      'a write that lost %s is refused, and says which object lost all it had',
      async (_case, value, _left, named) => {
        for (const op of ['contains', 'neq'] as const) {
          for (const chain of chainsOf(op, value)) {
            for (const write of [
              () => chain.deleteAll(),
              () => chain.updateAll({ label: 'lost' }),
            ]) {
              const refusal = (await write().catch((error: unknown) => error)) as EntityError;
              expect(refusal.code).toBe('X_WRITE_UNFILTERED');
              expect(refusal.cause).toContain(
                ` every key of ${named} of ${op} on data is undefined`,
              );
              expect(refusal.cause).not.toContain('a@b.c');
            }
          }
        }
        expect((await db.docs.all()).map((row) => row.label).sort()).toEqual(every);
      },
    );

    test('an empty object somebody wrote is meant, at any depth: every write goes on, and nothing is said', async () => {
      for (const written of [{}, { b: {} }, { a: null, b: {} }, { b: { y: [1, {}] } }]) {
        for (const op of ['contains', 'neq'] as const) {
          const wanted = await db.docs.andWhere('data', op, written).count();
          expect(wanted).toBeGreaterThan(0);
          for (const chain of chainsOf(op, written)) expect(await deleted(chain)).toBe(wanted);
        }
      }
      expect(warn).not.toHaveBeenCalled();
    });

    test('a write by eq, in or contained-by finds no more rows by a key that is left out', async () => {
      const at = db.docs.where({ label: 'nobody' });
      expect(await at.andWhere('data', 'eq', none).deleteAll()).toBe(0);
      expect(await at.andWhere('data', 'in', [none]).deleteAll()).toBe(0);
      expect(await at.andWhere('data', 'contained-by', none).deleteAll()).toBe(0);
    });

    /** Answers `first` once, and then another value each time, as a counter or a clock would. */
    const turning = (first: unknown, shape: 'object' | 'function') => {
      const asked = { times: 0 };
      const toJSON = () => {
        asked.times += 1;
        return asked.times === 1 ? first : { other: asked.times };
      };
      return { asked, value: shape === 'object' ? { toJSON } : callable(toJSON) };
    };

    test.each(['object', 'function'] as const)(
      'the toJSON of an %s is asked once, for all the statements of a call',
      async (shape) => {
        const at = () => db.docs.where({ label: 'object' });
        for (const op of OPS) {
          const calls: readonly (readonly [
            string,
            (value: unknown) => Promise<unknown> | undefined,
          ])[] = [
            ['all', (value) => at().andWhere('data', op, value).all()],
            ['count', (value) => at().andWhere('data', op, value).count()],
            ['countBy', (value) => at().andWhere('data', op, value).countBy('label')],
            ['countBy filter', (value) => at().countBy('label', { where: [['data', op, value]] })],
            [
              'latestBy',
              (value) => at().andWhere('data', op, value).latestBy('label', { order: 'id' }),
            ],
            [
              'updateAll',
              (value) => at().andWhere('data', op, value).updateAll({ label: 'object' }),
            ],
            [
              'updateWhereReturning',
              (value) =>
                driver
                  .repo(docs)
                  .updateWhereReturning?.(
                    { label: 'object' },
                    { label: 'object' },
                    { where: [{ column: 'data', op, value }] },
                  ),
            ],
            [
              'deleteAll',
              (value) => db.docs.where({ label: 'nobody' }).andWhere('data', op, value).deleteAll(),
            ],
          ];
          for (const [name, call] of calls) {
            const { asked, value } = turning({ a: 1 }, shape);
            await call(op === 'in' ? [value, 'nobody'] : value);
            expect([op, name, asked.times]).toEqual([op, name, 1]);
          }
        }
      },
    );

    test('every batch of one iteration asks for the same value', async () => {
      const { asked, value } = turning({ a: 'nobody' }, 'object');
      const found: string[] = [];
      for await (const rows of db.docs.andWhere('data', 'neq', value).inBatches(5)) {
        found.push(...rows.map((row) => row.label));
      }
      expect(found.sort()).toEqual(every);
      expect(asked.times).toBe(1);
    });

    test('a date whose own toJSON answers null is null, and an invalid one is refused', async () => {
      const told = Object.assign(new Date(0), { toJSON: () => null });
      class Blank extends Date {
        override toJSON(): string {
          return null as unknown as string;
        }
      }
      for (const date of [told, new Blank(0), new Blank(Number.NaN)]) {
        expect(await labels('contained-by', date)).toEqual(['null']);
        expect(await labels('eq', date)).toEqual(['null']);
        expect(await labels('in', [date, 'draft'])).toEqual(['null', 'text']);
        expect(await labels('contains', { a: date })).toEqual(['deep']);
      }
      for (const op of OPS) {
        for (const none of [new Date(Number.NaN), { a: new Date(Number.NaN) }]) {
          const asked = labels(op, op === 'in' ? [none] : none);
          expect([op, await codeOf(asked)]).toEqual([op, 'X_INVARIANT_VIOLATED']);
        }
      }
    });
  },
);

test('a store of its own is handed the value and no object that is asked again', () => {
  const at = new Date('2026-12-27T00:00:00.000Z');
  const where = (value: unknown, op: JsonOp = 'contains') =>
    planFor(docs, { where: [{ column: 'data', op, value }] }).where[0]?.value;
  expect(where({ at, n: Object(1) })).toEqual({ at: '2026-12-27T00:00:00.000Z', n: 1 });
  expect(where(callable(() => [1]))).toEqual([1]);
  expect(where([{ toJSON: () => 5 }, null, 'draft'], 'in')).toEqual([5, null, 'draft']);
  // Read again by a driver of ours, it is the text it was judged by, and is not written once more.
  const planned = where({ a: 1 });
  const again = () => judgedJson(planned, { unset: false });
  expect(again()?.text).toBe('{"a":1}');
  expect(again()).toBe(again() as JudgedJson);
  // By itself either is another question: JSON text, and SQL NULL.
  for (const says of ['5', null]) {
    expect(JSON.stringify(where({ toJSON: () => says }, 'eq'))).toBe(JSON.stringify(says));
    expect(where({ toJSON: () => says }, 'eq')).not.toBe(says);
  }
});
