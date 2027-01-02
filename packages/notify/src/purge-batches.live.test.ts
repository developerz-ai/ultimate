// The ledger's and the digest windows' sweep beside a run that still works on one of the rows it picked,
// on a real Postgres: the row stays, or is gone by the run's own hand, and the pass goes on to the rest.
// The inbox's is in `inbox-pg.live.test.ts`. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { SQL } from 'bun';
import { DIGEST_PURGE_BATCH, postgresDigestStore, SQL_NOTIFY_DIGESTS_TABLE } from './digest-pg';
import { postgresDeliveryLedger, SQL_NOTIFY_DELIVERIES_TABLE } from './ledger-pg';
import { PURGE_BATCH } from './purge-batches';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_purge_live');
const DAY_MS = 86_400_000;
const NOW = new Date('2026-12-30T09:00:00Z');
const OLD = new Date(NOW.getTime() - 30 * DAY_MS);

const executorOf = (sql: SQL): PgExecutor => ({
  query: async <R>(text: string, params: readonly unknown[]) =>
    (await sql.unsafe(text, [...params])) as R[],
});

interface Swept {
  readonly name: string;
  readonly batch: number;
  /** `$1 + 1` rows that are all due, the oldest named `0`. */
  readonly fill: string;
  /** What a run does to the oldest. */
  readonly work: string;
  readonly left: string;
  readonly stays: readonly string[];
  sweep(executor: PgExecutor): Promise<number>;
}

const TABLES: readonly Swept[] = [
  {
    name: 'a delivery claimed again',
    batch: PURGE_BATCH,
    fill: `insert into x_notify_deliveries (notifier, key, channel, status, at)
           select 'weekly', n::text, 'sms', 'failed', $2::timestamptz + n * interval '1 ms'
           from generate_series(0, $1::int) n`,
    work: `update x_notify_deliveries set status = 'sending', at = '${NOW.toISOString()}' where key = '0'`,
    left: 'select key from x_notify_deliveries',
    stays: ['0'],
    sweep: (executor) => postgresDeliveryLedger({ executor }).purgeExpired(NOW.getTime()),
  },
  {
    name: 'a window its own flush drains',
    batch: DIGEST_PURGE_BATCH,
    fill: `insert into x_notify_digests (recipient, notifier, channel, group_key, ends_at, events)
           select n::text, 'weekly', 'sms', 'weekly', $2::timestamptz + n * interval '1 ms', '[]'
           from generate_series(0, $1::int) n`,
    work: "delete from x_notify_digests where recipient = '0'",
    left: 'select recipient as key from x_notify_digests',
    stays: [],
    sweep: (executor) => postgresDigestStore({ executor }).purgeExpired(NOW.getTime()),
  },
];

describe.skipIf(!hasPostgres)('live · postgres · a sweep beside a run that is at work', () => {
  let admin: SQL;
  let run: SQL;
  let sweeper: SQL;

  beforeAll(async () => {
    admin = new SQL({ url: url ?? '', max: 1 });
    await sweepProbeDatabases(executorOf(admin), PROBE_DB);
    await admin.unsafe(`create database ${PROBE_DB}`);
    const probe = new URL(url ?? '');
    probe.pathname = `/${PROBE_DB}`;
    run = new SQL({ url: probe.toString(), max: 1 });
    sweeper = new SQL({ url: probe.toString(), max: 1 });
    await run.unsafe(SQL_NOTIFY_DELIVERIES_TABLE);
    await run.unsafe(SQL_NOTIFY_DIGESTS_TABLE);
  });

  afterAll(async () => {
    await run?.close();
    await sweeper?.close();
    await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin?.close();
  });

  /** Until the sweep is WAITING for the run's row lock: a round trip per look, no timer. */
  const sweepWaits = async (): Promise<void> => {
    for (let look = 0; look < 2_000; look += 1) {
      const waiting = (await admin.unsafe(
        `select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
        [PROBE_DB],
      )) as unknown[];
      if (waiting.length > 0) return;
    }
    expect.unreachable('the sweep never waited for the run');
  };

  test.each(TABLES)('$name ends no pass', async ({ batch, fill, work, left, stays, sweep }) => {
    await run.unsafe(fill, [batch, OLD]);
    await run.unsafe('begin');
    await run.unsafe(work);
    const swept = sweep(executorOf(sweeper));
    await sweepWaits();
    await run.unsafe('commit');
    expect(await swept).toBe(batch);
    const rows = (await run.unsafe(left)) as { key: string }[];
    expect(rows.map((row) => row.key)).toEqual([...stays]);
  });
});
