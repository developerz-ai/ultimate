// The replay, against a real server. `seed.test.ts` proves the rules a driver stub can decide; only
// Postgres can say that a second run of the same seed does not raise `23505` — the memory driver
// overwrites by primary key, so the defect this file pins is invisible everywhere else.
// Skips unless `TEST_DATABASE_URL` is set, exactly as the rest of the live suite does.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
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
import { defineSeed } from './seed';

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
    let settled = false;
    const second = everywhere(200).finally(() => {
      settled = true;
    });
    const parked = async (): Promise<boolean> =>
      (
        await client.query(
          raw(
            `select from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`,
          ),
        )
      ).length > 0;
    // real-clock: Postgres queues the lock, in another process
    while (!settled && !(await parked())) await Bun.sleep(10);
    release.resolve();
    expect(await first).toEqual({ inserted: 1, updated: 0, skipped: 0 });
    expect(await second).toEqual({ inserted: 0, updated: 1, skipped: 0 });
    expect(await client.query(raw('select price from "seed_live_regions"'))).toEqual([
      { price: 200 },
    ]);
  });

  test('two seeds that fill two tables the other way round both finish', async () => {
    const met = Promise.withResolvers<void>();
    let first = 0;
    /** In a transaction each, as `x db seed` runs them; the second write waits for both firsts. */
    const run = (order: 'regions' | 'limits', region: string) =>
      withTransaction(async () => {
        const seed = defineSeed(`seed_live_${order}_first`, async ({ upsert }) => {
          const writes = [
            () =>
              upsert(regions, { by: ['region', 'code'] }, { region: null, code: region, price: 1 }),
            () => upsert(limits, { by: ['region'] }, { region: null, seats: 1 }),
          ];
          const [one, other] = order === 'regions' ? writes : writes.reverse();
          await one?.();
          first += 1;
          if (first === 2) met.resolve();
          // real-clock: one that waits for the other's commit never gets here
          await Promise.race([met.promise, Bun.sleep(300)]);
          await other?.();
        });
        return (await seed.run({ driver: postgresDriver() })).metrics;
      });
    const runs = await Promise.all([run('regions', 'a'), run('limits', 'b')]);
    expect(runs.map((metrics) => metrics.inserted + metrics.skipped)).toEqual([2, 2]);
    expect([await countOf('seed_live_regions'), await countOf('seed_live_limits')]).toEqual([2, 1]);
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
