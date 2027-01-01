// Switching retention on over a trail that is years long, on a real server: every audited request goes on writing
// while the index is built, and a build that was cut off is made good by the next boot.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type PgExecutor, probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import {
  dbExecutor,
  type PostgresClient,
  postgresClient,
  raw,
  withTransaction,
} from '@ultimat3/db';
import { adminAuditPurgeTarget, prepareAdminAuditRetention } from './audit-retention';
import { ADMIN_AUDIT_RETENTION_INDEX } from './audit-retention-index';
import { SQL_ADMIN_AUDIT_TABLE } from './audit-schema';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const NAME = probeDatabaseName('x_admin_retention_index');
const SETUP_MS = 60_000;
const DAY = 86_400_000;

/** `rows` entries a minute apart, the newest now. Sixty thousand are past the 8 MB a plain build stops at. */
const seed = (rows: number): string => `insert into x_admin_audit
    (id, at, request_id, actor_id, actor_roles, operation, kind, entity, permission, outcome, reason, diff)
  select gen_random_uuid(), now() - n * interval '1 minute', 'r' || n, 'admin', '["admin"]', 'update', 'operation',
         'posts', 'posts:write', 'allowed', 'granted', '[]' from generate_series(1, ${rows}) n`;

describe.skipIf(url === '')('live · postgres · the audit retention index', () => {
  let admin: PostgresClient;
  let app: PostgresClient;
  let other: PostgresClient;

  const connect = (applicationName: string): PostgresClient => {
    const own = new URL(url);
    own.pathname = `/${NAME}`;
    return postgresClient({ url: own.href, role: 'web', applicationName, profile: { max: 4 } });
  };
  const valid = async (): Promise<boolean | null> =>
    (
      await other.one<{ readonly valid: boolean }>(
        raw(`select indisvalid as valid from pg_index
              where indexrelid = to_regclass('${ADMIN_AUDIT_RETENTION_INDEX}')`),
      )
    )?.valid ?? null;
  const becomes = async (wanted: boolean | null): Promise<boolean> => {
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      if ((await valid()) === wanted) return true;
      await Bun.sleep(10); // real-clock: a build inside Postgres, which no fake timer moves
    }
    return false;
  };
  const sweep = async (): Promise<number> => {
    const executor: PgExecutor = dbExecutor(() => app);
    const target = adminAuditPurgeTarget(executor, { auditRetentionMs: DAY });
    if (target === undefined) return expect.unreachable('retention is on');
    // The database dated the rows, and a suite's own clock is frozen.
    const row = await other.one<{ readonly ms: number }>(
      raw('select (extract(epoch from now()) * 1000)::float8 as ms'),
    );
    return await target.purgeExpired(Math.round(row?.ms ?? 0));
  };
  /** A transaction older than the build, which waits for it: as long as this is open, so is that. */
  const older = async () => {
    const [begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const open = withTransaction(
      async (tx) => {
        await tx.query(raw('select count(*) from x_admin_audit'));
        begun.resolve();
        await go.promise;
      },
      { client: other, isolation: 'repeatable read' },
    );
    await begun.promise;
    return async () => {
      go.resolve();
      await open;
    };
  };

  beforeAll(async () => {
    admin = postgresClient({ url, role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${NAME} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      NAME,
    );
    await admin.execute(raw(`create database ${NAME}`));
    app = connect('retention-app');
    other = connect('retention-other');
    for (const statement of SQL_ADMIN_AUDIT_TABLE.split(';')) {
      if (statement.trim() !== '') await other.execute(raw(statement));
    }
  }, SETUP_MS);
  afterAll(async () => {
    await app.close();
    await other.close();
    await admin.execute(raw(`drop database if exists ${NAME} with (force)`));
    await admin.close();
  });
  beforeEach(async () => {
    await other.execute(raw(`drop index if exists ${ADMIN_AUDIT_RETENTION_INDEX}`));
    await other.execute(raw('truncate x_admin_audit'));
  });

  test(
    'a large trail is written to all the while, and swept once the index is there',
    async () => {
      await other.execute(raw(seed(60_000)));
      const end = await older();
      await prepareAdminAuditRetention(app);
      expect(await becomes(false)).toBe(true);
      // What every audited request does. Behind a plain build it waits until that is done.
      await withTransaction(
        async (tx) => {
          await tx.execute(raw("set local lock_timeout = '1s'"));
          await tx.execute(raw(seed(1)));
        },
        { client: other },
      );
      // Nothing to read by yet, and a pass over the whole trail is not made instead.
      expect(await sweep()).toBe(0);
      await end();
      expect(await becomes(true)).toBe(true);
      expect(await sweep()).toBe(50_000);
    },
    SETUP_MS,
  );

  test(
    'a build that was cut off is dropped and made again by the next boot',
    async () => {
      await other.execute(raw(seed(60_000)));
      const end = await older();
      await prepareAdminAuditRetention(app);
      expect(await becomes(false)).toBe(true);
      // The pod is killed.
      await admin.execute(
        raw(`select pg_terminate_backend(pid) from pg_stat_activity
              where application_name = 'retention-app' and query like 'create index concurrently%'`),
      );
      await end();
      expect(await valid()).toBe(false);
      await prepareAdminAuditRetention(app);
      expect(await becomes(true)).toBe(true);
      // And after that no boot has anything to do, nor waits for whoever holds the table.
      await withTransaction(
        async (tx) => {
          await tx.execute(raw('lock table x_admin_audit in access exclusive mode'));
          await prepareAdminAuditRetention(app);
        },
        { client: other },
      );
    },
    SETUP_MS,
  );

  test(
    'a small one is there before the first sweep, also where a broken one stood',
    async () => {
      await other.execute(raw(seed(10)));
      // A backup is running, and reads the trail for as long as it likes.
      const end = await older();
      await prepareAdminAuditRetention(app);
      expect(await valid()).toBe(true);
      await end();
      await other.execute(raw(`drop index ${ADMIN_AUDIT_RETENTION_INDEX}`));
      await other.execute(
        raw(
          `create index concurrently ${ADMIN_AUDIT_RETENTION_INDEX} on x_admin_audit (actor_class, at, id)`,
        ),
      );
      await other.execute(
        raw(`update pg_index set indisvalid = false
              where indexrelid = to_regclass('${ADMIN_AUDIT_RETENTION_INDEX}')`),
      );
      expect(await valid()).toBe(false);
      await prepareAdminAuditRetention(app);
      expect(await valid()).toBe(true);
    },
    SETUP_MS,
  );

  // Last: the second server goes on asking for its turn after this is over, and finds nothing to do.
  test(
    'of two servers that boot at once one builds it, small or large, and neither fails',
    async () => {
      const boots = () =>
        Promise.all([prepareAdminAuditRetention(app), prepareAdminAuditRetention(other)]);
      await other.execute(raw(seed(10)));
      await boots();
      expect(await valid()).toBe(true);
      await other.execute(raw(`drop index ${ADMIN_AUDIT_RETENTION_INDEX}`));
      await other.execute(raw(seed(60_000)));
      await boots();
      expect(await becomes(true)).toBe(true);
    },
    SETUP_MS,
  );
});
