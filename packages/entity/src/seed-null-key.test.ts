// A seed's `upsert` on a natural key that holds a NULL: `on conflict` never matches one, so a
// changed value was one more row per run, on every boot. Both drivers, because both read the key as
// `is null` and both judge the conflict as `NULLS DISTINCT`.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { generateMasterKey, logger } from '@ultimat3/core';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { type JsonValue, t } from '@ultimat3/schema';
import { integer, text, timestamp, uuid } from './columns';
import { json } from './columns-data';
import { type Database, type Driver, database, memoryDriver } from './database';
import { entity } from './entity';
import type { EntityError } from './errors';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import { defineSeed, type SeedWrite } from './seed';
import { MAX_KEY_READS } from './seed-null-key';

const PGLITE_BOOT_MS = 30_000;
const TWO_ROWS = 'entity.seed.two_rows';

/** `region: null` is the plan for every region: the row a nullable natural key exists for. */
const plans = entity('seed_null_plans', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    code: text({ max: 10 }),
    price: integer(),
    label: text({ max: 20 }).default('none'),
    createdAt: timestamp().defaultNow(),
    updatedAt: timestamp().defaultNow().onUpdateNow(),
  },
  indexes: [{ on: ['region', 'code'], unique: true }],
});

/** The same key in a table of a tenant's own. */
const owned = entity('seed_null_owned', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    region: text({ max: 10 }).nullable(),
    price: integer(),
  },
  indexes: [{ on: ['orgId', 'region'], unique: true }],
});

/** The same key with a part that is stored sealed, and found by its lookup form. */
const sealed = entity('seed_null_sealed', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    code: text({ max: 10 }).sealed({ lookup: true }),
    price: integer(),
  },
  indexes: [{ on: ['region', 'code'], unique: true }],
});

/** The same key on a table that locks its rows: an upsert there is refused, whatever the key holds. */
const locked = entity('seed_null_locked', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    price: integer(),
    lockVersion: integer().default(0),
  },
  version: 'lockVersion',
  indexes: [{ on: ['region'], unique: true }],
});

/** The same key with a part that holds any JSON, a string that spells a number among it. */
const tagged = entity('seed_null_tagged', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    data: json(t.json()),
    price: integer(),
  },
  indexes: [{ on: ['region', 'data'], unique: true }],
});

/** The row's address is JSON as well. */
const jsonKeyed = entity('seed_null_json_keyed', {
  columns: { id: json(t.json()), region: text({ max: 10 }).nullable(), price: integer() },
  primaryKey: ['id'],
  indexes: [{ on: ['region'], unique: true }],
});

const client = pgliteClient();
const KEY_ENV = 'ULTIMATE_SECRETS_KEY';
const previousKey = process.env[KEY_ENV];

