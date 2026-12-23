// The FIRST request recorded behind a cancelled run, against the write that ends that run, on two
// sessions of a real server: the ending is already waiting on the row lock when the record commits,
// so its snapshot does not hold it. Held open in a transaction to widen a window of microseconds —
// what the embedded database cannot show, running one statement at a time. Skips unless
// `TEST_DATABASE_URL`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases, uuidV7 } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import type { ClaimedJob, JobDriver } from './driver';
import { claimOf } from './driver';
import { postgresJobDriver } from './driver-pg';
import { SQL_ENQUEUE_AFTER_CANCEL } from './driver-pg-enqueue-sql';
import { SQL_JOBS_TABLE } from './driver-pg-sql';
import { OWES_UNDO } from './steps-owed';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_jobs_next_run_live');
const TENANT = 't-1';

const probeUrl = (): string => {
  const parsed = new URL(url ?? 'postgres://localhost/postgres');
  parsed.pathname = `/${PROBE_DB}`;
  return parsed.toString();
};

describe.skipIf(!hasPostgres)('live · postgres · a next run recorded as its run ends', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let executor: PgExecutor;
  let driver: JobDriver;

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    client = postgresClient({ url: probeUrl(), role: 'web', profile: { max: 4 } });
    for (const statement of SQL_JOBS_TABLE.split(';')) {
      if (statement.trim().length > 0) await client.execute(raw(statement));
    }
    executor = {
      query: <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> =>
        client.query<R>({ text, values }),
    };
    driver = postgresJobDriver({ executor });
  });

  beforeEach(async () => {
    await executor.query('delete from x_job_steps', []);
    await executor.query('delete from x_jobs', []);
  });

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  const claimOne = async (): Promise<ClaimedJob> => {
    const [row] = await driver.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'w',
    });
    return row ?? expect.unreachable('a row was claimable');
  };

  const done = (row: ClaimedJob, name: string, event?: string) =>
    driver.steps.put(
      {
        runId: row.runId,
        name,
        status: 'completed',
        startedAt: 1,
        completedAt: 1,
        attempts: 1,
        ...(event === undefined ? {} : { event }),
      },
      { job: row.name, jobId: row.id, ...claimOf(row) },
    );

  /** A cancelled run on its undo attempt, the undo just recorded: one write from its end. */
  async function undoneRun(): Promise<ClaimedJob> {
    await driver.enqueue({
      name: 'checkout',
      queue: 'default',
      input: { v: 1 },
      idempotencyKey: 'o-1',
      tenantId: TENANT,
      maxAttempts: 9,
    });
    const first = await claimOne();
    await done(first, 'charge', OWES_UNDO);
    await driver.nack(first.id, { ...claimOf(first), delayMs: 0, error: 'no stock' });
    await driver.tenantJobs?.cancel({ jobId: first.id, tenantId: TENANT });
    const undo = await claimOne();
    await done(undo, 'compensate:charge');
    return undo;
  }

  const ENDINGS = {
    'its last undo refused for good': (row: ClaimedJob) =>
      driver.nack(row.id, { ...claimOf(row), delayMs: 0, error: 'x', deadLetter: true }),
    'its undo done, the row cancelled': (row: ClaimedJob) =>
      driver.tenantJobs?.cancel({ jobId: row.id, tenantId: TENANT }),
  };

  for (const [name, end] of Object.entries(ENDINGS)) {
    test(`${name}: what was recorded while the ending waited is started by it`, async () => {
      const undo = await undoneRun();
      const [id, runId] = [uuidV7(), uuidV7()];
      using session = await client.reserve();
      const tx = <R>(text: string, values: readonly unknown[] = []) =>
        session.query<R>({ text, values });
      await tx('begin');
      const recorded = await tx<{ id: string }>(SQL_ENQUEUE_AFTER_CANCEL, [
        ...[id, 'checkout', 'default', '{"v":2}', 'o-1', runId, 9, 1, TENANT, null, null, null],
        false,
      ]);
      expect(recorded.map((row) => row.id)).toEqual([id]);

      const ending = Promise.resolve(end(undo));
      // Until the ending is parked on the row this session holds: every look is a round trip.
      const parked = `select count(*)::int as n from pg_stat_activity
                       where datname = current_database() and wait_event_type = 'Lock'`;
      let waiting = 0;
      for (let looks = 0; looks < 2_000 && waiting === 0; looks += 1) {
        waiting = (await executor.query<{ n: number }>(parked, []))[0]?.n ?? 0;
      }
      expect(waiting).toBe(1);
      await tx('commit');
      await ending;

      const next = await claimOne();
      expect([next.id, next.runId, next.input]).toEqual([id, runId, { v: 2 }]);
    });
  }
});
