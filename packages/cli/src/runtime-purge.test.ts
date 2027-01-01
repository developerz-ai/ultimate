// What the boot actually declares: one `job`, one `task` on the shipped cron, and the targets
// that reach the stores this boot installed. Everything here is a claim about WIRING — the
// sweeping itself is `@ultimat3/jobs`' `purge.test.ts`, and the auth half is the seam's own live
// test against real Postgres.

import { afterEach, describe, expect, test } from 'bun:test';
import type {
  IdempotencyRecord,
  IdempotencyReservation,
  PostgresIdempotencyStore,
} from '@ultimat3/action';
import { defineAuth, memoryAuthAdapter, type PostgresTotpReplayGuard } from '@ultimat3/auth';
import { installAuthLimiters, resetAuthLimiters } from '@ultimat3/auth/adapter';
import { ctxOf } from '@ultimat3/core';
import type { PostgresRateLimitStore, RateLimitDecision, RateLimitPeek } from '@ultimat3/http';
import type { EventBus, PurgeReport, PurgeTarget } from '@ultimat3/jobs';
import {
  getJob,
  getTask,
  memoryEventBus,
  memoryStepStore,
  resetJobs,
  resetTasks,
  stepRunner,
} from '@ultimat3/jobs';
import type { InboxPurgeBefore, PostgresInboxStore } from '@ultimat3/notify';
import { memoryInboxStore } from '@ultimat3/notify';
import { installNotifyStores, resetNotifyStores } from '@ultimat3/notify/adapter';
import { PURGE_JOB_NAME, PURGE_TASK_NAME } from './purge-names';
import type { RetentionStores } from './runtime-purge';
import { installRetentionSweep } from './runtime-purge';

/** Counts sweeps and records the clock each was measured against; it stores nothing. */
function stubStores(): RetentionStores & { readonly at: number[] } {
  const at: number[] = [];
  const idempotency: PostgresIdempotencyStore = {
    scope: 'shared',
    keepsRedaction: true,
    windowMs: 86_400_000,
    reserve: (): Promise<IdempotencyReservation> => Promise.reject(new TypeError('not used')),
    settle: (): Promise<void> => Promise.resolve(),
    release: (): Promise<void> => Promise.resolve(),
    get: (): Promise<IdempotencyRecord | undefined> => Promise.resolve(undefined),
    purgeExpired: (): Promise<number> => Promise.resolve(2),
  };
  const rateLimit: PostgresRateLimitStore = {
    scope: 'shared',
    take: (): Promise<RateLimitDecision> => Promise.reject(new TypeError('not used')),
    peek: (): Promise<RateLimitPeek> => Promise.reject(new TypeError('not used')),
    reset: (): Promise<void> => Promise.resolve(),
    purgeExpired: (nowMs: number): Promise<number> => {
      at.push(nowMs);
      return Promise.resolve(3);
    },
  };
  const totpReplay: PostgresTotpReplayGuard = {
    claim: (): Promise<boolean> => Promise.reject(new TypeError('not used')),
    purgeExpired: (nowMs: number): Promise<number> => {
      at.push(nowMs);
      return Promise.resolve(8);
    },
  };
  return {
    idempotency,
    rateLimit,
    totpReplay,
    sessions: sessionsRemoving(0),
    verifications: verificationsRemoving(0),
    events: eventsRemoving(0),
    outbox: outboxRemoving(0),
    jobs: jobsRemoving(0),
    at,
  };
}

/** The finished-job target the boot built, answering a fixed row count (`jobs-retention.ts`). */
const jobsRemoving = (removed: number): PurgeTarget => ({
  name: 'x_jobs',
  purgeExpired: (): Promise<number> => Promise.resolve(removed),
});

/** The expired-session target the boot built, answering a fixed row count. */
const sessionsRemoving = (removed: number): PurgeTarget => ({
  name: 'x_sessions',
  purgeExpired: (): Promise<number> => Promise.resolve(removed),
});

/** The mailed-link target the boot built, answering a fixed row count. */
const verificationsRemoving = (removed: number): PurgeTarget => ({
  name: 'x_verifications',
  purgeExpired: (): Promise<number> => Promise.resolve(removed),
});

/** The published-outbox target the boot built, answering a fixed row count. */
const outboxRemoving = (removed: number): PurgeTarget => ({
  name: 'x_outbox',
  purgeExpired: (): Promise<number> => Promise.resolve(removed),
});

