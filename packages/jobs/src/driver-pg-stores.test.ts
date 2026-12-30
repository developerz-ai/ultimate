// The pg driver's three stores and its introspection, over an injected executor. What is under
// test is the part a live Postgres could not tell you anyway: which statement is issued, in which
// order, with which parameters — and what comes back out of a row. The executor here answers rows
// and records calls; it evaluates no SQL, and it THROWS on a statement the test did not arrange,
// so a driver that starts issuing a different one fails here rather than reading as covered.

import { describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { postgresJobDriver } from './driver-pg';
import type { JobRow } from './driver-pg-rows';
import {
  SQL_CANCEL,
  SQL_LEASE_ACQUIRE,
  SQL_LEASE_HOLDERS,
  SQL_LEASE_RELEASE,
  SQL_LEASE_RENEW,
  SQL_STATS,
  SQL_STEP_GET,
  SQL_STEP_LIST,
  SQL_STEP_PUT,
} from './driver-pg-sql';
import { JobNotFoundError } from './errors-requeue';

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * Rows are keyed by a fragment of the statement that asks for them. An unmatched statement is a
 * throw, never an empty result: "no rows" is a meaningful answer everywhere in this driver, so a
 * fake that defaulted to it would let a renamed statement pass as a legitimate miss.
 */
function executorFor(answers: Readonly<Record<string, readonly unknown[]>> = {}): PgExecutor & {
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  const entries = Object.entries(answers);
  return {
    calls,
    query<R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> {
      calls.push({ sql, params });
      const match = entries.find(([fragment]) => sql.includes(fragment));
      if (match === undefined && entries.length > 0) {
        return expect.unreachable(`this fake cannot answer: ${sql.trim().slice(0, 80)}`);
      }
      return Promise.resolve((match?.[1] ?? []) as readonly R[]);
    },
  };
}

const driverWith = (executor: PgExecutor) => postgresJobDriver({ executor });

/**
 * A driver that decodes `timestamptz` as TEXT — which is what a client without a type map does,
 * and what every statement here is written to survive by asking Postgres for epoch ms instead. It
 * answers per statement rather than per fixture: a projection that stops asking gets the text back
 * and `Number()` turns it into `NaN`, which is the whole failure mode.
 */
function textDecodingExecutor(): PgExecutor & { readonly calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    query<R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> {
      calls.push({ sql, params });
      const epoch = sql.includes('extract(epoch from started_at)');
      return Promise.resolve([
        {
          run_id: 'run-1',
          name: 'charge',
          status: 'completed',
          output: null,
          started_at: epoch ? '1767225600000' : '2026-01-01 00:00:00+00',
          completed_at: epoch ? '1767225601000' : '2026-01-01 00:00:01+00',
          wake_at: null,
          event: null,
          correlation_key: null,
          attempts: 1,
          error: null,
        },
      ] as unknown as readonly R[]);
    },
  };
}

/** `textDecodingExecutor`'s question, asked of the `x_jobs` projection instead. */
function textDecodingJobExecutor(): PgExecutor {
  return {
    query<R>(sql: string): Promise<readonly R[]> {
      const epoch = sql.includes('extract(epoch from run_at)');
      // No live row holds the key, so a requeue reaches its update.
      if (sql.includes('idempotency_key = $3')) return Promise.resolve([] as readonly R[]);
      return Promise.resolve([
        {
          // Dead, so `requeue` — one of the reads under test — accepts it.
          ...row({ state: 'dead' }),
          run_at: epoch ? '1767225600000' : '2026-01-01 00:00:00+00',
          visible_at: null,
          created_at: epoch ? '1767225600000' : '2026-01-01 00:00:00+00',
          updated_at: epoch ? '1767225601000' : '2026-01-01 00:00:01+00',
        },
      ] as unknown as readonly R[]);
    },
  };
}

