// What is enqueued behind a cancelled run, against another session of a real server: the first request
// recorded while the write that ends the run waits on its lock, held open in a transaction to widen a
// window of microseconds; and a publish repeated by a second relay, held up between two of its reads.
// Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases, uuidV7 } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import type { ClaimedJob, EnqueueRequest, JobDriver } from './driver';
import { claimOf } from './driver';
import { postgresJobDriver } from './driver-pg';
import { SQL_ENQUEUE_AFTER_CANCEL } from './driver-pg-enqueue-sql';
import { SQL_FIND_LIVE_BY_KEY, SQL_JOBS_TABLE } from './driver-pg-sql';
import { UNWINDING_STEP } from './errors-saga';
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

  const done = (row: ClaimedJob, name: string, event?: string, output?: unknown) =>
    driver.steps.put(
      {
        runId: row.runId,
        name,
        status: 'completed',
        startedAt: 1,
        completedAt: 1,
        attempts: 1,
        ...(event === undefined ? {} : { event }),
        ...(output === undefined ? {} : { output }),
      },
      { job: row.name, jobId: row.id, ...claimOf(row) },
    );

  const order = (id: string, v: number): EnqueueRequest => ({
    id,
    name: 'checkout',
    queue: 'default',
    input: { v },
    idempotencyKey: 'o-1',
    tenantId: TENANT,
    maxAttempts: 9,
  });

  /** The due run, charged and cancelled: on its way out, its undo still owed. */
  async function cancelledRun(unwinding?: 'unwinding'): Promise<void> {
    const run = await claimOne();
    await done(run, 'charge', OWES_UNDO);
    if (unwinding !== undefined) await done(run, UNWINDING_STEP, undefined, { error: 'no stock' });
    await driver.nack(run.id, { ...claimOf(run), delayMs: 0, error: 'no stock' });
    await driver.tenantJobs?.cancel({ jobId: run.id, tenantId: TENANT });
  }

  /** The cancelled run's undo attempt, the undo just recorded: one write from its end. */
  async function undone(): Promise<ClaimedJob> {
    const undo = await claimOne();
    await done(undo, 'compensate:charge');
    return undo;
  }

  async function undoneRun(): Promise<ClaimedJob> {
    await driver.enqueue(order(uuidV7(), 1));
    await cancelledRun();
    return undone();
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

  /** The driver on a session held up once, between the reads of an enqueue, while `meanwhile` runs. */
  const heldUp = (meanwhile: () => Promise<unknown>): JobDriver => {
    let held = false;
    const query = async <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> => {
      if (text === SQL_FIND_LIVE_BY_KEY && !held) {
        held = true;
        await meanwhile();
      }
      return executor.query<R>(text, values);
    };
    return postgresJobDriver({ executor: { query } });
  };

  /** What runs once the undo of the cancelled run has ended. */
  const afterUndo = async (): Promise<ClaimedJob> => {
    const undo = await undone();
    await driver.tenantJobs?.cancel({ jobId: undo.id, tenantId: TENANT });
    return claimOne();
  };

  // Two relays publish one staged row, the second held up between its reads: it saw no job under the
  // row's id and meets, a moment later, a run a cancel is undoing. Recorded there all the same, the
  // job that already existed stood in the edit's place, and the edit was answered and never run.
  const MEANWHILE = {
    'that job is the cancelled run': () => cancelledRun('unwinding'),
    'that job has run, and a later one is cancelled': async () => {
      const ran = await claimOne();
      await driver.ack(ran.id, claimOf(ran));
      await driver.enqueue(order(uuidV7(), 9));
      await cancelledRun();
    },
  };

  for (const [name, meanwhile] of Object.entries(MEANWHILE)) {
    test(`a publish repeated across a cancel, ${name}: the edit sent next runs`, async () => {
      const [stagedId, editId] = [uuidV7(), uuidV7()];
      const staged = order(stagedId, 1);
      await driver.enqueue(order(uuidV7(), 0));
      const holder = await claimOne();
      const late = heldUp(async () => {
        await driver.ack(holder.id, claimOf(holder));
        await driver.enqueue(staged);
        await meanwhile();
      });
      expect(await late.enqueue(staged)).toMatchObject({ id: stagedId, deduped: true });

      expect(await driver.enqueue(order(editId, 2))).toMatchObject({ id: editId, deduped: false });
      const next = await afterUndo();
      expect([next.id, next.input]).toEqual([editId, { v: 2 }]);
    });
  }

  test('an older debounce held up behind a newer one never puts its input back', async () => {
    const debounce = (id: string, v: number): EnqueueRequest => ({
      ...order(id, v),
      onConflict: 'replace',
    });
    await driver.enqueue(order(uuidV7(), 1));
    await cancelledRun();
    const [older, newer] = [uuidV7(), uuidV7()];
    const late = heldUp(() => driver.enqueue(debounce(newer, 3)));
    expect(await late.enqueue(debounce(older, 2))).toMatchObject({ deduped: true });
    const next = await afterUndo();
    expect([next.id, next.input]).toEqual([newer, { v: 3 }]);
  });
});