/** The boot's event bus, answering a fixed row count: only the sweep is under test. */
const eventsRemoving = (removed: number): EventBus => ({
  ...memoryEventBus(),
  purgeExpired: (): Promise<number> => Promise.resolve(removed),
});

/**
 * A limiter over nothing that answers a fixed row count, plus the `defineAuth` that BUILDS one:
 * `purgeAuthLimits()` sweeps what the factory produced, and until an app calls `defineAuth` there
 * is nothing to sweep — which is the honest answer for a deployment with no auth at all.
 */
const installAuthLimiter = (removed: number): void => {
  installAuthLimiters((policy) => ({
    policy: { ...policy, scope: 'shared' },
    reserve: async (key) => ({ key, atMs: 0 }),
    refund: async (): Promise<void> => undefined,
    recordSuccess: async (): Promise<void> => undefined,
    lockedUntil: async (): Promise<Date | null> => null,
    reset: async (): Promise<void> => undefined,
    purgeExpired: async (): Promise<number> => removed,
  }));
  defineAuth({ adapter: memoryAuthAdapter() });
};

async function runSweep(): Promise<PurgeReport> {
  const handle = getJob(PURGE_JOB_NAME);
  if (handle === undefined) expect.unreachable(`${PURGE_JOB_NAME} was never declared`);
  const runner = stepRunner({
    runId: crypto.randomUUID(),
    jobName: handle.name,
    store: memoryStepStore(),
  });
  const result = await handle.run({
    input: {},
    step: runner.step,
    ctx: ctxOf({ role: 'worker' }),
    attempt: 1,
    finalAttempt: false,
    progress: () => undefined,
    jobId: 'job-1',
    runId: 'run-1',
  });
  return result as PurgeReport;
}

afterEach(() => {
  resetNotifyStores();
  resetAuthLimiters();
  resetJobs();
  resetTasks();
});

