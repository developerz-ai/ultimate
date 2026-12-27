// Where the function finds a table, who may call it, and what it holds meanwhile: a name in another
// schema of the path, a table whose owner is not the function's, and a scan that nobody waits for. On Postgres. Skips unless `TEST_DATABASE_URL`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { generateMigration } from './generate';
import { monthPartition, partitionsOf } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { migrate } from './migrate';
import { PARTITION_SIGNATURE, partitionSetupSql, retiringComment } from './partition-function';
import {
  openPartitionDatabase,
  type PartitionDatabase,
  startedWhileHeld,
} from './partition-live-fixture';
import {
  applyScript,
  run,
  securedEvents,
  securedMetrics,
  serverNow,
} from './partition-security-fixture';
import { partitionSetupIn } from './partition-written';
import { raw } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const base = [securedEvents, securedMetrics];
const rowSecurity = { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] };

describe.skipIf(!hasPostgres)('live · postgres · the partition function and its tables', () => {
  let database: PartitionDatabase;
  let migrator: DbClient;
  let app: DbClient;
  let now = new Date(0);
  beforeEach(async () => {
    database = await openPartitionDatabase(url ?? '');
    ({ migrator, app } = database);
    now = await serverNow(app);
  });
  afterEach(() => database?.close());

  /** `first, public` for both, with `public` holding all there is. */
  const twoSchemas = async (): Promise<void> => {
    const { owner, serving, server } = database;
    await run(server, `create schema first authorization ${owner}`);
    await run(migrator, `grant usage on schema first to ${serving}`);
    for (const session of [migrator, app]) await run(session, 'set search_path = first, public');
  };
  const written = (): Promise<unknown> =>
    migrator.query(
      raw(
        `select pronamespace::regnamespace::text as at from pg_proc where proname = 'ultimate_maintain_partitions'`,
      ),
    );

  test('it serves the tables of its own schema, and finds a name in no other', async () => {
    await twoSchemas();
    const last = monthPartition('events', now, 2);
    await run(migrator, `drop table public.${last}`);
    // A plain table in the way of an unqualified name: the partitioned one is still the function's.
    await run(migrator, 'create table first.events (id int)');
    for (const by of [app, migrator]) {
      expect((await maintainPartitions(by, securedEvents, now)).created).toEqual([last]);
      await run(migrator, `drop table public.${last}`);
    }
    // And one of `first` is not, partitioned or not, whatever `public` has under its name.
    await run(
      migrator,
      'alter function public.ultimate_maintain_partitions set search_path = pg_catalog, first, public, pg_temp',
    );
    for (const by of [app, migrator]) {
      await expect(maintainPartitions(by, securedEvents, now)).rejects.toMatchObject({
        meta: { sqlState: '42809' },
        cause: expect.stringContaining('table events is not partitioned'),
      });
    }
    const [left] = await migrator.query(
      raw(`select count(*)::int as n from pg_inherits where inhparent = 'public.events'::regclass`),
    );
    expect(left).toEqual({ n: 2 });
  });

  test('an expired partition goes from its own schema, whatever has its name and its table`s in another', async () => {
    await twoSchemas();
    const name = monthPartition('events', now, -9);
    const start = (offset: number): string =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString();
    await run(
      migrator,
      'create table first.events (id int)',
      `create table first.${name} (id int)`,
    );
    const there = (): Promise<unknown> =>
      migrator.query(
        raw(
          `select relnamespace::regnamespace::text as at from pg_class where relname = '${name}' order by 1`,
        ),
      );
    for (const by of [migrator, app]) {
      await run(
        migrator,
        `create table public.${name} partition of public.events for values from ('${start(-9)}') to ('${start(-8)}')`,
      );
      expect(await there()).toEqual([{ at: 'first' }, { at: 'public' }]);
      expect((await maintainPartitions(by, securedEvents, now)).dropped).toEqual([name]);
      expect(await there()).toEqual([{ at: 'first' }]);
    }
  });

  const first = generateMigration({ entities: base, name: 'first', rowSecurity });
  const visits: EntityDescriptionLike = { ...securedMetrics, name: 'visits', table: 'visits' };
  const next = generateMigration({
    entities: [...base, visits],
    current: { ...first.snapshot, partitionSetup: partitionSetupIn([first]) },
    name: 'next',
    rowSecurity,
  });
  const upgrade = (client: DbClient): Promise<unknown> =>
    migrate({ migrations: [{ ...next, id: '2_next' }], client, appVersion: 'test' });

  test.each([
    ['behind it on the path', 'first, public'],
    ['off the path', 'first'],
  ])('a migration that works in another schema than the function stops: %s', async (_, path) => {
    await twoSchemas();
    await run(migrator, `set search_path = ${path}`);
    const refusal = await upgrade(migrator).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      code: 'X_MIGRATION_PARTITION_CHANGE',
      cause: expect.stringContaining('is in schema public, and this migration works in first'),
    });
    expect(await written()).toEqual([{ at: 'public' }]);
  });

  test('the line it prints ends it, and a database made in a schema of its own never meets it', async () => {
    await twoSchemas();
    const refusal = await upgrade(migrator).catch((error: unknown) => error);
    const line = /^psql "\$DATABASE_URL" -c '([^']+)'/.exec(
      refusal instanceof DbError ? refusal.fix : '',
    )?.[1];
    await run(migrator, line ?? '');
    const again = database.as(database.owner);
    await upgrade(again);
    expect(await written()).toEqual([{ at: 'public' }]);
    // Each worker of a test run has a schema, and all of them the same tables and function.
    await run(again, 'set search_path = first');
    await applyScript(again, first.up);
    await applyScript(again, next.up);
    expect(await written()).toHaveLength(2);
    expect((await maintainPartitions(again, visits, now)).created).toEqual([]);
  });

  test('whoever owns the table may call the function of another owner', async () => {
    const { server, owner } = database;
    const listed = { table: 'events', kind: 'timestamptz', unit: 'month', ahead: 2, keepMs: null };
    await run(
      server,
      `drop function ${PARTITION_SIGNATURE}`,
      ...partitionSetupSql([listed]),
      `drop table ${monthPartition('events', now, 2)}`,
    );
    expect(
      await server.one(
        raw(
          `select pg_get_userbyid(proowner) <> '${owner}' as apart from pg_proc where oid = '${PARTITION_SIGNATURE}'::regprocedure`,
        ),
      ),
    ).toEqual({ apart: true });
    const { created } = await maintainPartitions(migrator, securedEvents, now);
    expect(created).toEqual([monthPartition('events', now, 2)]);
  });

  test('one that is detached already is read and dropped beside whoever holds the table', async () => {
    const name = monthPartition('events', now, -9);
    const start = (offset: number): string =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString();
    const mark = retiringComment(start(-8).slice(0, 19).replace('T', ' '));
    const attached = `create table ${name} partition of events for values from ('${start(-9)}') to ('${start(-8)}')`;
    const detached = [
      `alter table events detach partition ${name}`,
      `comment on table ${name} is '${mark}'`,
    ];
    await run(migrator, attached, ...detached);
    const reader = database.as(database.owner);
    await run(reader, 'begin', 'select from events limit 0');
    const { dropped } = await maintainPartitions(app, securedEvents, now, { lockTimeoutMs: 500 });
    expect(dropped).toEqual([name]);
    await run(reader, 'commit');
    expect(await partitionsOf(migrator, 'events')).toHaveLength(3);
    // Detached while the run waited for the table: that one it holds now, so the next run reads this.
    await run(
      migrator,
      attached,
      `alter table ${name} enable row level security, force row level security`,
    );
    const outcome = await startedWhileHeld(
      database,
      ['lock table only events in access share mode'],
      () => maintainPartitions(app, securedEvents, now),
      detached,
    );
    expect(outcome).toEqual({ created: [], dropped: [] });
    expect((await maintainPartitions(app, securedEvents, now)).dropped).toEqual([name]);
  });
});
