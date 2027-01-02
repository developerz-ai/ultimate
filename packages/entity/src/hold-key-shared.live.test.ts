// `holdKey(key, { shared: true })` on a real server: every case of `hold-key-shared-fixture.ts`,
// where the wait is the server's own. Who waits is read from `pg_locks` by the hash of the key as
// `lockKeyInput` spells it, so a shared hold on any other key is a wait nobody sees.
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  type PostgresClient,
  postgresClient,
  setDbClient,
  sql,
  withTransaction,
} from '@ultimat3/db';
import { database } from './database';
import { SHARED_ORG, sharedKeys, sharedKeyTests } from './hold-key-shared-fixture';
import { lockKeyInput } from './lock-key';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

afterAll(() => {
  clearRegistry();
});

describe.skipIf(!hasPostgres)('live · postgres · a shared hold', () => {
  let client: PostgresClient;
  /** Its own connection: the one that looks never waits for a transaction the test holds open. */
  let watcher: PostgresClient;

  beforeAll(() => {
    client = postgresClient({ url: adminUrl as string });
    watcher = postgresClient({ url: adminUrl as string });
    setDbClient(client);
  });

  afterAll(async () => {
    setDbClient(undefined);
    await Promise.all([client.close(), watcher.close()]);
  });

  const waiting = async (key: string): Promise<number> => {
    const input = runWithContext(ctxOf({ actor: userActor({ id: 'u', orgId: SHARED_ORG }) }), () =>
      lockKeyInput(sharedKeys, key, undefined),
    );
    const [row] = await watcher.query<{ n: number }>(
      sql`select count(*)::int as n from pg_locks
          where locktype = 'advisory' and not granted
            and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${input}::text, 0)`,
    );
    return row?.n ?? 0;
  };

  sharedKeyTests({
    things: () => database({ things: sharedKeys }, { driver: postgresDriver() }).things,
    tx: (work) => withTransaction(work),
    parked: async (key, count) => {
      // The database's own fact, asked one round trip at a time. The deadline is an escape, so a
      // lock nobody waits for fails by its number here.
      const deadline = performance.now() + 5_000;
      let seen = await waiting(key);
      while (seen !== count && performance.now() < deadline) seen = await waiting(key);
      expect([key, seen]).toEqual([key, count]);
    },
  });

  test('two that hold it shared and both want it alone: the server ends one, and the other has it', async () => {
    const { things } = database({ things: sharedKeys }, { driver: postgresDriver() });
    const both = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const upgrade = (mine: number): Promise<string> =>
      runWithContext(ctxOf({ actor: userActor({ id: 'u', orgId: SHARED_ORG }) }), () =>
        withTransaction(async () => {
          await things.holdKey('cycle', { shared: true });
          both[mine]?.resolve();
          await Promise.all(both.map((one) => one.promise));
          await things.holdKey('cycle');
          return 'held';
        }),
      ).catch((error: { code?: string }) => String(error.code));
    expect((await Promise.all([upgrade(0), upgrade(1)])).sort()).toEqual([
      'X_DB_SERIALIZATION_FAILURE',
      'held',
    ]);
  }, 15_000);
});