describe('the pg step store', () => {
  test('a step nobody has written yet is undefined, which is what makes step.run execute', async () => {
    const executor = executorFor();
    const store = driverWith(executor).steps;
    expect(await store?.get('run-1', 'charge')).toBeUndefined();
    expect(executor.calls[0]?.sql).toBe(SQL_STEP_GET);
    expect(executor.calls[0]?.params).toEqual(['run-1', 'charge']);
  });

  test('a recorded step comes back decoded, so a replay returns the output instead of re-running', async () => {
    const executor = executorFor({
      x_job_steps: [
        {
          run_id: 'run-1',
          name: 'charge',
          status: 'completed',
          output: { chargeId: 'ch_1' },
          started_at: '1000',
          completed_at: '2000',
          wake_at: null,
          event: null,
          correlation_key: null,
          attempts: 1,
          error: null,
        },
      ],
    });
    expect(await driverWith(executor).steps?.get('run-1', 'charge')).toEqual({
      runId: 'run-1',
      name: 'charge',
      status: 'completed',
      output: { chargeId: 'ch_1' },
      startedAt: 1000,
      completedAt: 2000,
      attempts: 1,
    });
  });

  test('put binds the eleven columns in the order the statement declares, output as JSON', async () => {
    const executor = executorFor();
    await driverWith(executor).steps?.put({
      runId: 'run-1',
      name: 'charge',
      status: 'completed',
      output: { chargeId: 'ch_1' },
      startedAt: 1000,
      completedAt: 2000,
      attempts: 3,
    });
    expect(executor.calls[0]?.sql).toBe(SQL_STEP_PUT);
    expect(executor.calls[0]?.params).toEqual([
      'run-1',
      'charge',
      'completed',
      JSON.stringify({ chargeId: 'ch_1' }),
      1000,
      2000,
      null,
      null,
      null,
      3,
      null,
      // The fence, absent: an unfenced write (a transfer) names no job.
      null,
      null,
      null,
    ]);
  });

  test('an absent output is the JSON literal null, never the string "undefined"', async () => {
    // `JSON.stringify(undefined)` is `undefined`, which a jsonb column rejects — so the checkpoint
    // of a step returning nothing would fail on the write rather than on anything the author did.
    const executor = executorFor();
    await driverWith(executor).steps?.put({
      runId: 'run-1',
      name: 'notify',
      status: 'completed',
      output: undefined,
      startedAt: 1000,
      attempts: 1,
    });
    expect(executor.calls[0]?.params[3]).toBe('null');
  });

  test('list projects epoch ms, so a text-decoding executor yields a number and not NaN', async () => {
    // The defect this pins: `list` was `select *`, so `started_at` arrived as the raw
    // `timestamptz` text every sibling statement asks Postgres to convert. `Number(...)` of it is
    // `NaN`, and `x jobs show` printed one per step. The fake answers what Postgres would for the
    // statement ACTUALLY issued, which is the only way a projection bug is visible to a fake.
    const executor = textDecodingExecutor();
    const [step] = (await driverWith(executor).steps?.list('run-1')) ?? [];
    expect(step?.startedAt).toBe(1767225600000);
    expect(step?.completedAt).toBe(1767225601000);
    expect(executor.calls[0]?.sql).toBe(SQL_STEP_LIST);
  });

  test('list reads one run in start order, and del/clear scope by run', async () => {
    const executor = executorFor();
    const store = driverWith(executor).steps;
    await store?.list('run-1');
    await store?.del('run-1', 'charge');
    await store?.clear('run-1');
    expect(executor.calls[0]?.sql).toMatch(/run_id = \$1 and .+\s order by x_job_steps.started_at/);
    expect(executor.calls[1]?.sql).toContain(
      'delete from x_job_steps where run_id = $1 and name = $2',
    );
    expect(executor.calls[1]?.params).toEqual(['run-1', 'charge']);
    expect(executor.calls[2]?.sql).toContain('delete from x_job_steps where run_id = $1');
    expect(executor.calls[2]?.params).toEqual(['run-1']);
  });
});

