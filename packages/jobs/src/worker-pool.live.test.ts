// A worker pool on its role default, with every job slot busy: the worker's own announce, lease
// heartbeat and outbox claim must still each get a connection. Pool = slots was the production
// shape (concurrency 4, pool 4): `X_DB_POOL_EXHAUSTED`, then `jobs.worker.announce-failed`.
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { JOBS_CONCURRENCY_DEFAULT, probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw, sql } from '@ultimat3/db';
import type { Tx } from '@ultimat3/entity';
import { postgresJobDriver } from './driver-pg';
import { SQL_JOBS_TABLE } from './driver-pg-sql';
import { postgresOutboxStore } from './outbox-pg';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_worker_pool');

/** The worker's own statements beside its jobs: announce, heartbeat, outbox claim. */
const OWN_QUERIES = 3;
/** A job id no row has: the heartbeat's statement runs and answers `false`, which is all it owes. */
const ABSENT_JOB = '00000000-0000-7000-8000-000000000000';

const probeUrl = (): string => {
  const parsed = new URL(url ?? 'postgres://localhost/postgres');
  parsed.pathname = `/${PROBE_DB}`;
  return parsed.toString();
};

/**
 * A barrier of `count`, arrived at INSIDE the checkout: each caller's first statement keeps its
 * connection until all `count` hold one, so the three are provably simultaneous rather than taking
 * turns on one spare. A caller that fails before arriving — the pool's own 1.5 s acquire deadline,
 * `X_DB_POOL_EXHAUSTED`, when a reserve of 1 or 2 is reused in turn — ABANDONS it: the holders give
 * their connections back and `met` stays false. The deadline is the pool's, never a test sleep.
 */
function barrier(count: number): { arrive(): Promise<void>; abandon(): void; met(): boolean } {
  let arrived = 0;
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let met = false;
  return {
    async arrive() {
      arrived += 1;
      if (arrived === count) {
        met = true;
        open();
      }
      await opened;
    },
    abandon: () => open(),
    met: () => met,
  };
}

/** An executor whose first statement holds its checkout across the barrier (`using` ends after it). */
function heldExecutor(pool: PostgresClient, gate: ReturnType<typeof barrier>): PgExecutor {
  let first = true;
  return {
    async query<R>(text: string, values: readonly unknown[]): Promise<readonly R[]> {
      const arriving = first;
      first = false;
      try {
        using connection = await pool.reserve();
        const rows = await connection.query<R>({ text, values });
        if (arriving) await gate.arrive();
        return rows;
      } catch (error) {
        if (arriving) gate.abandon();
        throw error;
      }
    },
  };
}

describe.skipIf(!hasPostgres)('live · postgres · a worker pool with every slot busy', () => {
  let admin: PostgresClient;
  let pool: PostgresClient;

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    // The worker role's DEFAULT max — no override — with a short acquire deadline so a pool that
    // is too small answers `X_DB_POOL_EXHAUSTED` inside the test instead of after 10 s.
    pool = postgresClient({
      url: probeUrl(),
      role: 'worker',
      profile: { acquireTimeoutMs: 1_500 },
    });
    for (const statement of SQL_JOBS_TABLE.split(';')) {
      if (statement.trim().length > 0) await pool.execute(raw(statement));
    }
  });

  afterAll(async () => {
    await pool.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  test('8 jobs holding a connection leave room for the announce, heartbeat and outbox claim', async () => {
    // Every slot busy: a job holds its connection until the test releases it.
    const jobs = await Promise.all(
      Array.from({ length: JOBS_CONCURRENCY_DEFAULT }, () => pool.reserve()),
    );
    for (const job of jobs) await job.query(sql`select 1 as busy`);

    const gate = barrier(OWN_QUERIES);
    const registry = postgresJobDriver({ executor: heldExecutor(pool, gate) }).introspect;
    const leases = postgresJobDriver({ executor: heldExecutor(pool, gate) });
    const outbox = postgresOutboxStore({
      executor: heldExecutor(pool, gate),
      txExecutor: (_tx: Tx) => dbExecutor(() => pool),
    });
    if (registry === undefined) return expect.unreachable('the pg driver has a registry');
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([
        registry.announceWorker(
          {
            id: 'worker-pool-live',
            host: 'probe',
            startedAt: 1,
            queues: ['default'],
            concurrency: JOBS_CONCURRENCY_DEFAULT,
            inFlight: [],
          },
          30_000,
        ),
        leases.heartbeat(ABSENT_JOB, { visibilityTimeoutMs: 30_000 }),
        outbox.claim(10),
      ]);
    } finally {
      for (const job of jobs) job.release();
    }

    const failed = results.flatMap((result) =>
      result.status === 'rejected' ? [(result.reason as { code?: unknown }).code] : [],
    );
    expect(failed).toEqual([]);
    expect(gate.met()).toBe(true);
  });
});
