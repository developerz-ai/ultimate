// A run taken over from a lapsed lease while the worker that lost it still writes: every order a step
// record and the claim can meet in, against a real server, because they race inside ONE statement. The
// claiming session's `now()` waits on a lock of the test's, which stops the claim that ships between
// its snapshot and the row. Skips unless `TEST_DATABASE_URL`.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { ctxOf, probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver } from './driver';
import { claimOf } from './driver';
import { postgresJobDriver } from './driver-pg';
import { SQL_CLAIM, SQL_CLAIM_IDLE } from './driver-pg-claim-sql';
import { SQL_JOBS_TABLE, SQL_STEP_LIST } from './driver-pg-sql';
import type { JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { enqueuedAttempts } from './retry';
import { OWES_UNDO } from './steps-owed';
import { jobWorker } from './worker';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_jobs_takeover_live');
const GATE = 7;
const CLAIMS: ReadonlySet<string> = new Set([SQL_CLAIM, SQL_CLAIM_IDLE]);

const GATED_NOW = `
create function gate.now() returns timestamptz language plpgsql volatile as $$
begin
  perform pg_catalog.pg_advisory_xact_lock_shared(${GATE});
  return pg_catalog.now();
end $$`;

// File scope: a skipped suite's hooks never run, and its module body does.
afterEach(() => resetJobs());

describe.skipIf(!hasPostgres)('live · postgres · a run taken over from a lapsed lease', () => {
  let admin: PostgresClient;
  /** The worker that lost its lease, and the test itself. */
  let plain: PostgresClient;
  /** The worker that takes the run over: one session, whose `now()` is the gated one. */
  let gated: PostgresClient;
  let old: JobDriver;
  let next: JobDriver;
  let sent: string[] = [];

  const run = <R>(text: string, values: readonly unknown[] = []): Promise<readonly R[]> =>
    plain.query<R>({ text, values });

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    const probe = new URL(url ?? '');
    probe.pathname = `/${PROBE_DB}`;
    plain = postgresClient({ url: probe.toString(), role: 'web', profile: { max: 4 } });
    for (const statement of SQL_JOBS_TABLE.split(';')) {
      if (statement.trim().length > 0) await plain.execute(raw(statement));
    }
    await run('create schema gate');
    await run(GATED_NOW);
    gated = postgresClient({ url: probe.toString(), role: 'web', profile: { max: 1 } });
    old = postgresJobDriver({ executor: dbExecutor(() => plain) });
    const counted: PgExecutor = {
      // The claim alone meets the gate: a worker's other statements read the time too.
      query: async (text, values) => {
        const path = CLAIMS.has(text) ? 'gate, public, pg_catalog' : 'public';
        await gated.query({ text: `set search_path = ${path}`, values: [] });
        sent.push(text);
        return gated.query({ text, values });
      },
    };
    next = postgresJobDriver({ executor: counted });
  });

  beforeEach(async () => {
    await run('delete from x_job_steps');
    await run('delete from x_jobs');
    sent = [];
  });
  afterAll(async () => {
    await gated.close();
    await plain.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  /** Until a session of the probe database waits for `locktype`: bounded, and never by the clock. */
  const waiting = async (locktype: 'advisory' | 'transactionid' | 'tuple'): Promise<void> => {
    for (let tries = 0; tries < 5_000; tries += 1) {
      const [row] = await run<{ n: number }>(
        `select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
          where not l.granted and l.locktype = $1 and a.datname = current_database()`,
        [locktype],
      );
      if ((row?.n ?? 0) > 0) return;
    }
    expect.unreachable(`no session ever waited for a ${locktype} lock`);
  };

  /** `during` runs while the claim `claiming` starts stands between its snapshot and the row. */
  const midClaim = async <T>(claiming: () => Promise<T>, during: () => Promise<void>) => {
    using holder = await plain.reserve();
    await holder.query({ text: `select pg_advisory_lock(${GATE})`, values: [] });
    const claim = claiming();
    claim.catch(() => undefined);
    try {
      await waiting('advisory');
      await during();
    } finally {
      await holder.query({ text: `select pg_advisory_unlock(${GATE})`, values: [] });
    }
    return claim;
  };

  /** A run the old worker still holds, its lease lapsed. */
  const lapsed = async (name: string, maxAttempts: number): Promise<ClaimedJob> => {
    await old.enqueue({ name, queue: 'default', input: {}, idempotencyKey: 'k', maxAttempts });
    const [held] = await old.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 60_000,
      workerId: 'old',
    });
    if (held === undefined) return expect.unreachable('the row is claimable');
    await run(`update x_jobs set visible_at = now() - interval '1 second'`);
    return held;
  };
  const charge = (held: ClaimedJob) => ({
    ...({ runId: held.runId, name: 'charge', status: 'completed', output: 'ch_1' } as const),
    ...{ startedAt: 1, completedAt: 2, attempts: 1, event: OWES_UNDO },
  });
  const fence = (held: ClaimedJob) => ({ job: held.name, jobId: held.id, ...claimOf(held) });

  const worker = () =>
    jobWorker({
      driver: next,
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      drainOnShutdown: false,
    });

  const checkout = (attempts: number, effects: string[]) =>
    job({
      name: 'checkout',
      tenant: 'none',
      input: t.object({}),
      idempotencyKey: () => 'k',
      compensates: true,
      retry: { attempts, backoff: 'fixed', delay: 1_000, jitter: 'none' },
      run: async ({ step }: JobRunArgs<Record<string, never>>) => {
        const paid = await step.run('charge', () => effects.push('charged again'), {
          compensate: () => void effects.push('refunded'),
        });
        await step.run('ship', () => effects.push(`shipped for ${paid}`));
      },
    });

  test('a charge recorded while the claim runs is not made again', async () => {
    const effects: string[] = [];
    const { retry } = checkout(3, effects);
    const held = await lapsed('checkout', enqueuedAttempts(retry, true));
    const [execution] = await midClaim(
      () => worker().tick(),
      () => old.steps.put(charge(held), fence(held)),
    );
    expect(execution?.outcome).toBe('completed');
    expect(effects).toEqual(['shipped for ch_1']);
  });

  test('nor is it left standing by a run whose tries are spent: it is refunded', async () => {
    const effects: string[] = [];
    const { retry } = checkout(1, effects);
    const held = await lapsed('checkout', enqueuedAttempts(retry, true));
    const [execution] = await midClaim(
      () => worker().tick(),
      () => old.steps.put(charge(held), fence(held)),
    );
    expect(execution?.outcome).toBe('dead-lettered');
    expect(effects).toEqual(['refunded']);
  });

  const claimNext = () =>
    next.claim({ queues: ['default'], limit: 1, visibilityTimeoutMs: 60_000, workerId: 'next' });

  test('the record first, not yet committed: the claim passes the run over, and the next one reads it', async () => {
    const held = await lapsed('checkout', 3);
    using writer = await plain.reserve();
    const writing = postgresJobDriver({
      executor: { query: (text, values) => writer.query({ text, values }) },
    });
    await writer.query({ text: 'begin', values: [] });
    await writing.steps.put(charge(held), fence(held));
    expect(await claimNext()).toEqual([]);
    await writer.query({ text: 'commit', values: [] });
    const [taken] = await claimNext();
    expect(taken?.claim).toBe(2);
    expect((await next.steps.list(held.runId)).map((step) => step.name)).toEqual(['charge']);
  });

  test('the claim first, not yet committed: the record waits for it, and is refused', async () => {
    const held = await lapsed('checkout', 3);
    await gated.query({ text: 'begin', values: [] });
    const [taken] = await claimNext();
    expect(taken?.claim).toBe(2);
    const late = old.steps.put(charge(held), fence(held)).catch((error: unknown) => error);
    await waiting('transactionid');
    await gated.query({ text: 'commit', values: [] });
    expect(await late).toMatchObject({ code: 'X_JOB_LEASE_LOST' });
    expect(await next.steps.list(held.runId)).toEqual([]);
  });

  /** Two runs a claim lists the steps of itself, over a store that answers a list as `list` does. */
  const claimTwo = async (list: (asked: number) => Promise<void>) => {
    for (const key of ['k1', 'k2']) {
      await old.enqueue({
        ...{ name: 'checkout', queue: 'default', input: {}, idempotencyKey: key, maxAttempts: 3 },
      });
    }
    await run('update x_jobs set claims = 1, debounced_id = gen_random_uuid()');
    let asked = 0;
    const driver = postgresJobDriver({
      executor: {
        query: async (text, values) => {
          if (text === SQL_STEP_LIST) {
            asked += 1;
            await list(asked);
          }
          return plain.query({ text, values });
        },
      },
    });
    const how = { queues: ['default'], limit: 2, visibilityTimeoutMs: 60_000, workerId: 'next' };
    return (await driver.claim(how)).map((job) => job.steps);
  };

  test('a claim is not held up by a step list that hangs: its worker lists the steps', async () => {
    expect(await claimTwo(() => new Promise(() => undefined))).toEqual([undefined, undefined]);
  });

  test('the lists of one claim are asked side by side', async () => {
    const both = Promise.withResolvers<void>();
    const steps = await claimTwo((asked) => {
      if (asked === 2) both.resolve();
      return both.promise;
    });
    expect(steps).toEqual([[], []]);
  });

  // The claim's snapshot is older than the cancel, and the row it locks is newer.
  test('a cancel that commits inside the claim of a waiting run is seen by that attempt: it is undone', async () => {
    const effects: string[] = [];
    const { retry } = checkout(3, effects);
    const held = await lapsed('checkout', enqueuedAttempts(retry, true));
    await old.steps.put(charge(held), fence(held));
    await old.nack(held.id, { ...claimOf(held), delayMs: 0, countsAsAttempt: true });
    using cancelling = await plain.reserve();
    const says = async (text: string) => cancelling.query({ text, values: [] });
    // Its `now()` is read before the claim's, so the row it leaves is due for that claim.
    await says('begin');
    await says('select now(), pg_sleep(0.01)');
    const inTx: PgExecutor = { query: (text, values) => cancelling.query({ text, values }) };
    let answered: string | undefined;
    const [execution] = await midClaim(
      () => worker().tick(),
      async () => {
        const answer = await postgresJobDriver({ executor: inTx }).introspect?.cancel?.(held.id);
        answered = answer?.state;
        await says('commit');
      },
    );
    expect(answered).toBe('ready');
    expect(execution).toMatchObject({ outcome: 'interrupted', cancelled: true });
    expect(effects).toEqual(['refunded']);
    expect((await old.introspect?.job(held.id))?.state).toBe('cancelled');
  });

  test('a first claim and an ordinary retry are one statement, their steps with them; a takeover asks once more', async () => {
    let fails = true;
    job({
      name: 'mail',
      tenant: 'none',
      input: t.object({}),
      idempotencyKey: () => 'k',
      retry: { attempts: 3, backoff: 'fixed', delay: 1_000, jitter: 'none' },
      run: async ({ step }: JobRunArgs<Record<string, never>>) => {
        await step.run('render', () => 'body');
        if (fails) await Promise.reject(new RangeError('smtp down'));
      },
    });
    const reads = () => {
      const seen = sent.filter((text) => CLAIMS.has(text) || text === SQL_STEP_LIST);
      sent = [];
      return seen.map((text) => (CLAIMS.has(text) ? 'claim' : 'steps'));
    };
    await old.enqueue({
      ...{ name: 'mail', queue: 'default', input: {}, idempotencyKey: 'k', maxAttempts: 3 },
    });
    expect((await worker().tick())[0]?.outcome).toBe('retried');
    expect(reads()).toEqual(['claim']);
    await run(`update x_jobs set run_at = now() - interval '1 second'`);
    const [retried] = await claimNext();
    expect(retried?.steps?.map((step) => step.name)).toEqual(['render']);
    expect(reads()).toEqual(['claim']);
    // That claimer dies, and the run is taken over from it.
    fails = false;
    await run(`update x_jobs set visible_at = now() - interval '1 second'`);
    expect((await worker().tick())[0]?.outcome).toBe('completed');
    expect(reads()).toEqual(['claim', 'steps']);
  });
});