describe('the pg lease store — fleet-wide slots', () => {
  test('a limit of zero takes no slot AND issues no statement', async () => {
    // A cap of 0 means "run none of these". Asking the database first would let a race hand out a
    // slot for a job the fleet is not allowed to run at all.
    const executor = executorFor();
    expect(
      await driverWith(executor).leases?.acquire('sendInvite', 0, 30_000, 'w-1'),
    ).toBeUndefined();
    expect(
      await driverWith(executor).leases?.acquire('sendInvite', -1, 30_000, 'w-1'),
    ).toBeUndefined();
    expect(executor.calls).toHaveLength(0);
  });

  test('a full cap answers undefined — no row means every slot is taken', async () => {
    const executor = executorFor();
    expect(
      await driverWith(executor).leases?.acquire('sendInvite', 2, 30_000, 'w-1'),
    ).toBeUndefined();
    expect(executor.calls[0]?.sql).toBe(SQL_LEASE_ACQUIRE);
    expect(executor.calls[0]?.params).toEqual(['sendInvite', 'w-1', 2, 30_000]);
  });

  test('a granted slot and its fence arrive as NUMBERS even when the client typed them as text', async () => {
    // `fence` is a `bigint` column: the pg client hands it back as text.
    const executor = executorFor({ x_job_leases: [{ slot: '1', fence: '42' }] });
    expect(await driverWith(executor).leases?.acquire('sendInvite', 2, 30_000, 'w-1')).toEqual({
      key: 'sendInvite',
      slot: 1,
      holder: 'w-1',
      fence: 42,
    });
  });

  test('renew is true only while the row is still this holder`s', async () => {
    const held = { key: 'sendInvite', slot: 1, holder: 'w-1' };
    const kept = executorFor({ x_job_leases: [{ slot: 1 }] });
    expect(await driverWith(kept).leases?.renew(held, 30_000)).toBe(true);
    expect(kept.calls[0]?.sql).toBe(SQL_LEASE_RENEW);
    expect(kept.calls[0]?.params).toEqual(['sendInvite', 1, 'w-1', 30_000]);

    const lost = executorFor();
    expect(await driverWith(lost).leases?.renew(held, 30_000)).toBe(false);
  });

  test('release names key, slot AND holder, so a worker cannot free another worker`s slot', async () => {
    const executor = executorFor();
    await driverWith(executor).leases?.release({ key: 'sendInvite', slot: 1, holder: 'w-1' });
    expect(executor.calls[0]?.sql).toBe(SQL_LEASE_RELEASE);
    expect(executor.calls[0]?.params).toEqual(['sendInvite', 1, 'w-1']);
  });

  test('held counts only unexpired rows, and an empty answer is 0 rather than NaN', async () => {
    const counted = executorFor({ 'count(*)': [{ n: '3' }] });
    expect(await driverWith(counted).leases?.held('sendInvite')).toBe(3);
    expect(counted.calls[0]?.sql).toContain('expires_at > now()');

    const empty = executorFor();
    expect(await driverWith(empty).leases?.held('sendInvite')).toBe(0);
  });

  test('holders names who holds the LIVE slots of one key, in slot order', async () => {
    const executor = executorFor({
      'select holder': [{ holder: 'w-1:job-1' }, { holder: 'w-2:job-2' }],
    });
    expect(await driverWith(executor).leases?.holders('job-key:sync:acct-1')).toEqual([
      'w-1:job-1',
      'w-2:job-2',
    ]);
    expect(executor.calls[0]?.sql).toBe(SQL_LEASE_HOLDERS);
    expect(executor.calls[0]?.params).toEqual(['job-key:sync:acct-1']);
    // A lapsed slot is nobody`s: read as held, it would refuse a run over a key that is free.
    expect(SQL_LEASE_HOLDERS).toContain('expires_at > now()');
    expect(SQL_LEASE_HOLDERS).toContain('order by slot');
  });
});

