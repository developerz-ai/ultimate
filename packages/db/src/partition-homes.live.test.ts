// Where the function finds a table, who may call it, and what it holds meanwhile: a table of another
// schema on the migrator's path, one whose owner is not the function's, and a scan that nobody waits
// for. On Postgres. Skips unless `TEST_DATABASE_URL`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { generateMigration } from './generate';
import { monthPartition, partitionsOf } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { PARTITION_SIGNATURE, partitionSetupSql, retiringComment } from './partition-function';
import { openPartitionDatabase, type PartitionDatabase } from './partition-live-fixture';
import {
  applyScript,
  run,
  securedEvents,
  securedMetrics,
  serverNow,
} from './partition-security-fixture';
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

  test('a table keeps its partitions when the next one is made in another schema of the path', async () => {
    const { owner, serving, server } = database;
    await run(server, `create schema first authorization ${owner}`);
    await run(
      migrator,
      `grant usage on schema first to ${serving}`,
      `alter default privileges in schema first grant insert on tables to ${serving}`,
    );
    for (const session of [migrator, app]) await run(session, 'set search_path = first, public');
    const visits: EntityDescriptionLike = { ...securedMetrics, name: 'visits', table: 'visits' };
    const { snapshot } = generateMigration({ entities: base, name: 'first', rowSecurity });
    const next = generateMigration({
      entities: [...base, visits],
      current: snapshot,
      name: 'visits',
      rowSecurity,
    });
    await applyScript(migrator, next.up);
    const last = monthPartition('events', now, 2);
    for (const by of [app, migrator]) {
      await run(
        migrator,
        `drop table public.${last}`,
        `drop table ${monthPartition('visits', now, 2)}`,
      );
      expect((await maintainPartitions(by, securedEvents, now)).created).toEqual([last]);
      expect((await maintainPartitions(by, visits, now)).created).toHaveLength(1);
      expect(
        await migrator.query(
          raw(
            `select relnamespace::regnamespace::text as at from pg_class where relname = '${last}'`,
          ),
        ),
      ).toEqual([{ at: 'public' }]);
    }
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
    await run(
      migrator,
      `create table ${name} partition of events for values from ('${start(-9)}') to ('${start(-8)}')`,
      `alter table events detach partition ${name}`,
      `comment on table ${name} is '${mark}'`,
    );
    const reader = database.as(database.owner);
    await run(reader, 'begin', 'select from events limit 0');
    const { dropped } = await maintainPartitions(app, securedEvents, now, { lockTimeoutMs: 500 });
    expect(dropped).toEqual([name]);
    await run(reader, 'commit');
    expect(await partitionsOf(migrator, 'events')).toHaveLength(3);
  });
});
