// The inbox's idempotent `add` racing a concurrent writer of the same notification, on a real
// server and two connections: under READ COMMITTED the conflict wait ends AFTER the statement's
// snapshot was taken, so the statement's own fallback select cannot see the row it conflicted
// with, and the store has to look again. The retention sweep waits the same way, for a reader. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { SQL } from 'bun';
import { postgresInboxStore, SQL_NOTIFY_INBOX_MARK_READ, SQL_NOTIFY_INBOX_TABLE } from './inbox-pg';
import { PURGE_BATCH } from './purge-batches';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_inbox_live');
const WINNER = '00000000-0000-7000-8000-0000000000a1';
const LOSER = '00000000-0000-7000-8000-0000000000b2';

const probeUrl = (): string => {
  const parsed = new URL(url ?? 'postgres://localhost/postgres');
  parsed.pathname = `/${PROBE_DB}`;
  return parsed.toString();
};

const executorOf = (sql: SQL): PgExecutor => ({
  query: async <R>(text: string, params: readonly unknown[]) =>
    (await sql.unsafe(text, [...params])) as R[],
});

describe.skipIf(!hasPostgres)('live · postgres · the inbox under a concurrent writer', () => {
  let admin: SQL;
  let writer: SQL;
  let racer: SQL;

  beforeAll(async () => {
    admin = new SQL(url ?? '');
    // What a run that was cut off left on the server: its `afterAll` never came.
    await sweepProbeDatabases(executorOf(admin), PROBE_DB);
    await admin.unsafe(`create database ${PROBE_DB}`);
    writer = new SQL({ url: probeUrl(), max: 1 });
    racer = new SQL({ url: probeUrl(), max: 1 });
    await writer.unsafe(SQL_NOTIFY_INBOX_TABLE);
  });

  afterAll(async () => {
    await writer?.close();
    await racer?.close();
    await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin?.close();
  });

  /** Until the racer is WAITING on the writer's row lock — a round trip per look, no timer. */
  const racerWaits = async (): Promise<void> => {
    for (let look = 0; look < 1_000; look += 1) {
      const waiting = (await admin.unsafe(
        `select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
        [PROBE_DB],
      )) as unknown[];
      if (waiting.length > 0) return;
    }
    expect.unreachable('the racer never waited for the writer');
  };

  test('the row answered is the row in the table, never an id that was never written', async () => {
    const tx = await writer.reserve();
    await tx.unsafe('begin');
    await tx.unsafe(
      `insert into x_notify_inbox (id, recipient, notifier, key, params, created_at)
       values ($1, 'ana', 'post.liked', 'k1', '{}', now())`,
      [WINNER],
    );
    const store = postgresInboxStore({ executor: executorOf(racer), newId: () => LOSER });
    const added = store.add({
      recipient: 'ana',
      notifier: 'post.liked',
      key: 'k1',
      params: {},
      createdAt: new Date('2026-11-12T09:00:00Z'),
    });
    await racerWaits();
    await tx.unsafe('commit');
    tx.release();
    const row = await added;
    expect(row.id).toBe(WINNER);
    // Of this message alone: the tests of this file share the table, and come in any order.
    const stored = (await writer.unsafe(
      "select id from x_notify_inbox where recipient = 'ana'",
    )) as { id: string }[];
    expect(stored.map((r) => r.id)).toEqual([WINNER]);
  });

  test('a message opened while the sweep waits for it is read, and stays', async () => {
    const written = new Date('2026-10-01T09:00:00Z');
    const opened = new Date('2026-11-12T09:00:00Z');
    const store = postgresInboxStore({ executor: executorOf(racer) });
    const message = { recipient: 'eve', notifier: 'post.liked', params: {}, createdAt: written };
    const one = await store.add({ ...message, key: 'opened' });
    await store.add({ ...message, key: 'unopened' });
    const tx = await writer.reserve();
    await tx.unsafe('begin');
    await tx.unsafe(SQL_NOTIFY_INBOX_MARK_READ, ['eve', `{${one.id}}`, opened]);
    const purged = store.purgeBefore({ unread: new Date('2026-11-01T00:00:00Z') });
    await racerWaits();
    await tx.unsafe('commit');
    tx.release();
    expect(await purged).toBe(1);
    const left = await store.list({ recipient: 'eve' });
    expect(left.map((row) => [row.key, row.readAt])).toEqual([['opened', opened]]);
  });

  // One less than a full batch read as "that was all": a backlog of months then lost the rest of the
  // hour's pass to the first person who opened a message. Two are opened, of one more than a batch: it may
  // take the rows in any order, and can leave one of them out but not both.
  test('a message opened in the middle of a full batch does not end the pass', async () => {
    const before = new Date('2026-11-01T00:00:00Z');
    await writer.unsafe(
      `insert into x_notify_inbox (id, recipient, notifier, key, params, created_at)
       select gen_random_uuid(), 'zoe', 'post.liked', n::text, '{}', '2026-10-01T09:00:00Z'
       from generate_series(0, $1::int) n`,
      [PURGE_BATCH],
    );
    const opened = (await writer.unsafe(
      "select id from x_notify_inbox where recipient = 'zoe' and key in ('0', '1')",
    )) as { id: string }[];
    const ids = `{${opened.map(({ id }) => id).join()}}`;
    const tx = await writer.reserve();
    await tx.unsafe('begin');
    await tx.unsafe(SQL_NOTIFY_INBOX_MARK_READ, ['zoe', ids, before]);
    const store = postgresInboxStore({ executor: executorOf(racer) });
    const purged = store.purgeBefore({ unread: before });
    await racerWaits();
    await tx.unsafe('commit');
    tx.release();
    expect(await purged).toBe(PURGE_BATCH - 1);
    const left = await store.list({ recipient: 'zoe' });
    expect(left.map((row) => row.key).sort()).toEqual(['0', '1']);
  });
});
