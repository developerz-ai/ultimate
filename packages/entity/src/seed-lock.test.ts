// The lock the seeds share, held by a seed in an open transaction from its first write: how often it
// is taken, and that nothing read before it was there decides a write. Two sessions that wait for
// each other are `seed.live.test.ts`'s.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  generateMigration,
  pgliteClient,
  raw,
  setDbClient,
  statementsOf,
  withTransaction,
} from '@ultimat3/db';
import { integer, text, uuid } from './columns';
import { type Driver, memoryDriver } from './database';
import { entity } from './entity';
import type { EntityError } from './errors';
import { seedLock } from './lock-key';
import { memoryLockWaiters } from './memory-lock';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import { defineSeed } from './seed';

const PGLITE_BOOT_MS = 30_000;

const plans = entity('seed_lock_plans', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    code: text({ max: 10 }),
    price: integer(),
  },
  indexes: [{ on: ['region', 'code'], unique: true }],
});

const sizes = entity('seed_lock_sizes', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    code: text({ max: 10 }),
    price: integer(),
  },
  indexes: [{ on: ['region', 'code'], unique: true }],
});

const client = pgliteClient();

beforeAll(async () => {
  setDbClient(client);
  const migration = generateMigration({
    entities: [plans.$describe(), sizes.$describe()],
    name: 'seed lock',
    now: new Date('2026-12-26T00:00:00.000Z'),
  });
  for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

beforeEach(() => client.execute(raw('truncate seed_lock_plans, seed_lock_sizes')));

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
});

afterAll(() => {
  clearRegistry();
});

