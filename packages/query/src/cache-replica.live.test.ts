// A cache fill right after a bust, against a real standby whose replay is PAUSED: the committed row
// is not on it, so an entry filled from it would keep the old one. Needs `TEST_STANDBY_URL` (the
// test services' `postgres-standby`); unset, it skips, named. The pause is the whole standby's, so
// it lasts for this one test and is always resumed.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  declareTags,
  invalidateTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { ctxOf } from '@ultimat3/core';
import { paced } from '@ultimat3/core/test-pace';
import {
  type DbClient,
  db,
  type PostgresClient,
  parsePosition,
  postgresClient,
  primaryPosition,
  raw,
  replicatedClient,
  setDbClient,
  sql,
  withReplicaReads,
} from '@ultimat3/db';
import { readThrough } from './cache';

const url = Bun.env['TEST_DATABASE_URL'];
const standbyUrl = Bun.env['TEST_STANDBY_URL'];
const hasStandby =
  typeof url === 'string' &&
  url.length > 0 &&
  typeof standbyUrl === 'string' &&
  standbyUrl.length > 0;
const TABLE = 'x_cache_replica_live';

/** Polls until `ready`: the standby replays and pauses in its own process, on its own schedule. */
async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + paced(5_000);
  while (!(await ready())) {
    if (performance.now() > deadline) expect.unreachable(`the standby did not ${what} in time`);
    // real-clock: another process's progress
    await Bun.sleep(20);
  }
}

const caughtUp = async (primary: DbClient, standby: DbClient): Promise<void> => {
  const written = (await primaryPosition(primary)) ?? 0n;
  // An INSERT position, and only flushed WAL is sent: one more commit flushes what another session
  // wrote before it and has not committed (`packages/db/src/replica-position.live.test.ts`).
  await primary.execute(raw("select pg_logical_emit_message(true, 'x_flush', '')"));
  await until('catch up', async () => {
    const row = await standby.one<{ lsn: string | null }>(
      sql`select pg_last_wal_replay_lsn()::text as lsn`,
    );
    return (parsePosition(row?.lsn) ?? 0n) >= written;
  });
};

// At file scope: a skipped suite runs none of its own hooks, and its file is still evaluated.
const restoreTiers = isolateTiers();
const restoreTags = isolateDeclaredTags();
beforeAll(resetTiers);
afterAll(() => {
  restoreTiers();
  restoreTags();
});

describe.skipIf(!hasStandby)('live · standby · a cache fill behind a paused replay', () => {
  let primary: PostgresClient;
  let standby: PostgresClient;

  beforeAll(async () => {
    registerTier(lruTier());
    declareTags(['post']);
    primary = postgresClient({ url: url ?? '', role: 'web', profile: { max: 2 } });
    standby = postgresClient({ url: standbyUrl ?? '', role: 'web', profile: { max: 2 } });
    await primary.execute(raw(`drop table if exists ${TABLE}`));
    await primary.execute(raw(`create table ${TABLE} (id int primary key, title text not null)`));
    await primary.execute(raw(`insert into ${TABLE} values (1, 'old')`));
  });

  afterAll(async () => {
    setDbClient(undefined);
    await primary.execute(raw(`drop table if exists ${TABLE}`));
    await primary.close();
    await standby.close();
  });

  test(
    'the visitor after the bust stores the new row, and so does everyone once replay resumes',
    async () => {
      const client = replicatedClient(primary, standby);
      setDbClient(client);
      const load = () =>
        db().query<{ title: string }>(raw(`select title from ${TABLE} where id = 1`));
      const visitor = () =>
        withReplicaReads(() => readThrough(ctxOf({}), 'post:1', 300_000, load, [tag('post')]));
      try {
        await caughtUp(primary, standby);
        expect(await visitor()).toEqual([{ title: 'old' }]);
        await standby.execute(raw('select pg_wal_replay_pause()'));
        // The call only REQUESTS the pause; a record replayed after it returns would be the row.
        await until('pause', async () => {
          const row = await standby.one<{ state: string }>(
            sql`select pg_get_wal_replay_pause_state()::text as state`,
          );
          return row?.state === 'paused';
        });
        await primary.execute(raw(`update ${TABLE} set title = 'new' where id = 1`));
        await invalidateTags([tag('post')]);
        // Non-vacuity: a read that is not kept still goes to the standby, which is behind.
        expect(await withReplicaReads(load)).toEqual([{ title: 'old' }]);
        expect(await visitor()).toEqual([{ title: 'new' }]);
      } finally {
        await standby.execute(raw('select pg_wal_replay_resume()'));
      }
      await caughtUp(primary, standby);
      expect(await visitor()).toEqual([{ title: 'new' }]);
    },
    paced(20_000),
  );
});
