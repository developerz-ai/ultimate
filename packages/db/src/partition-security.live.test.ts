// The partition function against the serving role on a real Postgres, as production has it: two
// roles the operator named, each logged in as itself, `x_app` nowhere in it. The function finds the
// serving role by its INSERT on the table. In a database of its own. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresClient } from './client';
import { monthPartition } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { openPartitionDatabase, type PartitionDatabase } from './partition-live-fixture';
import { PARTITION_PROOFS, securedEvents, serverNow } from './partition-security-fixture';
import { raw } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

describe.skipIf(!hasPostgres).each(['bypassrls', 'superuser'] as const)(
  'live · postgres · the partition function and the serving role, a migrator with %s',
  (attribute) => {
    let database: PartitionDatabase;
    let server: PostgresClient;
    let migrator: PostgresClient;
    let app: PostgresClient;

    beforeAll(async () => {
      database = await openPartitionDatabase(url ?? '', attribute);
      ({ server, migrator, app } = database);
    });
    afterAll(() => database?.close());

    for (const [name, prove] of Object.entries(PARTITION_PROOFS)) {
      test(name, () => prove(database.seat));
    }

    test('closing older partitions never deadlocks a reader that goes from one to the next', async () => {
      const now = await serverNow(app);
      const at = (months: number): string =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, 9)).toISOString();
      const [first, second] = [0, 1].map((months) => monthPartition('events', now, months));
      // As an older release left them.
      for (const part of [first, second]) {
        await migrator.execute(raw(`alter table "${part}" disable row level security`));
      }
      const reader = database.as(database.owner);
      const read = (months: number) =>
        reader.query(raw(`select count(*) from events where at = '${at(months)}'`));
      await reader.execute(raw('begin'));
      await read(1);
      const closing = maintainPartitions(app, securedEvents, now);
      const waiting = async (): Promise<boolean> =>
        (
          await server.one<{ n: number }>(
            raw(`select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database
            where d.datname = '${database.name}' and not l.granted`),
          )
        )?.n === 1;
      const until = performance.now() + 4000;
      while (!(await waiting())) {
        if (performance.now() > until) return expect.unreachable('the run never waited');
        await Bun.sleep(10); // real-clock: Postgres queues the lock, in another process
      }
      await read(0);
      await reader.execute(raw('commit'));
      expect(await closing).toEqual({ created: [], dropped: [] });
      const open = await server.query(
        raw(
          `select relname from pg_class where relname in ('${first}', '${second}') and not relrowsecurity`,
        ),
      );
      expect(open).toEqual([]);
    });

    test('a reader of the table makes the role wait its lock_timeout out and no longer', async () => {
      const reader = database.as(database.owner);
      const now = await serverNow(app);
      const last = monthPartition('events', now, 2);
      await migrator.execute(raw(`drop table "${last}"`));
      await reader.execute(raw('begin'));
      await reader.query(raw('select count(*) from events'));
      await expect(
        maintainPartitions(app, securedEvents, now, { lockTimeoutMs: 200 }),
      ).rejects.toMatchObject({ code: 'X_DB_LOCK_TIMEOUT' });
      await reader.execute(raw('rollback'));
      expect((await maintainPartitions(app, securedEvents, now)).created).toEqual([last]);
    });
  },
);
