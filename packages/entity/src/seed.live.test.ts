// The replay, against a real server. `seed.test.ts` proves the rules a driver stub can decide; only
// Postgres can say that a second run of the same seed does not raise `23505` — the memory driver
// overwrites by primary key, so the defect this file pins is invisible everywhere else.
// Skips unless `TEST_DATABASE_URL` is set, exactly as the rest of the live suite does.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  currentTx,
  type DbError,
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
  withTransaction,
} from '@ultimat3/db';
import { integer, money, text, timestamp, uuid } from './columns';
import { entity } from './entity';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import { defineSeed, type SeedContext } from './seed';

// `TEST_DATABASE_URL` only: this file drops its own tables, so falling back to `DATABASE_URL` would
// point it at whatever database a developer had exported.
const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const orgs = entity('seed_live_orgs', {
  columns: {
    id: uuid().primaryKey(),
    slug: text({ max: 40 }).unique(),
    name: text({ max: 80 }),
    createdAt: timestamp().defaultNow(),
  },
});

/** Tenant-scoped: its unique keys carry no tenant column, which is what `do nothing` survives. */
const posts = entity('seed_live_posts', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid()
      .references(() => orgs.id, { onDelete: 'cascade' })
      .tenant(),
    title: text({ max: 80 }),
    likeCount: integer().default(0),
    createdAt: timestamp().defaultNow(),
  },
});

/** Reference data whose id the TABLE owns — `(code, currency)` is the only key a seed can name. */
const plans = entity('seed_live_plans', {
  columns: {
    code: text({ max: 20 }),
    currency: text({ max: 3 }),
    monthly: money(),
    createdAt: timestamp().defaultNow(),
  },
  primaryKey: ['code', 'currency'],
});

/** A nullable natural key: `region: null` is the row for every region, and no index matches a NULL. */
const regions = entity('seed_live_regions', {
  columns: {
    id: uuid().primaryKey(),
    region: text({ max: 10 }).nullable(),
    code: text({ max: 10 }),
    price: integer(),
  },
  indexes: [{ on: ['region', 'code'], unique: true }],
});

/** A second table with such a key. */
const limits = entity('seed_live_limits', {
  columns: { id: uuid().primaryKey(), region: text({ max: 10 }).nullable(), seats: integer() },
  indexes: [{ on: ['region'], unique: true }],
});

const DROP =
  'drop table if exists "seed_live_posts", "seed_live_plans", "seed_live_orgs", "seed_live_regions", "seed_live_limits" cascade';