const row = (overrides: Partial<JobRow> = {}): JobRow => ({
  id: 'job-1',
  name: 'sendInvite',
  queue: 'mail',
  input: null,
  idempotency_key: 'invite:1',
  run_id: 'run-1',
  attempt: 0,
  max_attempts: 5,
  state: 'ready',
  tenant_id: null,
  last_error: null,
  claimed_by: null,
  run_at: '1000',
  visible_at: null,
  created_at: '900',
  updated_at: '1000',
  ...overrides,
});

describe('the pg driver`s introspection', () => {
  test('an id nobody queued is undefined, not a throw', async () => {
    const executor = executorFor();
    expect(await driverWith(executor).introspect?.job('job-404')).toBeUndefined();
    expect(executor.calls[0]?.params).toEqual(['job-404']);
  });

  test('every whole-row read projects epoch ms, so a text-decoding client never yields NaN', async () => {
    // Four of these were `select *` / `returning *`. `x jobs list` and `x jobs show` then printed
    // `NaN` for `runAt`, `createdAt` and `updatedAt` against any executor whose client decodes
    // `timestamptz` as text — which is every client without a type map, and `PgExecutor` accepts
    // all of them. `SQL_CLAIM` had always asked Postgres for the conversion; these had not.
    const introspect = driverWith(textDecodingJobExecutor()).introspect;
    const reads = [
      await introspect?.job('job-1'),
      (await introspect?.list())?.[0],
      (await introspect?.deadLetters())?.[0],
      await introspect?.requeue('job-1'),
      await introspect?.cancel?.('job-1'),
    ];
    for (const record of reads) {
      expect(record?.runAt).toBe(1767225600000);
      expect(record?.createdAt).toBe(1767225600000);
      expect(record?.updatedAt).toBe(1767225601000);
    }
  });

  test('an unfiltered list passes a null for every predicate, and the default limit', async () => {
    // Every predicate is `$n::text is null or col = $n`, so a filter nobody set has to arrive as
    // null — an omitted parameter would make the statement fail rather than match everything.
    const executor = executorFor({ 'from x_jobs': [row()] });
    const jobs = await driverWith(executor).introspect?.list();
    // queue, name, state, limit — then id prefix, the created range, the keyset cursor's two and
    // the tenant.
    expect(executor.calls[0]?.params).toEqual([
      null,
      null,
      null,
      100,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(jobs?.map((job) => job.id)).toEqual(['job-1']);
  });

  test('a filtered list binds queue, name, state and limit in that order', async () => {
    const executor = executorFor({ 'from x_jobs': [] });
    await driverWith(executor).introspect?.list({
      queue: 'mail',
      name: 'sendInvite',
      state: 'dead',
      limit: 5,
      idPrefix: '019f',
      createdFrom: 1_000,
      createdTo: 2_000,
      after: '1500:019ff1c5-0000-7000-8000-000000000001',
      tenantId: 'org-1',
    });
    expect(executor.calls[0]?.params).toEqual([
      'mail',
      'sendInvite',
      'dead',
      5,
      '019f',
      1_000,
      2_000,
      1_500,
      '019ff1c5-0000-7000-8000-000000000001',
      'org-1',
    ]);
  });

  test('deadLetters reads the dead state newest-first, defaulting to 100', async () => {
    const executor = executorFor({ 'from x_jobs': [row({ state: 'dead' })] });
    const dead = await driverWith(executor).introspect?.deadLetters();
    expect(executor.calls[0]?.sql).toContain(
      "where state = 'dead' order by x_jobs.updated_at desc",
    );
    expect(executor.calls[0]?.params).toEqual([100]);
    expect(dead?.[0]?.state).toBe('dead');
  });

  // Entry ORDER matters to this fake — the first fragment a statement contains answers it — and
  // the update and the job read both say `where id = $1`, so the narrower fragments go first.
  test('requeue resets the attempt counter and returns the updated row', async () => {
    const executor = executorFor({
      'idempotency_key = $3': [],
      'update x_jobs': [row({ state: 'ready', attempt: 0 })],
      'where id = $1': [row({ state: 'dead' })],
    });
    const record = await driverWith(executor).introspect?.requeue('job-1');
    expect(executor.calls.map((call) => call.sql.trim().split(/\s/)[0])).toEqual([
      'select',
      'select',
      'with',
    ]);
    expect(executor.calls[2]?.sql).toContain("set state = 'ready', attempt = 0");
    // No step named and nothing cancelled: only a step that was undone goes (`requeue-steps.ts`).
    expect(executor.calls[2]?.params).toEqual(['job-1', null, false]);
    expect(record?.state).toBe('ready');
  });

  test('requeue --from-step deletes from THAT step onward, keyed by the job`s run id', async () => {
    // The delete has to name the run, not the job: steps are keyed by run_id, and a requeue that
    // dropped nothing would replay straight past the step the operator asked to redo.
    // In the SAME statement as the row's move, off the row it moved: sent first as its own
    // statement, the delete had already run when the update matched nothing.
    const executor = executorFor({
      'idempotency_key = $3': [],
      'update x_jobs': [row({ state: 'ready' })],
      'where id = $1': [row({ run_id: 'run-9', state: 'dead' })],
    });
    await driverWith(executor).introspect?.requeue('job-1', { fromStep: 'charge' });
    expect(executor.calls.map((call) => call.sql.trim().split(/\s/)[0])).toEqual([
      'select',
      'select',
      'with',
    ]);
    expect(executor.calls[2]?.sql).toContain('delete from x_job_steps');
    expect(executor.calls[2]?.sql).toContain('s.run_id = r.run_id');
    expect(executor.calls[2]?.sql).toContain('started_at >');
    expect(executor.calls[2]?.params).toEqual(['job-1', 'charge', false]);
  });

  test('requeueing an id that does not exist is X_JOB_NOT_FOUND, never a silent undefined', async () => {
    const executor = executorFor();
    await expect(driverWith(executor).introspect?.requeue('job-404')).rejects.toThrow(
      JobNotFoundError,
    );
    await expect(driverWith(executor).introspect?.requeue('job-404')).rejects.toThrow(
      /the "pg" queue holds no job with id "job-404"/,
    );
    // The lookup, and nothing after it.
    expect(executor.calls).toHaveLength(2);
  });

  test('cancel answers the cancelled row, and undefined for a job no longer cancellable', async () => {
    const cancelled = executorFor({ x_jobs: [row({ state: 'dead', last_error: 'cancelled' })] });
    const record = await driverWith(cancelled).introspect?.cancel?.('job-1', 'operator');
    // `calls[0]` holds a running row first (`cancel-pg.ts`).
    expect(cancelled.calls[1]).toEqual({ sql: SQL_CANCEL, params: ['job-1', 'operator'] });
    expect(record?.lastError).toBe('cancelled');

    const gone = executorFor();
    expect(await driverWith(gone).introspect?.cancel?.('job-1')).toBeUndefined();
    expect(gone.calls[1]?.params).toEqual(['job-1', null]);
  });
});

describe('the pg driver`s queue stats', () => {
  test('every count is coerced and the oldest-ready age is rounded to a whole millisecond', async () => {
    const executor = executorFor({
      x_jobs: [
        {
          queue: 'mail',
          ready: '4',
          delayed: '1',
          running: 2,
          suspended: '0',
          failed: '7',
          dead: '3',
          oldest_ready_ms: '1200.6',
        },
      ],
    });
    expect(await driverWith(executor).stats()).toEqual([
      {
        queue: 'mail',
        ready: 4,
        delayed: 1,
        running: 2,
        suspended: 0,
        failed: 7,
        dead: 3,
        oldestReadyMs: 1201,
      },
    ]);
    expect(executor.calls[0]?.sql).toBe(SQL_STATS);
    expect(executor.calls[0]?.params).toEqual([]);
  });
});
