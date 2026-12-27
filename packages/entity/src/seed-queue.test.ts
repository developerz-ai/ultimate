// Seeds on one memory driver take turns whole: what one reads is no other's half-done work. Two runs
// in ONE transaction share its writes' turns on Postgres too. No test here waits on a clock: a run
// that queues says so (`memoryLockWaiters`).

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
import { driverUnsupported } from './driver-errors';
import { entity } from './entity';
import type { EntityError } from './errors';
import { memoryLockWaiters } from './memory-lock';
import { memoryTransactor } from './memory-transactor';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import { defineSeed, type SeedContext } from './seed';
import { queueSeeds } from './seed-null-key';

const PGLITE_BOOT_MS = 30_000;

const plans = entity('seed_queue_plans', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    code: text({ max: 10 }),
    price: integer(),
    label: text({ max: 10 }).default('none'),
  },
  indexes: [{ on: ['region', 'code'], unique: true }],
});

const client = pgliteClient();

beforeAll(async () => {
  setDbClient(client);
  const migration = generateMigration({
    entities: [plans.$describe()],
    name: 'seed queue',
    now: new Date('2026-12-27T00:00:00.000Z'),
  });
  for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

beforeEach(() => client.execute(raw('truncate seed_queue_plans')));

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

const BY = { by: ['region', 'code'] } as const;
/** The row of a key with a NULL, which no unique index settles. */
const pro = (upsert: SeedContext['upsert'], price = 1) =>
  upsert(plans, BY, { region: null, code: 'pro', price });

/** A seed of that one row, and what its body does before and after. */
const seedOf = (
  around: { readonly before?: () => unknown; readonly after?: () => unknown } = {},
  price = 1,
) =>
  defineSeed('one plan', async ({ upsert }) => {
    await around.before?.();
    await pro(upsert, price);
    await around.after?.();
  });

const prices = async (driver: Driver) =>
  (await driver.repo(plans).findMany({})).rows.map((row) => row.price);

/** Until a run queues behind another, or `done` says it ran without. */
const untilQueued = async (done: () => boolean) => {
  while (memoryLockWaiters() === 0 && !done()) await Bun.sleep(0);
};

const UNDONE = new RangeError('rolled back by the test');
const undone = (error: unknown) => {
  if (error !== UNDONE) throw error;
};

describe.each([
  ['memory', memoryDriver, (work: () => Promise<unknown>) => memoryTransactor().run(work)],
  ['postgres (embedded)', postgresDriver, (work: () => Promise<unknown>) => withTransaction(work)],
] as const)('two runs in one transaction, on %s', (_name, open, inTransaction) => {
  test('write one row for a key with a NULL that both miss', async () => {
    const driver = open();
    const runs = [1, 2, 3].map((price) => () => seedOf({}, price).run({ driver }));
    await inTransaction(() => Promise.all(runs.map((run) => run())));
    expect(await prices(driver)).toEqual([3]);
  });
});

describe('seeds on one memory driver', () => {
  test('one that starts while a dry run is under way reads nothing of it', async () => {
    const driver = memoryDriver();
    let isDone = false;
    const wrote = Promise.withResolvers<void>();
    const after = () => {
      wrote.resolve();
      return untilQueued(() => isDone);
    };
    const dry = seedOf({ after }).run({ driver, dryRun: true });
    await wrote.promise;
    const live = seedOf().run({ driver });
    void live.then(() => {
      isDone = true;
    });
    expect((await dry).metrics).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect((await live).metrics).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect(await prices(driver)).toEqual([1]);
  });

  test('one that ran in a transaction is not read before that one ends', async () => {
    const driver = memoryDriver();
    let isDone = false;
    const seeded = Promise.withResolvers<void>();
    const whole = memoryTransactor()
      .run(async () => {
        await seedOf().run({ driver });
        seeded.resolve();
        await untilQueued(() => isDone);
        throw UNDONE;
      })
      .catch(undone);
    await seeded.promise;
    const other = seedOf().run({ driver });
    void other.then(() => {
      isDone = true;
    });
    await whole;
    expect((await other).metrics.inserted).toBe(1);
    expect(await prices(driver)).toEqual([1]);
  });

  test('a seed runs others inside of it, in its own turn, at any depth and at once', async () => {
    for (const dryRun of [false, true]) {
      const driver = memoryDriver();
      const inner = seedOf({}, 2);
      const middle = defineSeed('middle', async ({ upsert }) => {
        await inner.run({ driver });
        await pro(upsert, 3);
      });
      const outer = defineSeed('outer', async ({ upsert }) => {
        await pro(upsert, 1);
        await Promise.all([inner.run({ driver }), middle.run({ driver }), pro(upsert, 4)]);
        // A dry run inside of it is taken back whole, whatever stands beside it.
        const [, beside] = await Promise.all([
          seedOf({}, 9).run({ driver, dryRun: true }),
          pro(upsert, 4),
        ]);
        expect(beside).toBe('skipped');
      });
      const { metrics } = await outer.run({ driver, dryRun });
      expect(metrics).toEqual({ inserted: 1, updated: 1, skipped: 1 });
      expect(await prices(driver)).toEqual(dryRun ? [] : [4]);
    }
  });

  test('a write asked for through the context of the seed outside goes on in the one inside', async () => {
    const driver = memoryDriver();
    const outer = defineSeed('outer', async ({ upsert }) => {
      const inner = defineSeed('inner', async () => {
        expect(await pro(upsert)).toBe('inserted');
      });
      await inner.run({ driver });
    });
    expect((await outer.run({ driver })).metrics.inserted).toBe(1);
  });

  test('a context handed out of its seed writes in that seed`s turn', async () => {
    const driver = memoryDriver();
    const given = Promise.withResolvers<SeedContext>();
    const written = Promise.withResolvers<void>();
    const run = defineSeed('hands out', async (context) => {
      given.resolve(context);
      await written.promise;
    }).run({ driver });
    expect(await pro((await given.promise).upsert)).toBe('inserted');
    written.resolve();
    await run;
  });

  test('the next seed waits for a write that stood beside one that threw', async () => {
    const driver = memoryDriver();
    const failing = defineSeed('fails', async ({ upsert }) => {
      await Promise.all([pro(upsert, 1), pro(upsert, 2), pro(upsert, 3), Promise.reject(UNDONE)]);
    });
    const [, next] = await Promise.all([
      failing.run({ driver }).catch(undone),
      seedOf({}, 4).run({ driver }),
    ]);
    expect(next.metrics).toEqual({ inserted: 0, updated: 1, skipped: 0 });
    expect(await prices(driver)).toEqual([4]);
  });

  test('a driver that wraps it takes the same turns, and another driver takes none of them', async () => {
    const driver = memoryDriver();
    const wrapped: Driver = {
      repo: (target) => driver.repo(target),
      transactor: () => driver.transactor(),
    };
    const beside = memoryDriver();
    let isDone = false;
    const first = seedOf({
      after: async () => {
        expect((await seedOf().run({ driver: beside })).metrics.inserted).toBe(1);
        await untilQueued(() => isDone);
      },
    }).run({ driver, dryRun: true });
    const second = seedOf().run({ driver: wrapped });
    void second.then(() => {
      isDone = true;
    });
    await first;
    expect((await second).metrics.inserted).toBe(1);
  });

  test('a store that declares no transactions is seeded as it was, and refuses a dry run', async () => {
    const { repo } = memoryDriver();
    const store: Driver = {
      repo,
      transactor: () => {
        throw driverUnsupported('plain', 'plain', 'transactor', 'transactions');
      },
    };
    expect((await seedOf().run({ driver: store })).metrics.inserted).toBe(1);
    const dry = seedOf().run({ driver: store, dryRun: true });
    await expect(dry).rejects.toBeUltimateError('X_DRIVER_UNSUPPORTED');
  });

  test('two that run inside each other`s driver crosswise do not wait for ever', async () => {
    const quick = (): Driver => {
      const transactor = queueSeeds(memoryTransactor(), 20);
      const { repo } = memoryDriver();
      return { repo, transactor: () => transactor };
    };
    const [one, two] = [quick(), quick()];
    let open = 0;
    const across = (from: Driver, to: Driver) =>
      seedOf({
        after: async () => {
          open += 1;
          while (open < 2) await Bun.sleep(0);
          await seedOf().run({ driver: to });
        },
      }).run({ driver: from });
    const ended = await Promise.allSettled([across(one, two), across(two, one)]);
    const refusals = ended.flatMap((each) =>
      each.status === 'rejected' ? [(each.reason as EntityError).code] : [],
    );
    expect(refusals.length).toBeGreaterThan(0);
    expect(new Set(refusals)).toEqual(new Set(['X_DB_STATEMENT_TIMEOUT']));
  });

  test('a write that names no value for a column is no change to it', async () => {
    for (const region of [null, 'eu']) {
      const driver = memoryDriver();
      const run = (label: string | undefined) =>
        defineSeed('label', async ({ upsert }) => {
          await upsert(plans, BY, { region, code: 'pro', price: 1, label: label as string });
        }).run({ driver });
      await run('stored');
      expect((await run(undefined)).metrics).toEqual({ inserted: 0, updated: 0, skipped: 1 });
      expect((await driver.repo(plans).findMany({})).rows[0]?.label).toBe('stored');
    }
  });
});