describe('the seeds` lock, in a transaction', () => {
  /** What a seed of three writes did, and how often it took the lock. */
  const run = async (open: () => Driver, options: { readonly dryRun?: boolean } = {}) => {
    let held = 0;
    const calm = open();
    const driver: Driver = {
      ...calm,
      repo: (target) => {
        const repo = calm.repo(target);
        const { holdKey } = repo;
        if (holdKey === undefined) return repo;
        return {
          ...repo,
          holdKey: async (key, given) => {
            await holdKey(key, given);
            held += 1;
          },
        };
      },
    };
    const seed = defineSeed('three', async ({ upsert }) => {
      await Promise.all(
        ['a', null, 'b'].map((region) =>
          upsert(plans, { by: ['region', 'code'] }, { region, code: 'pro', price: 1 }),
        ),
      );
    });
    return { ...(await seed.run({ driver, ...options })).metrics, held };
  };

  test('is taken once, before the first write; by no run that writes nothing or has none open', async () => {
    const wrote = { inserted: 3, updated: 0, skipped: 0 };
    expect(await run(postgresDriver, { dryRun: true })).toEqual({ ...wrote, held: 1 });
    expect(await run(postgresDriver)).toEqual({ ...wrote, held: 0 });
    const kept = await withTransaction(() => run(postgresDriver));
    expect(kept).toEqual({ inserted: 0, updated: 0, skipped: 3, held: 0 });
    await client.execute(raw('truncate seed_lock_plans, seed_lock_sizes'));
    expect(await withTransaction(() => run(postgresDriver))).toEqual({ ...wrote, held: 1 });
  });

  test('is not asked of the memory driver, whose seeds take turns whole (`seed-queue.test.ts`)', async () => {
    const memory = memoryDriver();
    const wrote = { inserted: 3, updated: 0, skipped: 0 };
    expect(await run(() => memory, { dryRun: true })).toEqual({ ...wrote, held: 0 });
  });

  /** A store with locks and a transactor of its own, so no memory driver to the seeds. */
  const ownStore = (): Driver => {
    const calm = memoryDriver();
    return {
      repo: (target) => calm.repo(target),
      transactor: () => ({ run: (work) => calm.transactor().run(work) }),
    };
  };

  test('is taken for the NULL key and given back where the open transaction is not the driver`s', async () => {
    const own = ownStore();
    await withTransaction(async () => {
      const wrote = { inserted: 3, updated: 0, skipped: 0 };
      expect(await run(() => own)).toEqual({ ...wrote, held: 0 });
      const free = own.repo(plans).lockKey?.('seed', async () => 'free', seedLock());
      expect(await free).toBe('free');
      expect(memoryLockWaiters()).toBe(0);
    });
  });

  test('two dry runs on one memory driver that fill two tables the other way round both finish', async () => {
    const memory = memoryDriver();
    let written = 0;
    const fill = (order: readonly (typeof plans | typeof sizes)[]) =>
      defineSeed('two tables', async ({ upsert }) => {
        for (const table of order) {
          await upsert(table, { by: ['region', 'code'] }, { region: null, code: 'pro', price: 1 });
          written += 1;
          // On once the other has made its first write, or waits for the lock this one holds.
          while (written < 2 && memoryLockWaiters() === 0) await Bun.sleep(0);
        }
      }).run({ driver: memory, dryRun: true });
    const runs = await Promise.all([fill([plans, sizes]), fill([sizes, plans])]);
    expect(runs.map(({ metrics }) => metrics.inserted)).toEqual([2, 2]);
  }, 10_000);

  test.each([
    ['memory', memoryDriver],
    ['postgres (embedded)', postgresDriver],
  ] as const)(
    'one row for a key that one seed upserts twice at once, on %s',
    async (_name, open) => {
      const driver = open();
      const twice = defineSeed('twice', async ({ upsert }) => {
        await Promise.all(
          [1, 2, 3].map((price) =>
            upsert(plans, { by: ['region', 'code'] }, { region: null, code: 'pro', price }),
          ),
        );
      });
      const { metrics } = await withTransaction(() => twice.run({ driver }));
      expect(metrics).toEqual({ inserted: 1, updated: 2, skipped: 0 });
      expect((await driver.repo(plans).findMany({})).rows).toMatchObject([{ price: 3 }]);
    },
  );

  test('is not asked of a driver that cannot hold one', async () => {
    const without = (): Driver => {
      const calm = ownStore();
      return {
        ...calm,
        repo: (target) => {
          const { holdKey: _none, ...rest } = calm.repo(target);
          return rest;
        },
      };
    };
    const ran = await withTransaction(() => run(without));
    expect(ran).toEqual({ inserted: 3, updated: 0, skipped: 0, held: 0 });
  });

  test('every upsert that read before the lock was there reads once more, not only the first to ask', async () => {
    const codes = ['first', 'waiter', 'late'];
    const rows = codes.map((code) => plans.$parse({ region: 'eu', code, price: 1 }));
    const allRead = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    let reads = 0;
    const calm = postgresDriver();
    const driver: Driver = {
      ...calm,
      repo: (target) => {
        const repo = calm.repo(target);
        return {
          ...repo,
          findMany: async (args) => {
            const found = await repo.findMany(args);
            reads += 1;
            if (reads === codes.length) {
              allRead.resolve();
              // The last to read has its answer only when the lock is there already.
              await locked.promise;
            }
            return found;
          },
          holdKey: async (key, given) => {
            // What the seed before this one commits while this one waits.
            await allRead.promise;
            await calm.repo(plans).insertAll(rows);
            await repo.holdKey?.(key, given);
            locked.resolve();
          },
        };
      },
    };
    const seed = defineSeed('late', async ({ upsert }) => {
      await Promise.all(
        codes.map((code) =>
          upsert(plans, { by: ['region', 'code'] }, { region: 'eu', code, price: 1 }),
        ),
      );
    });
    const { metrics } = await withTransaction(() => seed.run({ driver }));
    expect(metrics).toEqual({ inserted: 0, updated: 0, skipped: 3 });
    expect(reads).toBe(6);
  });

  test.each(['repeatable read', 'serializable'] as const)(
    'at %s the first row of a key with a NULL is refused: its snapshot shows no newer one',
    async (isolation) => {
      const run = (price: number, by: typeof isolation | 'read committed') =>
        withTransaction(
          () =>
            defineSeed('snapshot', async ({ upsert }) => {
              await upsert(plans, { by: ['region', 'code'] }, { region: 'eu', code: 'pro', price });
              await upsert(plans, { by: ['region', 'code'] }, { region: null, code: 'pro', price });
            }).run({ driver: postgresDriver() }),
          { isolation: by },
        );
      const refusal = (await run(1, isolation).catch((error: unknown) => error)) as EntityError;
      expect(refusal.code).toBe('X_INVARIANT_VIOLATED');
      expect(refusal.cause).toContain(isolation);
      expect(refusal.fix).toContain("{ isolation: 'read committed' }");
      expect((await run(1, 'read committed')).metrics.inserted).toBe(2);
      // A row it does see is written: Postgres refuses that write itself when the row has moved.
      expect((await run(2, isolation)).metrics).toEqual({ inserted: 0, updated: 2, skipped: 0 });
    },
  );

  test.each(['repeatable read', 'serializable'] as const)(
    'a memory seed in a database transaction at %s is not asked about it, dry run or not',
    async (isolation) => {
      for (const dryRun of [false, true]) {
        const ran = await withTransaction(() => run(memoryDriver, { dryRun }), { isolation });
        expect(ran).toMatchObject({ inserted: 3, updated: 0, skipped: 0 });
      }
    },
  );
});
