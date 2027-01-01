// The sweep where no worker claims it or no scheduler fires it: any role's process sweeps, one
// process per hour for the whole fleet, and none at all while the hourly job is doing it. Production,
// 2026-12: a web-only app had written 552 rows to `x_rate_limit` and deleted none, ever.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, type FrozenClock, frozenClock, installLogSink, type Role } from '@ultimat3/core';
import type { LeaseStore, PurgeTarget } from '@ultimat3/jobs';
import {
  getJob,
  memoryEventBus,
  memoryLeaseStore,
  memoryStepStore,
  resetJobs,
  resetTasks,
  stepRunner,
} from '@ultimat3/jobs';
import { PURGE_JOB_NAME } from './purge-names';
import type { RetentionStores } from './runtime-purge';
import { installRetentionSweep, SWEEP_LEASE_KEY } from './runtime-purge';
import { startRetentionFallback } from './runtime-purge-fallback';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const target = (name: string, purge: () => Promise<number>): PurgeTarget => ({
  name,
  purgeExpired: purge,
});

/** A boot whose sweeps are counted; `sessions` is the one a test replaces. */
const stores = (
  passes: string[],
  sessions: () => Promise<number> = () => Promise.resolve(0),
): RetentionStores => ({
  idempotency: undefined,
  rateLimit: undefined,
  totpReplay: undefined,
  events: { ...memoryEventBus(), purgeExpired: () => Promise.resolve(0) },
  sessions: target('x_sessions', sessions),
  verifications: target('x_verifications', () => Promise.resolve(0)),
  outbox: target('x_outbox', () => Promise.resolve(2)),
  jobs: target('x_jobs', () => {
    passes.push('pass');
    return Promise.resolve(1);
  }),
});

/** Timers a test fires by hand, in the order they were asked for. */
const manual = () => {
  const waiting: { readonly ms: number; readonly run: () => void }[] = [];
  let asked: () => void = () => undefined;
  return {
    waiting,
    schedule: (ms: number, run: () => void) => {
      const entry = { ms, run };
      waiting.push(entry);
      asked();
      return () => {
        const at = waiting.indexOf(entry);
        if (at !== -1) waiting.splice(at, 1);
      };
    },
    /** Fire the timer waiting now. Settles when the next is asked for: that pass is over. */
    fire(): Promise<void> {
      const over = Promise.withResolvers<void>();
      asked = () => over.resolve();
      waiting.shift()?.run();
      return over.promise;
    },
  };
};

const replica = (roles: readonly Role[], leases: LeaseStore | undefined, clock: FrozenClock) => {
  const timers = manual();
  const stop = startRetentionFallback({
    roles,
    leases,
    clock,
    schedule: timers.schedule,
    random: () => 0,
  });
  return { timers, stop };
};

/** The declared hourly job, run as a worker runs it. */
async function runJob(): Promise<void> {
  const handle = getJob(PURGE_JOB_NAME);
  if (handle === undefined) expect.unreachable(`${PURGE_JOB_NAME} was never declared`);
  const runner = stepRunner({
    runId: crypto.randomUUID(),
    jobName: handle.name,
    store: memoryStepStore(),
  });
  await handle.run({
    input: {},
    step: runner.step,
    ctx: ctxOf({ role: 'worker' }),
    attempt: 1,
    finalAttempt: false,
    progress: () => undefined,
    jobId: 'job-1',
    runId: 'run-1',
  });
}

const releases: (() => void)[] = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
  resetJobs();
  resetTasks();
});

const install = (input: RetentionStores, leases?: LeaseStore): void => {
  releases.push(installRetentionSweep(input, leases));
};