beforeAll(async () => {
  process.env[KEY_ENV] = generateMasterKey();
  setDbClient(client);
  const migration = generateMigration({
    entities: [plans, owned, sealed, locked, tagged, jsonKeyed].map((each) => each.$describe()),
    name: 'seed null key',
    now: new Date('2026-12-25T00:00:00.000Z'),
  });
  for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

beforeEach(() =>
  client.execute(
    raw(
      'truncate seed_null_plans, seed_null_owned, seed_null_sealed, seed_null_locked, seed_null_tagged, seed_null_json_keyed',
    ),
  ),
);

afterAll(async () => {
  if (previousKey === undefined) delete process.env[KEY_ENV];
  else process.env[KEY_ENV] = previousKey;
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

const drivers: readonly (readonly [string, () => Driver])[] = [
  ['memory', () => memoryDriver()],
  ['postgres (embedded)', () => postgresDriver()],
];

const CREATED = new Date('2020-01-01T00:00:00.000Z');

describe.each(drivers)('a natural key that holds a NULL, on %s', (name, open) => {
  const isMemory = name === 'memory';
  let driver: Driver;
  let db: Database<{ plans: typeof plans }>;

  beforeEach(() => {
    driver = open();
    db = database({ plans }, { driver });
  });

  const seeded = async (
    region: string | null,
    price: number,
    options: { readonly dryRun?: boolean; readonly preserve?: readonly ['price'] } = {},
  ): Promise<SeedWrite | undefined> => {
    let wrote: SeedWrite | undefined;
    const { dryRun = false, preserve } = options;
    await defineSeed('plans', async ({ upsert }) => {
      wrote = await upsert(
        plans,
        { by: ['region', 'code'], ...(preserve === undefined ? {} : { preserve }) },
        { region, code: 'pro', price },
      );
    }).run({ driver, dryRun });
    return wrote;
  };

  const stored = () => db.plans.orderBy('id').all();

  test.each(['eu', null])('region %p: one row, updated once, then skipped', async (region) => {
    const writes = [];
    for (const price of [100, 200, 200, 200]) writes.push(await seeded(region, price));
    expect(writes).toEqual(['inserted', 'updated', 'skipped', 'skipped']);
    expect((await stored()).map((row) => [row.region, row.price])).toEqual([[region, 200]]);
  });

  test('the update leaves the row its id, its created_at and every column the seed never named', async () => {
    const before = await db.plans.insert({
      region: null,
      code: 'pro',
      price: 100,
      label: 'edited',
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    expect(await seeded(null, 200)).toBe('updated');
    const [after, ...more] = await stored();
    expect(more).toEqual([]);
    expect(after).toMatchObject({ id: before.id, label: 'edited', price: 200, createdAt: CREATED });
    expect(after?.updatedAt.getTime()).toBeGreaterThan(CREATED.getTime());
  });

  // was: "of two rows left with one key, the one with the lowest id is kept up to date"
  test('of two rows left with one key, the one with the lowest id is kept up to date, and both are named', async () => {
    const ids = ['c', 'a', 'b'].map((last) => `00000000-0000-7000-8000-00000000000${last}`);
    for (const id of ids) await db.plans.insert({ id, region: null, code: 'pro', price: 1 });
    await db.plans.insert({ region: null, code: 'free', price: 0 });
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for (const price of [2, 3]) expect(await seeded(null, price)).toBe('updated');
      expect(await seeded(null, 3)).toBe('skipped');
      // Once a run, however often a run reads the key.
      expect(warn.mock.calls.map(([event]) => event)).toEqual(Array(3).fill(TWO_ROWS));
      const [, said] = warn.mock.calls[0] ?? [];
      const [, kept = '', other = ''] = ids;
      expect(said).toMatchObject({ table: 'seed_null_plans', kept, other });
      // The line it prints removes the row that is not kept, and ends the warning with it.
      const { fix } = said as unknown as { readonly fix: string };
      const line = fix.replace('db.seed_null_plans', 'plans').split('   //')[0];
      const run = new Function('plans', `return ${line}`) as (on: unknown) => Promise<number>;
      expect(await run(db.plans)).toBe(1);
      expect((await stored()).map((row) => row.id)).not.toContain(other);
      await db.plans.insert({ id: other, region: null, code: 'pro', price: 1 });
    } finally {
      warn.mockRestore();
    }
    const pros = (await stored()).filter((row) => row.code === 'pro');
    expect(pros.map((row) => [row.id.slice(-1), row.price])).toEqual([
      ['a', 3],
      ['b', 1],
      ['c', 1],
    ]);
  });

  test('a row of another key with the same NULL is not touched', async () => {
    await db.plans.insert({ region: null, code: 'free', price: 0 });
    await db.plans.insert({ region: 'eu', code: 'pro', price: 1 });
    await seeded(null, 100);
    await seeded(null, 200);
    const prices = (await stored()).map((row) => `${row.region}/${row.code}=${row.price}`).sort();
    expect(prices).toEqual(['eu/pro=1', 'null/free=0', 'null/pro=200']);
  });

  /** The read a write follows: the second, under the lock, or the only one of a memory seed's turn. */
  const LAST_READ = isMemory ? 1 : 2;

  /** `driver`, with `between` run once: after so many reads of the key by the seed. */
  const racing = (between: () => Promise<unknown>, after: number): Driver => {
    let reads = 0;
    const calm = driver;
    return {
      ...calm,
      repo: (target) => {
        const repo = calm.repo(target);
        return {
          ...repo,
          findMany: async (args) => {
            const found = await repo.findMany(args);
            reads += 1;
            if (reads === after) await between();
            return found;
          },
        };
      },
    };
  };

  const racedBy = async (
    between: () => Promise<unknown>,
    after = LAST_READ,
  ): Promise<SeedWrite | undefined> => {
    const calm = driver;
    driver = racing(between, after);
    try {
      return await seeded(null, 200);
    } finally {
      driver = calm;
    }
  };

  const shown = async () =>
    (await stored()).map((row) => `${row.region}/${row.code}=${row.price}`).sort();

  test('a row given another key between the read and the write is another row: it keeps its price', async () => {
    const plan = await db.plans.insert({ region: null, code: 'pro', price: 100 });
    expect(await racedBy(() => db.plans.update(plan.id, { region: 'eu' }))).toBe('inserted');
    expect(await shown()).toEqual(['eu/pro=100', 'null/pro=200']);
  });

  test('a row deleted in between is inserted, and one put in its place is updated', async () => {
    const plan = await db.plans.insert({ region: null, code: 'pro', price: 100 });
    expect(await racedBy(() => db.plans.delete(plan.id))).toBe('inserted');
    expect(await shown()).toEqual(['null/pro=200']);

    const [now] = await stored();
    const replaced = async () => {
      await db.plans.delete(now?.id ?? '');
      await db.plans.insert({ region: null, code: 'pro', price: 7 });
    };
    await db.plans.update(now?.id ?? '', { price: 100 });
    expect(await racedBy(replaced)).toBe('updated');
    expect(await shown()).toEqual(['null/pro=200']);
  });

  // A memory seed reads in its turn, while no other run is under way (`seed-queue.test.ts`).
  if (!isMemory) {
    test('a first row that another run inserts after the read is updated, never joined by a second', async () => {
      const other = () => db.plans.insert({ region: null, code: 'pro', price: 100 });
      expect(await racedBy(other, 1)).toBe('updated');
      expect(await shown()).toEqual(['null/pro=200']);
    });
  }

  test('a seed that upserts its rows all at once holds one lock at a time, its own transaction or not', async () => {
    const codes = Array.from({ length: 12 }, (_, at) => `c${at}`);
    let open = 0;
    let most = 0;
    let taken = 0;
    const counted: Driver = {
      ...driver,
      repo: (target) => {
        const repo = driver.repo(target);
        return {
          ...repo,
          lockKey: async (key, work, options) => {
            open += 1;
            taken += 1;
            most = Math.max(most, open);
            try {
              if (repo.lockKey === undefined) return expect.unreachable('both drivers lock');
              return await repo.lockKey(key, work, options);
            } finally {
              open -= 1;
            }
          },
        };
      },
    };
    const seed = defineSeed('plans at once', async ({ upsert }) => {
      await Promise.all(
        codes.map((code) =>
          upsert(plans, { by: ['region', 'code'] }, { region: null, code, price: 1 }),
        ),
      );
    });
    for (const dryRun of [true, false]) {
      expect((await seed.run({ driver: counted, dryRun })).metrics.inserted).toBe(codes.length);
    }
    // The dry run holds the seeds' lock to its end instead (`seed-lock.test.ts`), and a memory driver
    // needs none: its seeds take turns whole.
    const locks = isMemory ? 0 : codes.length;
    expect([taken, most]).toEqual([locks, Math.min(locks, 1)]);
    // What is stored is read without a lock.
    expect((await seed.run({ driver: counted })).metrics.skipped).toBe(codes.length);
    expect(taken).toBe(locks);
  });

  test('a tenant`s row is found and written by the tenant its key names, with no actor to name one', async () => {
    const orgs = ['a', 'b'].map((last) => `00000000-0000-7000-8000-00000000000${last}`);
    const run = async (price: number) => {
      const seed = defineSeed('owned', async ({ upsert }) => {
        for (const orgId of orgs) {
          await upsert(owned, { by: ['orgId', 'region'] }, { orgId, region: null, price });
        }
      });
      return (await seed.run({ driver })).metrics;
    };
    expect(await run(1)).toEqual({ inserted: 2, updated: 0, skipped: 0 });
    expect(await run(2)).toEqual({ inserted: 0, updated: 2, skipped: 0 });
  });

  test('a key with a sealed part is updated where it is found: by the lookup its read used', async () => {
    const run = async (code: string, price: number) => {
      const seed = defineSeed('sealed', async ({ upsert }) => {
        await upsert(sealed, { by: ['region', 'code'] }, { region: null, code, price });
      });
      return (await seed.run({ driver })).metrics;
    };
    expect(await run('pro', 1)).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect(await run('free', 1)).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect(await run('pro', 2)).toEqual({ inserted: 0, updated: 1, skipped: 0 });
    expect(await run('pro', 2)).toEqual({ inserted: 0, updated: 0, skipped: 1 });
    const rows = (await driver.repo(sealed).findMany({})).rows;
    expect(rows.map((row) => `${row.code}=${row.price}`).sort()).toEqual(['free=1', 'pro=2']);
  });

  test.each([null, 'eu'])(
    'a JSON string in the key is that string, and never the value it spells: region %p',
    async (region) => {
      const run = async (data: JsonValue, price: number) => {
        const seed = defineSeed('tagged', async ({ upsert }) => {
          await upsert(tagged, { by: ['region', 'data'] }, { region, data, price });
        });
        return (await seed.run({ driver })).metrics;
      };
      const inserted = { inserted: 1, updated: 0, skipped: 0 };
      for (const [data, price] of [
        [5, 1],
        ['5', 2],
        [{ a: 1 }, 3],
        ['{"a":1}', 4],
      ] as const) {
        expect(await run(data, price)).toEqual(inserted);
      }
      expect(await run('5', 20)).toEqual({ inserted: 0, updated: 1, skipped: 0 });
      expect(await run('{"a":1}', 4)).toEqual({ inserted: 0, updated: 0, skipped: 1 });
      const rows = (await driver.repo(tagged).findMany({})).rows;
      expect(rows.map((row) => `${JSON.stringify(row.data)}=${row.price}`).sort()).toEqual(
        ['5=1', '"5"=20', '{"a":1}=3', '"{\\"a\\":1}"=4'].sort(),
      );
    },
  );

  test.each([null, 'eu'])(
    'a JSON null in the key is a value: one row, updated and then skipped: region %p',
    async (region) => {
      const run = async (data: JsonValue, price: number) => {
        const seed = defineSeed('tagged', async ({ upsert }) => {
          await upsert(tagged, { by: ['region', 'data'] }, { region, data, price });
        });
        return (await seed.run({ driver })).metrics;
      };
      expect(await run(null, 1)).toEqual({ inserted: 1, updated: 0, skipped: 0 });
      expect(await run('null', 7)).toEqual({ inserted: 1, updated: 0, skipped: 0 });
      expect(await run(null, 2)).toEqual({ inserted: 0, updated: 1, skipped: 0 });
      expect(await run(null, 2)).toEqual({ inserted: 0, updated: 0, skipped: 1 });
      const rows = (await driver.repo(tagged).findMany({})).rows;
      expect(rows.map((row) => `${JSON.stringify(row.data)}=${row.price}`).sort()).toEqual([
        '"null"=7',
        'null=2',
      ]);
    },
  );

  test('a table whose primary key is JSON is refused at the read, so no address is made of one', async () => {
    const seed = defineSeed('json keyed', async ({ upsert }) => {
      await upsert(jsonKeyed, { by: ['region'] }, { id: 'new', region: null, price: 2 });
    });
    const refusal = (await seed.run({ driver }).catch((error: unknown) => error)) as EntityError;
    expect(refusal.cause).toContain('id is jsonb, which no cursor can carry a position in');
  });

  test('two rows of one upsertAll that hold the JSON null in one place are refused alike', async () => {
    const row = (price: number) => tagged.$parse({ region: 'eu', data: null, price });
    const send = driver
      .repo(tagged)
      .upsertAll([row(1), row(2)], { onConflict: ['region', 'data'], overwrites: ['price'] });
    await expect(send).rejects.toBeUltimateError('X_INVARIANT_VIOLATED');
    expect((await driver.repo(tagged).findMany({})).rows).toEqual([]);
  });

  test('a driver that has no locks writes as it did', async () => {
    const calm = driver;
    driver = {
      ...calm,
      repo: (target) => {
        const { lockKey: _none, ...rest } = calm.repo(target);
        return rest;
      },
    };
    expect([await seeded(null, 100), await seeded(null, 200)]).toEqual(['inserted', 'updated']);
    driver = calm;
    expect(await shown()).toEqual(['null/pro=200']);
  });

  test('a key whose row is gone before every write is a retryable refusal, never a second row', async () => {
    await seeded(null, 100);
    const calm = driver;
    let writes = 0;
    driver = {
      ...calm,
      repo: (target) => ({
        ...calm.repo(target),
        updateWhere: async () => {
          writes += 1;
          return 0;
        },
      }),
    };
    const refusal = (await seeded(null, 200).catch((error: unknown) => error)) as EntityError;
    driver = calm;
    expect(refusal.code).toBe('X_DB_SERIALIZATION_FAILURE');
    expect(writes).toBe(MAX_KEY_READS);
    expect(await shown()).toEqual(['null/pro=100']);
  });

  test('a dry run reports the update and keeps none of it', async () => {
    await seeded(null, 100);
    expect(await seeded(null, 200, { dryRun: true })).toBe('updated');
    expect((await stored()).map((row) => row.price)).toEqual([100]);
  });

  test('a preserved column is neither compared nor written', async () => {
    await seeded(null, 100);
    // `price` is all the seed names beside the key, so the row is already as it asks.
    expect(await seeded(null, 200, { preserve: ['price'] })).toBe('skipped');
    expect((await stored()).map((row) => row.price)).toEqual([100]);
  });

  test('an entity with a declared version refuses the update as it refuses every other', async () => {
    const run = (price: number) =>
      defineSeed('locked', async ({ upsert }) => {
        await upsert(locked, { by: ['region'] }, { region: null, price });
      }).run({ driver });
    // The insert is the same `onMatch: 'update'` statement, so it is refused too: one rule.
    const refusal = (await run(1).catch((error: unknown) => error)) as EntityError;
    expect(refusal.code).toBe('X_ENTITY_VERSION_INVALID');
    await driver.repo(locked).insert(locked.$parse({ region: null, price: 1 }));
    const update = (await run(2).catch((error: unknown) => error)) as EntityError;
    expect(update.code).toBe('X_ENTITY_VERSION_INVALID');
  });
});
