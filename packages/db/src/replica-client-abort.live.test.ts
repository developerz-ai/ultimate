// A visitor who hangs up during a read on a real standby: the standby's backend is freed, nothing
// runs on the primary, and the standby stays in service. Needs `TEST_STANDBY_URL` (the test
// services' `postgres-standby`); unset, it skips, named.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { type DbClient, type PostgresClient, postgresClient } from './client';
import { replicatedClient } from './replica-client';
import { withReplicaReads } from './replica-scope';
import { type SqlFragment, sql } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const standbyUrl = Bun.env['TEST_STANDBY_URL'];
const hasStandby =
  typeof url === 'string' &&
  url.length > 0 &&
  typeof standbyUrl === 'string' &&
  standbyUrl.length > 0;

describe.skipIf(!hasStandby)('live · standby · a visitor who leaves mid-read', () => {
  let primary: PostgresClient;
  let standby: PostgresClient;
  let watcher: PostgresClient;

  beforeAll(() => {
    primary = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    standby = postgresClient({ url: standbyUrl ?? '', role: 'web', profile: { max: 1 } });
    watcher = postgresClient({ url: standbyUrl ?? '', role: 'web', profile: { max: 1 } });
  });

  afterAll(async () => {
    await Promise.all([primary.close(), standby.close(), watcher.close()]);
  });

  /** How many backends of the standby are inside the sleep carrying `mark`. */
  const running = async (mark: string): Promise<number> => {
    const row = await watcher.one<{ n: number }>(
      sql`select count(*)::int as n from pg_stat_activity where state = 'active' and pid <> pg_backend_pid() and query like ${`%${mark}%`}`,
    );
    return row?.n ?? 0;
  };

  test('four in a row are X_ABORTED, the primary is sent nothing, and the next read is the standby`s', async () => {
    const onPrimary: string[] = [];
    const watched: DbClient = {
      query: <T>(fragment: SqlFragment) => {
        onPrimary.push(fragment.text);
        return primary.query<T>(fragment);
      },
      one: <T>(fragment: SqlFragment) => primary.one<T>(fragment),
      execute: (fragment: SqlFragment) => primary.execute(fragment),
    };
    const client = replicatedClient(watched, standby);
    for (let visitor = 0; visitor < 4; visitor += 1) {
      const mark = `leaver_${crypto.randomUUID().slice(0, 8)}`;
      const controller = new AbortController();
      const reading = runWithContext(ctxOf({ signal: controller.signal }), () =>
        withReplicaReads(() =>
          client.query({ text: `select pg_sleep(20) as ${mark}`, values: [] }),
        ),
      ).then(
        () => 'answered',
        (error: { readonly code?: string }) => error.code,
      );
      // Each poll is a round trip, so the wait is the server's: an abort before the send is no test.
      for (let poll = 0; poll < 5_000 && (await running(mark)) === 0; poll += 1);
      controller.abort();
      expect(await reading).toBe('X_ABORTED');
      expect(await running(mark)).toBe(0);
    }
    expect(onPrimary).toEqual([]);
    expect(client.stats).toEqual({ replica: 0, primary: 0, fallbacks: 0, parked: false });
    const answer = await withReplicaReads(() =>
      client.query<{ standby: boolean }>(sql`select pg_is_in_recovery() as standby`),
    );
    expect(answer).toEqual([{ standby: true }]);
  }, 30_000);
});