const fixture = (minor: number) =>
  defineSeed('seed_live', async ({ insert, upsert, id }) => {
    await insert(orgs, [{ id: id('org:acme'), slug: 'acme', name: 'Acme' }]);
    await insert(posts, [
      { id: id('post:one'), orgId: id('org:acme'), title: 'One' },
      { id: id('post:two'), orgId: id('org:acme'), title: 'Two' },
    ]);
    await upsert(
      plans,
      { by: ['code', 'currency'] },
      {
        code: 'team',
        currency: 'EUR',
        monthly: { minor, currency: 'EUR' },
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    );
  });

describe.skipIf(!hasPostgres)('live · postgres · a seed replays', () => {
  let client: PostgresClient;

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl ?? '' });
    setDbClient(client);
    await client.execute(raw(DROP));
    const migration = generateMigration({
      entities: [orgs, plans, posts, regions, limits].map((each) => each.$describe()),
      name: 'live seed replay',
      now: new Date('2026-08-18T00:00:00.000Z'),
    });
    for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
  });

  // Every claim here counts rows, and the dry-run ones need an EMPTY database.
  beforeEach(() =>
    client.execute(
      raw(
        'truncate "seed_live_posts", "seed_live_plans", "seed_live_orgs", "seed_live_regions", "seed_live_limits" cascade',
      ),
    ),
  );

  afterAll(async () => {
    await client.execute(raw(DROP));
    await client.close();
    setDbClient(undefined);
  });

  const countOf = async (table: string): Promise<number> =>
    Number((await client.query<{ n: string }>(raw(`select count(*) as n from "${table}"`)))[0]?.n);

  test('a dry run is the real run rolled back: it reports the writes and keeps none', async () => {
    // On an EMPTY database, so the posts' foreign key is only satisfiable because the dry run
    // really wrote the org a statement earlier — and then took all of it back.
    const dry = await fixture(2500).run({ driver: postgresDriver(), dryRun: true });
    expect(dry.metrics).toEqual({ inserted: 4, updated: 0, skipped: 0 });
    expect(await countOf('seed_live_orgs')).toBe(0);
    expect(await countOf('seed_live_posts')).toBe(0);
    expect(await countOf('seed_live_plans')).toBe(0);
  });

  test('through a driver PINNED to its own client the dry run still rolls back', async () => {
    // The dry run's transaction is opened on the pinned client, so the pinned repositories join it
    // (`tx.origin`). Refusing here would make a dry run fail where the real run works.
    const pinned = postgresDriver({ client });
    const dry = await fixture(2500).run({ driver: pinned, dryRun: true });
    expect(dry.metrics).toEqual({ inserted: 4, updated: 0, skipped: 0 });
    expect(await countOf('seed_live_orgs')).toBe(0);
    expect(await countOf('seed_live_posts')).toBe(0);
  });

  test('inside an open transaction — the shape x db seed runs it in — it undoes only itself', async () => {
    const other = '00000000-0000-7000-8000-0000000000d1';
    await withTransaction(async () => {
      await postgresDriver()
        .repo(orgs)
        .insert({ id: other, slug: 'kept', name: 'Kept', createdAt: new Date() });
      const dry = await fixture(2500).run({ driver: postgresDriver(), dryRun: true });
      expect(dry.metrics).toEqual({ inserted: 4, updated: 0, skipped: 0 });
    });
    expect(await countOf('seed_live_orgs')).toBe(1);
    expect(await countOf('seed_live_posts')).toBe(0);
    await client.execute(raw(`delete from "seed_live_orgs" where id = '${other}'`));
  });

  test('a second run raises nothing and writes nothing — the whole point of a seed', async () => {
    const driver = postgresDriver();
    const first = await fixture(2500).run({ driver });
    expect(first.metrics).toEqual({ inserted: 4, updated: 0, skipped: 0 });

    // Against the `insert`-per-row implementation this replaced, this line is `23505` on the first
    // org — which is what the demo app's hand-written Driver decorator existed to work around.
    const second = await fixture(2500).run({ driver });
    expect(second.metrics).toEqual({ inserted: 0, updated: 0, skipped: 4 });

    expect(await countOf('seed_live_orgs')).toBe(1);
    expect(await countOf('seed_live_posts')).toBe(2);
    expect(await countOf('seed_live_plans')).toBe(1);
  });

  test('a changed reference row is updated in one statement, and keeps its created_at', async () => {
    const driver = postgresDriver();
    await fixture(2500).run({ driver });
    await client.execute(
      raw(`update "seed_live_plans" set created_at = '2024-05-05T00:00:00Z' where code = 'team'`),
    );
    const run = await fixture(3000).run({ driver });
    expect(run.metrics.updated).toBe(1);
    const rows = await client.query<{ monthly_minor: string; created_at: Date }>(
      raw('select monthly_minor, created_at from "seed_live_plans"'),
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.monthly_minor)).toBe(3000);
    expect(rows[0]?.created_at.toISOString()).toBe('2024-05-05T00:00:00.000Z');
  });

  /** One run of a seed whose natural key holds a NULL. */
  const everywhere = async (price: number) => {
    const seed = defineSeed('seed_live_null_key', async ({ upsert }) => {
      await upsert(regions, { by: ['region', 'code'] }, { region: null, code: 'pro', price });
    });
    return (await seed.run({ driver: postgresDriver() })).metrics;
  };

  test('a changed row whose natural key holds a NULL is updated, never inserted again', async () => {
    expect(await everywhere(100)).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect(await everywhere(200)).toEqual({ inserted: 0, updated: 1, skipped: 0 });
    expect(await everywhere(200)).toEqual({ inserted: 0, updated: 0, skipped: 1 });
    expect(await countOf('seed_live_regions')).toBe(1);
  });

  /** A session waits for the seeds' lock, whichever other lock another file's test waits for. */
  const seedParked = async (): Promise<boolean> =>
    (
      await client.query(
        raw(
          `select from pg_locks where locktype = 'advisory' and not granted and objsubid = 1 and database = (select oid from pg_database where datname = current_database()) and (classid::bigint << 32) | objid::bigint = hashtextextended('ultimate:seed-null-key', 0)`,
        ),
      )
    ).length > 0;

  /** Until the other run waits for the seeds' lock, or has come as far as `reached`. */
  const untilParkedOr = async (reached: Promise<unknown>): Promise<void> => {
    let there = false;
    const arrive = () => {
      there = true;
    };
    void reached.then(arrive, arrive);
    const since = performance.now();
    while (!there && !(await seedParked())) {
      if (performance.now() - since > 4_000)
        expect.unreachable('the other run neither waits nor writes');
      // real-clock: Postgres queues the lock, in another process
      await Bun.sleep(10);
    }
  };

  test('two first runs at once leave one row for a key that holds a NULL', async () => {
    const written = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // `x db seed` runs each seed in a transaction: the row is there, and no other session sees it.
    const first = withTransaction(async () => {
      const metrics = await everywhere(100);
      written.resolve();
      await release.promise;
      return metrics;
    });
    await Promise.race([written.promise, first]);
    const second = everywhere(200);
    try {
      await untilParkedOr(second);
    } finally {
      release.resolve();
      await Promise.allSettled([first, second]);
    }
    expect(await first).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect(await second).toEqual({ inserted: 0, updated: 1, skipped: 0 });
    expect(await client.query(raw('select price from "seed_live_regions"'))).toEqual([
      { price: 200 },
    ]);
  });

  test('a seed at REPEATABLE READ that waited for another one is refused, and leaves its one row', async () => {
    const written = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = withTransaction(async () => {
      const metrics = await everywhere(100);
      written.resolve();
      await release.promise;
      return metrics;
    });
    await Promise.race([written.promise, first]);
    const second = withTransaction(() => everywhere(200), { isolation: 'repeatable read' });
    const refusal = second.then(
      (metrics) => metrics,
      (error: unknown) => (error as { code?: unknown }).code,
    );
    try {
      await untilParkedOr(refusal);
    } finally {
      release.resolve();
      await Promise.allSettled([first, second]);
    }
    expect(await first).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect(await refusal).toBe('X_INVARIANT_VIOLATED');
    expect(await client.query(raw('select price from "seed_live_regions"'))).toEqual([
      { price: 100 },
    ]);
  });

  test('a transaction that wrote before it seeds may cross another: one is a coded, retryable deadlock', async () => {
    await everywhere(1);
    const wrote = Promise.withResolvers<void>();
    const seeding = Promise.withResolvers<number>();
    const seeded = (code: string, price: number) =>
      defineSeed('seed_live_late', async ({ upsert }) => {
        await upsert(regions, { by: ['region', 'code'] }, { region: null, code, price });
      }).run({ driver: postgresDriver() });
    const pidOf = async (): Promise<number> =>
      Number(
        (await currentTx()?.query<{ pid: number }>(raw('select pg_backend_pid() as pid')))?.[0]
          ?.pid,
      );
    const waits = async (pid: number): Promise<boolean> =>
      (await client.query(raw(`select from pg_locks where pid = ${pid} and not granted`))).length >
      0;

    // A write of its own first, and the seed after it: the order the wiki advises against.
    const late = withTransaction(async () => {
      await postgresDriver().repo(regions).updateWhere({ code: 'pro' }, { price: 2 });
      wrote.resolve();
      const other = await seeding.promise;
      const since = performance.now();
      while (!(await waits(other))) {
        if (performance.now() - since > 4_000) expect.unreachable('the other seed never waited');
        // real-clock: Postgres queues the row lock, in another process
        await Bun.sleep(10);
      }
      return (await seeded('new', 1)).metrics;
    });
    await Promise.race([wrote.promise, late]);
    const first = async () => {
      seeding.resolve(await pidOf());
      return (await seeded('pro', 3)).metrics;
    };
    const runs = await Promise.allSettled([late, withTransaction(first)]);

    const lost = runs.flatMap((run) => (run.status === 'rejected' ? [run.reason as DbError] : []));
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ code: 'X_DB_SERIALIZATION_FAILURE', retry: 'retryable' });
    expect(lost[0]?.cause).toContain('40P01');
    expect(lost[0]?.fix).toContain('withTransaction(fn, { retry: 3 })');
    // Nothing is there twice, and the one that lost does its work when it is run again.
    await (runs[0].status === 'rejected' ? seeded('new', 1) : seeded('pro', 3));
    const rows = await client.query<{ code: string }>(
      raw('select code from "seed_live_regions" order by code'),
    );
    expect(rows.map((row) => row.code)).toEqual(['new', 'pro']);
  }, 15_000);

  describe('two seeds in a transaction each, crossing', () => {
    type Write = (context: SeedContext) => Promise<unknown>;
    const region =
      (code: string, price: number): Write =>
      ({ upsert }) =>
        upsert(regions, { by: ['region', 'code'] }, { region: null, code, price });
    const limit: Write = ({ upsert }) =>
      upsert(limits, { by: ['region'] }, { region: null, seats: 1 });
    const plan =
      (minor: number): Write =>
      ({ upsert }) =>
        upsert(
          plans,
          { by: ['code', 'currency'] },
          { code: 'team', currency: 'EUR', monthly: { minor, currency: 'EUR' } },
        );
    const org: Write = ({ insert, id }) =>
      insert(orgs, [{ id: id('org:both'), slug: 'both', name: 'Both' }]);
    const wipe: Write = ({ deleteWhere }) => deleteWhere(regions, { code: 'x' });

    /** The first pauses between its writes until the second waits, or has made its own first one. */
    const crossed = async (
      [one, other]: readonly [Write, Write],
      [their, theirOther]: readonly [Write, Write],
    ) => {
      const paused = Promise.withResolvers<void>();
      const met = Promise.withResolvers<void>();
      const run = (name: string, before: Write, between: () => Promise<void>, after: Write) =>
        withTransaction(async () => {
          const seed = defineSeed(name, async (context) => {
            await before(context);
            await between();
            await after(context);
          });
          return (await seed.run({ driver: postgresDriver() })).metrics;
        });
      const pause = async () => {
        paused.resolve();
        await untilParkedOr(met.promise);
      };
      const first = run('seed_live_first', one, pause, other);
      await Promise.race([paused.promise, first]);
      const second = run('seed_live_second', their, async () => met.resolve(), theirOther);
      void second.catch(() => {}).finally(met.resolve);
      return Promise.allSettled([first, second]);
    };

    // Each is a circle when the seeds' lock is taken by the write that needs it: the second holds
    // it and waits for a row the first wrote, and the first waits for the lock (`40P01`).
    test.each([
      [
        'an update of a stored row',
        [region('x', 2), region('z', 1)],
        [region('y', 1), region('x', 3)],
      ],
      ['two tables, the other way round', [region('a', 1), limit], [limit, region('b', 1)]],
      ['a key with no NULL in it', [plan(2), region('z', 1)], [region('y', 1), plan(3)]],
      ['a row the seed owns the id of', [org, region('z', 1)], [region('y', 1), org]],
      ['a wipe', [wipe, region('z', 1)], [region('y', 1), region('x', 3)]],
    ] as const)('%s: both finish, one after the other', async (_, mine, theirs) => {
      await everywhere(1);
      await client.execute(raw(`update "seed_live_regions" set code = 'x'`));
      const runs = await crossed(mine, theirs);
      expect(runs.map((run) => (run.status === 'rejected' ? run.reason : 'done'))).toEqual([
        'done',
        'done',
      ]);
    });

    test('the second reads its key again once it has the lock: what the first wrote is not `inserted` twice', async () => {
      const [first, second] = await crossed([plan(2), limit], [plan(2), limit]);
      expect(first).toMatchObject({ value: { inserted: 2, updated: 0, skipped: 0 } });
      expect(second).toMatchObject({ value: { inserted: 0, updated: 0, skipped: 2 } });
    });

    test('so does each of two it upserts at once: both waited, and both rows are there', async () => {
      const solo: Write = ({ upsert }) =>
        upsert(
          plans,
          { by: ['code', 'currency'] },
          { code: 'solo', currency: 'EUR', monthly: { minor: 1, currency: 'EUR' } },
        );
      const both: Write = (context) => Promise.all([plan(2)(context), solo(context)]);
      const [first, second] = await crossed([plan(2), solo], [both, async () => {}]);
      expect(first).toMatchObject({ value: { inserted: 2, updated: 0, skipped: 0 } });
      expect(second).toMatchObject({ value: { inserted: 0, updated: 0, skipped: 2 } });
    });
  });

  test('a key another tenant holds is skipped by the dry run, as the real run skips it', async () => {
    // `post:one` belongs to acme. The conflict target is the primary key, and a key is global —
    // so a seed naming that id under another org writes nothing, dry or not.
    await fixture(2500).run({ driver: postgresDriver() });
    const theirs = '00000000-0000-7000-8000-0000000000d2';
    await client.execute(
      raw(`insert into "seed_live_orgs" (id, slug, name) values ('${theirs}', 'them', 'Them')`),
    );
    const seed = defineSeed('seed_live_two_tenants', async ({ insert, id }) => {
      await insert(posts, [{ id: id('post:one'), orgId: theirs, title: 'Taken' }]);
    });
    const dry = await seed.run({ driver: postgresDriver(), dryRun: true });
    expect(dry.metrics).toEqual({ inserted: 0, updated: 0, skipped: 1 });
    expect((await seed.run({ driver: postgresDriver() })).metrics).toEqual(dry.metrics);
    expect(await countOf('seed_live_posts')).toBe(2);
  });
});

// Outside the block above and unconditional: bun runs no hook inside a skipped `describe`, and the
// registry is process-wide. `live-registry-cleanup.test.ts` is the rule that keeps it here.
afterAll(() => {
  clearRegistry();
});
