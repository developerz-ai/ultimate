// A shed whose own nack fails. The round rethrows — the store is the thing failing, and the round
// is what reports it — but the claimed job the shed was FOR went nowhere: it sat `running` until its
// lease lapsed, an attempt spent on a body that never started, and on the final attempt the claim
// dead-lettered it. What is proven: it goes back with the jobs behind it, uncounted.

import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { ctxOf, frozenClock, logger } from '@ultimat3/core';
import { nowMs } from './clock';
import type { ClaimedJob, JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { concurrencyLimiter } from './limits';
import { createAdmission } from './worker-admit';
import type { FleetSlots, SlotGrant } from './worker-fleet-slots';

/** Not an `UltimateError`: it stands in for the store rejecting a statement. */
class StoreDown extends Error {}

/** Two jobs on a memory queue, both claimed, whose FIRST nack rejects and every later one lands. */
async function claimedPair() {
  const base = memoryJobDriver();
  let failNext = true;
  const driver: JobDriver = {
    ...base,
    nack(jobId, nack) {
      if (failNext) {
        failNext = false;
        return Promise.reject(new StoreDown('57P01'));
      }
      return base.nack(jobId, nack);
    },
  };
  for (const n of [1, 2]) {
    await base.enqueue({
      name: 'shed',
      queue: 'default',
      input: { n },
      idempotencyKey: `shed:${n}`,
      maxAttempts: 3,
    });
  }
  const claimed = await base.claim({
    queues: ['default'],
    limit: 2,
    visibilityTimeoutMs: 30_000,
    workerId: 'w1',
  });
  expect(claimed).toHaveLength(2);
  const rows = async () =>
    Promise.all(claimed.map((job) => base.introspect?.job(job.id) ?? Promise.resolve(undefined)));
  return { driver, claimed, rows };
}

afterEach(() => {
  mock.restore();
});

const slots = (grant: SlotGrant): FleetSlots => ({
  acquire: () => Promise.resolve(grant),
  startRenewal: () => () => undefined,
  release: () => Promise.resolve(),
});

async function admitRejects(
  admit: ReturnType<typeof createAdmission>,
  [job, ...behind]: readonly ClaimedJob[],
): Promise<void> {
  if (job === undefined) return expect.unreachable('nothing was claimed');
  let thrown: unknown;
  try {
    await admit(job, 'default', () => behind, nowMs());
  } catch (error) {
    thrown = error;
  }
  // The store's failure still reaches the round: handing back is not swallowing.
  expect(thrown).toBeInstanceOf(StoreDown);
}

describe('a shed whose nack fails hands the job back with the rest', () => {
  test('over the in-process cap', async () => {
    const { driver, claimed, rows } = await claimedPair();
    const limiter = concurrencyLimiter({ ratePerTenant: { limit: 1, windowMs: 60_000 } });
    // The tenant's whole window, spent, so the admission below is shed over the cap.
    limiter.tryAcquire({ queue: 'default' });
    const admit = createAdmission({
      driver,
      limiter,
      fleetSlots: slots({ outcome: 'granted' }),
      workerId: 'w1',
      pollIntervalMs: 25,
      visibilityTimeoutMs: 30_000,
      context: () => ctxOf(),
    });

    await admitRejects(admit, claimed);

    for (const row of await rows()) {
      expect(row?.state).toBe('ready');
      expect(row?.attempt).toBe(0);
    }
  });

  test('over the fleet cap', async () => {
    const { driver, claimed, rows } = await claimedPair();
    const admit = createAdmission({
      driver,
      limiter: concurrencyLimiter({}),
      fleetSlots: slots({ outcome: 'wait', limit: 1, key: undefined }),
      workerId: 'w1',
      pollIntervalMs: 25,
      visibilityTimeoutMs: 30_000,
      context: () => ctxOf(),
    });

    await admitRejects(admit, claimed);

    for (const row of await rows()) {
      expect(row?.state).toBe('ready');
      expect(row?.attempt).toBe(0);
    }
  });
});

describe('a run admitted after its claim window', () => {
  test('is handed back as a shed: no lost lease, no settle failure, the slot given back', async () => {
    const clock = frozenClock('2026-11-19T00:00:00.000Z');
    const driver = memoryJobDriver({ clock });
    await driver.enqueue({
      name: 'late',
      queue: 'default',
      input: {},
      idempotencyKey: 'late:1',
      maxAttempts: 3,
    });
    const askedAt = clock.now().getTime();
    const [job] = await driver.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'w1',
    });
    if (job === undefined) return expect.unreachable('nothing was claimed');
    const released: string[] = [];
    const admit = createAdmission({
      driver,
      limiter: concurrencyLimiter({}),
      // The slot write of a slow store: the batch's tail is admitted past its whole window.
      fleetSlots: {
        acquire: () => {
          clock.advance(30_000);
          return Promise.resolve({ outcome: 'granted' });
        },
        startRenewal: () => () => undefined,
        release: (jobId) => {
          released.push(jobId);
          return Promise.resolve();
        },
      },
      workerId: 'w1',
      pollIntervalMs: 25,
      visibilityTimeoutMs: 30_000,
      clock,
      context: () => ctxOf(),
    });
    const debug = spyOn(logger, 'debug').mockImplementation(() => undefined);
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    const admission = await admit(job, 'default', () => [], askedAt);

    // Before: admitted as a run, its heartbeat reported `jobs.lease.lost` (counted: "may run
    // twice") and the round logged `jobs.worker.settle-failed` for a body that never started.
    expect(admission.kind).toBe('waiting');
    expect(released).toEqual([job.id]);
    expect(debug.mock.calls.filter(([message]) => message === 'jobs.worker.shed')).toEqual([
      ['jobs.worker.shed', expect.objectContaining({ jobId: job.id, reason: 'admitted-late' })],
    ]);
    expect(error).not.toHaveBeenCalled();
    const row = await driver.introspect?.job(job.id);
    expect(row?.state).toBe('ready');
    expect(row?.attempt).toBe(0);
  });
});

describe('a shed row keeps its start-by time', () => {
  test('shed over a cap, then past its expiresAt: settled expired, never run late', async () => {
    const clock = frozenClock('2026-12-23T00:00:00.000Z');
    const driver = memoryJobDriver({ clock });
    await driver.enqueue({
      name: 'nudge',
      queue: 'default',
      input: {},
      idempotencyKey: 'nudge',
      maxAttempts: 3,
      expiresAt: nowMs(clock) + 60_000,
    });
    const claim = (buried: string[] = []) =>
      driver.claim({
        queues: ['default'],
        limit: 1,
        visibilityTimeoutMs: 30_000,
        workerId: 'w1',
        onExhausted: (rows) => buried.push(...rows.map((row) => row.lastError ?? '')),
      });
    const [job] = await claim();
    if (job === undefined) return expect.unreachable('the fresh row was claimable');
    const admit = createAdmission({
      driver,
      clock,
      limiter: concurrencyLimiter({}),
      fleetSlots: slots({ outcome: 'wait', limit: 1, key: undefined }),
      workerId: 'w1',
      pollIntervalMs: 25,
      visibilityTimeoutMs: 30_000,
      context: () => ctxOf({ role: 'worker' }),
    });
    expect((await admit(job, 'default', () => [], nowMs(clock))).kind).toBe('waiting');
    clock.advance(120_000);
    const buried: string[] = [];
    expect(await claim(buried)).toEqual([]);
    expect(buried).toEqual(['expired']);
  });
});