describe('a deployment with no worker or no scheduler', () => {
  test.each([[['web']], [['sync']], [['worker']], [['scheduler']]] as [Role[]][])(
    '%p sweeps within minutes of its boot, then once an hour',
    async (roles) => {
      const clock = frozenClock('2026-12-20T00:00:00Z');
      const passes: string[] = [];
      install(stores(passes));
      const { timers, stop } = replica(roles, memoryLeaseStore({ clock }), clock);

      expect(timers.waiting[0]?.ms).toBeLessThanOrEqual(2 * MINUTE);
      await timers.fire();
      expect(passes).toHaveLength(1);

      // Asked four times an hour, so a replica that died holding the hour is not missed for long.
      for (let tick = 0; tick < 3; tick += 1) {
        clock.advance(15 * MINUTE);
        await timers.fire();
      }
      expect(passes).toHaveLength(1);
      clock.advance(15 * MINUTE);
      await timers.fire();
      expect(passes).toHaveLength(2);
      await stop?.();
      expect(timers.waiting).toHaveLength(0);
    },
  );

  test('three replicas over one lease store are one pass an hour between them', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const passes: string[] = [];
    install(stores(passes));
    const leases = memoryLeaseStore({ clock });
    const fleet = [0, 1, 2].map(() => replica(['web'], leases, clock));

    await Promise.all(fleet.map(({ timers }) => timers.fire()));
    expect(passes).toHaveLength(1);
    clock.advance(HOUR);
    await Promise.all(fleet.map(({ timers }) => timers.fire()));
    expect(passes).toHaveLength(2);
    for (const { stop } of fleet) await stop?.();
  });

  test('one table that fails is said by name, and the rest are still swept', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const passes: string[] = [];
    install(stores(passes, () => Promise.reject(new TypeError('x_sessions is locked'))));
    const lines: Record<string, unknown>[] = [];
    releases.push(
      installLogSink((line) => lines.push(JSON.parse(line) as Record<string, unknown>)),
    );
    const { timers, stop } = replica(['web'], memoryLeaseStore({ clock }), clock);

    await timers.fire();
    await stop?.();

    expect(passes).toHaveLength(1);
    expect(lines).toMatchObject([
      { level: 'warn', msg: 'retention.sweep_failed', table: 'x_sessions' },
      { level: 'info', msg: 'jobs.purge.swept', removed: 3 },
    ]);
  });

  test('a lease store that cannot answer costs that tick, never the timer', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const passes: string[] = [];
    install(stores(passes));
    let away = true;
    const inner = memoryLeaseStore({ clock });
    const leases: LeaseStore = {
      ...inner,
      acquire: (...input) =>
        away ? Promise.reject(new TypeError('connection refused')) : inner.acquire(...input),
    };
    const { timers, stop } = replica(['web'], leases, clock);
    await timers.fire();
    expect(passes).toHaveLength(0);
    away = false;
    await timers.fire();
    expect(passes).toHaveLength(1);
    await stop?.();
  });

  test('stop() waits for the pass in flight and starts no further table', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const passes: string[] = [];
    const reached = Promise.withResolvers<void>();
    const deleting = Promise.withResolvers<number>();
    install(
      stores(passes, () => {
        reached.resolve();
        return deleting.promise;
      }),
    );
    const leases = memoryLeaseStore({ clock });
    const { timers, stop } = replica(['web'], leases, clock);
    void timers.fire();
    await reached.promise;
    let stopped = false;
    const stopping = Promise.resolve(stop?.()).then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The pool closes after this returns: a delete still running would meet a closed connection.
    expect(stopped).toBe(false);
    deleting.resolve(0);
    await stopping;
    expect(passes).toHaveLength(0);
    // The hour is given back, so the pod replacing this one sweeps what was left.
    expect(await leases.held(SWEEP_LEASE_KEY)).toBe(0);
  });
});

describe('a deployment whose hourly job runs', () => {
  test('one process holding both roles starts no fallback at all', () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const { timers, stop } = replica(
      ['web', 'worker', 'scheduler'],
      memoryLeaseStore({ clock }),
      clock,
    );
    expect(stop).toBeNull();
    expect(timers.waiting).toHaveLength(0);
  });

  test('a pass the job finished holds the lease, so no web replica sweeps beside it', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const passes: string[] = [];
    const leases = memoryLeaseStore({ clock });
    install(stores(passes), leases);
    await runJob();
    expect(passes).toHaveLength(1);
    expect(await leases.held(SWEEP_LEASE_KEY)).toBe(1);

    const { timers, stop } = replica(['web'], leases, clock);
    // An hour and a half: the job's own next pass is late, not gone.
    for (let tick = 0; tick < 6; tick += 1) {
      await timers.fire();
      clock.advance(15 * MINUTE);
    }
    expect(passes).toHaveLength(1);
    // Every later pass pushes it out; three hours without one is a job nobody runs any more.
    await runJob();
    expect(passes).toHaveLength(2);
    clock.advance(3 * HOUR + 1);
    await timers.fire();
    expect(passes).toHaveLength(3);
    await stop?.();
  });
});
