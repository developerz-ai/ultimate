// A retry that waits on its row while a cancel and its refund commit: the statement reads the run's steps
// from the moment it began, and the row it then locks is newer. Two sessions of a real server, because the
// embedded one has a single one. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import type { JobDriver } from './driver';
import { postgresJobDriver } from './driver-pg';
import { SQL_JOBS_TABLE } from './driver-pg-ddl';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const PROBE_DB = probeDatabaseName('x_jobs_requeue_race_live');

describe.skipIf(url === '')('live · postgres · a retry beside a cancel', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let driver: JobDriver;

  beforeAll(async () => {
    admin = postgresClient({ url, role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    const own = new URL(url);
    own.pathname = `/${PROBE_DB}`;
    client = postgresClient({ url: own.toString(), role: 'web', profile: { max: 3 } });
    for (const statement of SQL_JOBS_TABLE.split(';')) {
      if (statement.trim().length > 0) await client.execute(raw(statement));
    }
    driver = postgresJobDriver({
      executor: { query: (text, values) => client.query({ text, values }) },
    });
  }, 60_000);

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  /** A charged run that ended as `ended`; `retry` waits on its row until a cancel has undone it. */
  const besideACancel = async <T>(
    ended: 'dead' | 'cancelled',
    retry: (id: string) => Promise<T> | undefined,
  ) => {
    await client.execute(raw('truncate x_jobs, x_job_steps'));
    const { id, runId } = await driver.enqueue({
      ...{ name: 'order', queue: 'default', input: {}, idempotencyKey: 'k', maxAttempts: 1 },
    });
    using session = await client.reserve();
    const run = (text: string, values: readonly unknown[] = []) => session.query({ text, values });
    const completed = `insert into x_job_steps (run_id, name, status, output, started_at)
                       values ($1, $2, 'completed', $3::jsonb, now())`;
    await run(completed, [runId, 'charge', '"paid"']);
    await run('update x_jobs set state = $2 where id = $1::uuid', [id, ended]);
    await run('begin');
    await run(`update x_jobs set state = 'cancelled', updated_at = now() where id = $1`, [id]);
    const retried = Promise.resolve(retry(id));
    retried.catch(() => undefined);
    const waiting = `select count(*)::int as n from pg_stat_activity
                      where datname = current_database() and wait_event_type = 'Lock'`;
    for (let looks = 0; ; looks += 1) {
      const [row] = await client.query<{ n: number }>({ text: waiting, values: [] });
      if ((row?.n ?? 0) > 0) break;
      if (looks > 5_000) expect.unreachable('the retry never waited for the row');
    }
    await run(completed, [runId, 'unwinding', '{"error":"stopped","cancelled":true}']);
    await run(completed, [runId, 'compensate:charge', 'null']);
    await run('commit');
    const steps = async () => (await driver.steps.list(runId)).map((step) => step.name);
    return { answer: await retried, steps };
  };

  for (const ended of ['dead', 'cancelled'] as const) {
    test(`of a run that had ended ${ended}: the refunded charge is made anew`, async () => {
      const { answer, steps } = await besideACancel(ended, (id) => driver.introspect?.requeue(id));
      expect(answer?.state).toBe('ready');
      // Forward again, with neither the charge nor its undo on record.
      expect(await steps()).toEqual([]);
    });
  }

  test('in bulk: the run is left for the next call, which says so and moves it whole', async () => {
    const retry = () => driver.introspect?.requeueMany({ state: 'cancelled' });
    const { answer, steps } = await besideACancel('cancelled', retry);
    expect(answer).toEqual({ affected: 0, remaining: 1 });
    expect(await retry()).toEqual({ affected: 1, remaining: 0 });
    expect(await steps()).toEqual([]);
  });
});
