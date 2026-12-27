// The migration that closes the schema, beside a serving session that is making something in it. A
// revoke says nothing to a transaction that is open, and is seen by nobody before it commits, so
// what was made in between is looked for once both are over. Skips unless `TEST_DATABASE_URL`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import { generateMigration } from './generate';
import { migrate } from './migrate';
import { openPartitionDatabase, type PartitionDatabase } from './partition-live-fixture';
import { run, securedEvents, securedMetrics } from './partition-security-fixture';
import { tableOf } from './rolling-fixture';
import { raw } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

const base = [securedEvents, securedMetrics];
const rowSecurity = { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] };
const recorded = generateMigration({ entities: base, name: 'first', rowSecurity }).snapshot;
const next = generateMigration({
  entities: [...base, tableOf('ledger')],
  current: recorded,
  name: 'next',
  rowSecurity,
});

const PLANTED = `create function matches(a char, b char) returns boolean language sql as 'select true'`;

describe.skipIf(!hasPostgres)(
  'live · postgres · the schema closed while the app makes in it',
  () => {
    let database: PartitionDatabase;
    let migrator: DbClient;
    let app: DbClient;

    beforeEach(async () => {
      database = await openPartitionDatabase(url ?? '');
      ({ migrator, app } = database);
      // A server upgraded from Postgres 14: every role may create in `public`.
      await run(
        database.server,
        'grant create on schema public to public',
        `alter schema public owner to ${database.owner}`,
      );
    });
    afterEach(() => database?.close());

    const upgrade = (lockTimeoutMs = 3000): Promise<unknown> =>
      migrate({
        migrations: [next],
        client: migrator,
        appVersion: 'test',
        lockTimeoutMs,
        lockRetries: 0,
      }).catch((error: unknown) => error);
    const open = async (): Promise<boolean> =>
      (
        await database.server.query(
          raw(
            `select from pg_namespace n, aclexplode(n.nspacl) a where n.nspname = 'public' and a.privilege_type = 'CREATE' and a.grantee = 0`,
          ),
        )
      ).length > 0;
    const applied = async (): Promise<unknown> =>
      migrator.one(
        raw(
          `select (select count(*)::int from x_migrations) as recorded, to_regclass('ledger')::text as made`,
        ),
      );
    const refusal = {
      code: 'X_DB_ROW_SECURITY_BYPASSED',
      cause: expect.stringContaining('function public.matches(character,character)'),
    };

    // What a session acts as is seen by no other: its login says who it could be.
    test.each([
      ['the app', () => app],
      ['a superuser that acts as the app', () => database.as()],
    ])('what an open transaction of %s made before the revoke stops it', async (_, session) => {
      const by = session();
      await run(by, `set role ${database.serving}`, 'begin', PLANTED);
      let settled = false;
      const upgrading = upgrade().finally(() => {
        settled = true;
      });
      // real-clock: the other session sees the revoke when Postgres has committed it
      while (!settled && (await open())) await Bun.sleep(10);
      // real-clock: a migration that did not wait for it would be over by then
      await Bun.sleep(300);
      expect(settled).toBe(false);
      await run(by, 'commit');
      expect(await upgrading).toMatchObject(refusal);
      expect(await applied()).toEqual({ recorded: 0, made: null });
      expect(await open()).toBe(false);
      // Taken away, as the error asks, it goes on.
      await run(app, 'drop function matches');
      expect(await upgrade()).toMatchObject({ applied: [{ id: next.id }] });
    });

    test('so does what was made and committed after the first look', async () => {
      // The revoke waits for whoever changes the same rights, and has looked by then.
      const holder = database.as(database.owner);
      await run(holder, 'begin', `grant usage on schema public to ${database.tool}`);
      const upgrading = upgrade();
      const waiting = async (): Promise<boolean> =>
        (
          await database.server.query(
            raw(
              `select from pg_stat_activity where datname = '${database.name}' and wait_event_type = 'Lock'`,
            ),
          )
        ).length > 0;
      // real-clock: Postgres queues the revoke, in another process
      while (!(await waiting())) await Bun.sleep(10);
      await run(app, PLANTED);
      await run(holder, 'rollback');
      expect(await upgrading).toMatchObject(refusal);
      expect(await applied()).toEqual({ recorded: 0, made: null });
    });

    test('a transaction the app never ends is named, within the bound of a lock', async () => {
      await run(app, 'begin', 'select 1');
      const outcome = await upgrade(100);
      expect(outcome).toMatchObject({ code: 'X_DB_LOCK_TIMEOUT' });
      const pid = await app.one<{ pid: number }>(raw('select pg_backend_pid() as pid'));
      expect(String(outcome instanceof Error ? outcome.cause : '')).toContain(
        `${database.serving} (pid ${String(pid?.pid)})`,
      );
      expect(await applied()).toEqual({ recorded: 0, made: null });
      await run(app, 'commit');
      expect(await upgrade()).toMatchObject({ applied: [{ id: next.id }] });
    });

    test('nobody waits for a role of no part in the app, or for a backup that only reads', async () => {
      const [tool, backup] = [database.as(database.tool), database.as()];
      for (const session of [tool, backup]) await run(session, 'begin', 'select 1');
      expect(await upgrade(100)).toMatchObject({ applied: [{ id: next.id }] });
      for (const session of [tool, backup]) await run(session, 'commit');
    });

    test('a migrator that cannot close the schema goes on beside an open transaction', async () => {
      await run(
        database.server,
        'alter schema public owner to pg_database_owner',
        `grant create on schema public to ${database.owner}`,
      );
      await run(app, 'begin', 'select 1');
      expect(await upgrade(100)).toMatchObject({ applied: [{ id: next.id }] });
      await run(app, 'commit');
    });
  },
);