describe('installRetentionSweep', () => {
  test('declares one job and one task on the shipped hourly cron', () => {
    installRetentionSweep(stubStores());

    expect(getJob(PURGE_JOB_NAME)?.kind).toBe('job');
    const scheduled = getTask(PURGE_TASK_NAME);
    expect(scheduled?.cron).toBe('23 * * * *');
    // Required by `task()` and never inferred — an unzoned cron drifts an hour at every DST switch.
    expect(scheduled?.tz).toBe('UTC');
    // The task enqueues the sweep and nothing else: a task never does work.
    expect(scheduled?.describe().jobs).toEqual([PURGE_JOB_NAME]);
  });

  test('sweeps every framework table in one pass, against one clock reading', async () => {
    const stores = stubStores();
    installAuthLimiter(4);
    installRetentionSweep({
      ...stores,
      sessions: sessionsRemoving(9),
      verifications: verificationsRemoving(10),
      events: eventsRemoving(5),
      outbox: outboxRemoving(7),
      jobs: jobsRemoving(6),
    });

    const report = await runSweep();

    // NAMED, never counted: `x_notify_inbox` became the one framework table with no sweep by being
    // absent from a list nothing asserted, and a length check cannot tell which one went missing.
    expect(report.swept.map((sweep) => sweep.name)).toEqual([
      'x_idempotency',
      'x_rate_limit',
      'x_auth',
      'x_totp_steps',
      'x_sessions',
      'x_verifications',
      'x_notify_deliveries',
      'x_notify_inbox',
      'x_notify_digests',
      'x_job_events',
      'x_outbox',
      'x_jobs',
    ]);
    // The three notify targets answer 0 here: no boot in this test installed a Postgres notify
    // store, which is exactly the state of an app that never wired one.
    expect(report.removed).toBe(54);
    expect(report.swept.find((sweep) => sweep.name === 'x_sessions')?.removed).toBe(9);
    expect(report.swept.find((sweep) => sweep.name === 'x_verifications')?.removed).toBe(10);
    // `x_job_events` is the bus THIS boot built, swept through its own `purgeExpired`.
    expect(report.swept.at(-3)).toEqual({ name: 'x_job_events', removed: 5 });
    expect(report.swept.at(-2)).toEqual({ name: 'x_outbox', removed: 7 });
    // Finished jobs last: the target the boot built from `jobs.*RetentionMs`, swept as handed over.
    expect(report.swept.at(-1)).toEqual({ name: 'x_jobs', removed: 6 });
    // The rate-limit store is the one that takes a clock, and it must be the JOB's: `last_ms` is
    // written by whichever process took the token, so a purge measured against `now()` in Postgres
    // computes a refill from the offset between two clocks.
    // So must the TOTP sweep's, for the reason a step is written from a process's clock: two
    // readings, and they are one.
    expect(stores.at).toHaveLength(2);
    expect(stores.at[0]).toBeGreaterThan(1_700_000_000_000);
    expect(stores.at[1]).toBe(stores.at[0] ?? Number.NaN);
    expect(report.swept.find((sweep) => sweep.name === 'x_totp_steps')?.removed).toBe(8);
  });

  test('the release leaves a sweep that reaches through nothing', async () => {
    installAuthLimiter(4);
    const release = installRetentionSweep(stubStores());

    release();

    // A boot that has stopped closed its pool; a sweep still on the schedule must not reach
    // through it. The job stays registered — the registry is process-wide and the next boot
    // fills the targets back in.
    expect(await runSweep()).toEqual({ swept: [], removed: 0 });
  });

  test('a stopped boot does not disarm the boot that replaced it', async () => {
    // Two runtimes in one process — a test harness, `x shot`'s scratch server beside the one it
    // photographs. The slot is module scope by design (the job registry is process-wide too), so
    // the release has to check that it is still ITS slot: the first boot's disposer emptied the
    // second boot's targets and its hourly sweep then deleted nothing, forever, silently.
    installAuthLimiter(4);
    const releaseFirst = installRetentionSweep(stubStores());
    installRetentionSweep(stubStores());

    releaseFirst();

    expect((await runSweep()).swept.map((sweep) => sweep.name)).toEqual([
      'x_idempotency',
      'x_rate_limit',
      'x_auth',
      'x_totp_steps',
      'x_sessions',
      'x_verifications',
      'x_notify_deliveries',
      'x_notify_inbox',
      'x_notify_digests',
      'x_job_events',
      'x_outbox',
      'x_jobs',
    ]);
  });

  // The half a config key most often loses: declared, defaulted, documented and never threaded.
  // The window has to arrive at the store as a CUTOFF measured from the job's clock, and the two
  // windows have to stay apart — a read window applied to unread rows deletes messages nobody read.
  test('each inbox window reaches the store as its own cutoff, off the job clock', async () => {
    const seen: InboxPurgeBefore[] = [];
    installNotifyStores({
      inbox: {
        ...memoryInboxStore(),
        purgeBefore: (before: InboxPurgeBefore) => {
          seen.push(before);
          return Promise.resolve(5);
        },
      } as PostgresInboxStore,
    });
    installAuthLimiter(4);
    installRetentionSweep({
      ...stubStores(),
      inboxRetention: { readMs: 60_000, unreadMs: 120_000 },
    });

    const report = await runSweep();

    expect(report.removed).toBe(22);
    const before = seen[0];
    if (before?.read === undefined || before.unread === undefined) {
      expect.unreachable('both cutoffs reached the store');
    }
    // Not asserted as absolute instants — the job reads the clock. The DIFFERENCE is the claim,
    // and it is what a swapped pair of windows would get wrong.
    expect(before.unread.getTime()).toBe(before.read.getTime() - 60_000);
  });

  // Absent is the DEFAULT, and it must reach the store as "sweep nothing" rather than as a cutoff
  // of `now - undefined`, which is `NaN` and a date every row is older than.
  test('an unset window is absent at the store, never a NaN cutoff', async () => {
    const seen: InboxPurgeBefore[] = [];
    installNotifyStores({
      inbox: {
        ...memoryInboxStore(),
        purgeBefore: (before: InboxPurgeBefore) => {
          seen.push(before);
          return Promise.resolve(0);
        },
      } as PostgresInboxStore,
    });
    installAuthLimiter(4);
    installRetentionSweep({
      ...stubStores(),
      inboxRetention: { readMs: 60_000, unreadMs: undefined },
    });

    await runSweep();

    expect(seen[0]?.unread).toBeUndefined();
    expect(seen[0]?.read).toBeInstanceOf(Date);
  });

  test('a second boot in the same process re-declares what a reset took out', () => {
    installRetentionSweep(stubStores());
    resetJobs();
    resetTasks();

    installRetentionSweep(stubStores());

    // A memoised handle that is no longer seated is one the worker's `getJob` can never find.
    expect(getJob(PURGE_JOB_NAME)).toBeDefined();
    expect(getTask(PURGE_TASK_NAME)).toBeDefined();
  });
});
