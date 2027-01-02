// The worker's claim loop stamps its heartbeat (`loop-heartbeat.ts`): a claim that never returns
// — the event loop alive, the claim loop stuck — is stale within the bound, a worker RESTING on a
// live wake stays fresh however long it rests, and a stopped worker is not judged at all.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import { dbUnavailable, longestAnswerMs, POOL_PROFILES, POOLER_ENV } from '@ultimat3/db';
import { resetJobDriver } from './adapter';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { setWakeLive } from './enqueue-signal';
import { useFakeTime } from './fake-time-fixture';
import { resetJobs } from './job';
import { LIVENESS_FLOOR_MS, staleLoops } from './loop-heartbeat';
import { jobWorker } from './worker';

// Without a pooler, whatever this machine's environment names: behind one the bound is longer.
const ownPooler = Bun.env[POOLER_ENV];
beforeAll(() => {
  delete Bun.env[POOLER_ENV];
});
afterAll(() => {
  if (ownPooler !== undefined) Bun.env[POOLER_ENV] = ownPooler;
});

afterEach(() => {
  resetJobs();
  resetJobDriver();
  setWakeLive(false);
});

const context = () => ctxOf({ role: 'worker', buildId: 'test' });
const time = useFakeTime();

describe('unit · worker heartbeat', () => {
  test('a claim that never returns turns the worker stale within its bound', async () => {
    const driver = memoryJobDriver();
    let claims = 0;
    let release = (): void => undefined;
    const wedged: JobDriver = {
      ...driver,
      async claim(options) {
        claims += 1;
        if (claims === 2) await new Promise<void>((done) => (release = done));
        return driver.claim(options);
      },
    };
    const worker = jobWorker({
      driver: wedged,
      pollIntervalMs: 25,
      context,
      drainOnShutdown: false,
    });
    worker.start();
    try {
      await time.until(() => claims === 2);
      await time.advance(LIVENESS_FLOOR_MS - 1_000, 1_000);
      expect(staleLoops()).toEqual([]);
      await time.advance(2_000, 1_000);
      expect(staleLoops().map((loop) => [loop.name, loop.reason])).toEqual([['jobWorker', 'held']]);
    } finally {
      release();
      await worker.stop();
    }
    expect(staleLoops()).toEqual([]);
  });

  test('a claim the pool gives up after all its own bounds is no stuck loop, and one past them is', async () => {
    const driver = memoryJobDriver();
    /** Postgres went silent: the longest the pool takes to say so. */
    const silence = longestAnswerMs(POOL_PROFILES.worker);
    let claims = 0;
    const silent: JobDriver = {
      ...driver,
      async claim(options) {
        claims += 1;
        if (claims === 2) {
          await time.sleep(silence);
          throw dbUnavailable('no answer');
        }
        if (claims === 4) await new Promise<never>(() => undefined);
        return driver.claim(options);
      },
    };
    const worker = jobWorker({
      driver: silent,
      pollIntervalMs: 25,
      context,
      drainOnShutdown: false,
    });
    worker.start();
    await time.until(() => claims === 2);
    await time.advance(silence - 1_000, 1_000);
    expect(claims).toBe(2);
    expect(staleLoops()).toEqual([]);
    // The bound grew, and did not go away: a claim nobody gives up is named 30 s after that.
    await time.until(() => claims === 4, 60_000, 25);
    await time.advance(silence, 1_000);
    expect(staleLoops()).toEqual([]);
    await time.advance(30_000, 1_000);
    expect(staleLoops().map((loop) => [loop.name, loop.reason])).toEqual([['jobWorker', 'held']]);
    // Never settled, so it is not drained: the heartbeat ends with the loop.
    void worker.stop();
    expect(staleLoops()).toEqual([]);
  });

  test('an idle worker resting on a live wake stays fresh for minutes', async () => {
    setWakeLive(true);
    const worker = jobWorker({
      driver: memoryJobDriver(),
      pollIntervalMs: 25,
      context,
      drainOnShutdown: false,
    });
    worker.start();
    try {
      await time.advance(5 * 60_000, 500);
      // It did rest: the wait in hand is the 60 s rest, not a 5 s poll.
      expect((await worker.stats()).pollDelayMs).toBeGreaterThan(5_000);
      expect(staleLoops()).toEqual([]);
    } finally {
      await worker.stop();
    }
  });
});
