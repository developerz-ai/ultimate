// A test run's lease, against a real ledger: the width it is given and what its children inherit.

import { afterEach, describe, expect, test } from 'bun:test';
// why: a temp ledger per test, and a gate made unopenable; Bun ships no mkdtemp or mkdir.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { HEAVY_HOLD_ENV } from './heavy-env';
import { flockBinding } from './heavy-flock';
import { readLedger } from './heavy-ledger';
import {
  E2E_LANE_PEAK_MB,
  REPO_E2E_PEAK_MB,
  TEST_RUN_BASE_MB,
  TEST_WORKER_PEAK_MB,
} from './heavy-weights';
import { machineLease, suiteWeight } from './test-slots';
import { PARENT_RESERVE_BYTES } from './test-workers';
import { readSuitePeaks } from './worker-peaks';

// flock(2) does not exist on Windows, where admission is off (`heavy-flock.ts`).
const NO_FLOCK = process.platform === 'win32';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ledger = (workers: number) => {
  const dir = mkdtempSync(join(tmpdir(), 'test-slots-'));
  dirs.push(dir);
  return {
    NODE_ENV: 'development',
    ULTIMATE_HEAVY_DIR: dir,
    ULTIMATE_HEAVY_MEMORY: `${String(2 * TEST_RUN_BASE_MB + workers * TEST_WORKER_PEAK_MB)}m`,
    ULTIMATE_HEAVY_CORES: '16',
  };
};

const lease = (env: Record<string, string>, exact = false) => {
  const take = machineLease(env, { cwd: '/app', label: 'test', ...(exact ? { exact } : {}) });
  if (take === undefined) expect.unreachable('the lease is on');
  return take;
};

describe.skipIf(NO_FLOCK)('machineLease', () => {
  test('a run narrows to the workers the ledger has room for, and hands its children the hold', async () => {
    const take = lease(ledger(3));
    const first = await take(2);
    expect(first.count).toBe(2);
    expect(first.env?.[HEAVY_HOLD_ENV]).toContain('/holds/');
    expect(first.fds).toHaveLength(1);
    const second = await take(4);
    expect(second.count).toBe(1);
    first.release();
    second.release();
  });

  test('the core cap narrows a default run', async () => {
    const take = lease({ ...ledger(8), ULTIMATE_HEAVY_CORES: '2' });
    const held = await take(6);
    expect(held.count).toBe(2);
    held.release();
  });

  test('an explicit width is neither capped nor narrowed', async () => {
    const take = lease({ ...ledger(8), ULTIMATE_HEAVY_CORES: '2' }, true);
    const held = await take(6);
    expect(held.count).toBe(6);
    held.release();
  });

  test('a released lease is room for the next run', async () => {
    const take = lease(ledger(1));
    (await take(1)).release();
    const again = await take(1);
    expect(again.count).toBe(1);
    again.release();
  });

  test('inside a test run nothing is reserved and the ask stands', async () => {
    const take = machineLease({ NODE_ENV: 'test' }, { cwd: '/app', label: 'test' });
    const held = await take?.(5);
    expect(held?.count).toBe(5);
    expect(held?.env).toEqual({});
  });

  test('ULTIMATE_TEST_SLOTS=0 still turns the lease off', () => {
    expect(
      machineLease({ ULTIMATE_TEST_SLOTS: '0' }, { cwd: '/app', label: 'test' }),
    ).toBeUndefined();
  });

  test('an e2e lane reserves a browser, not a test worker', () => {
    expect(suiteWeight('e2e')).toEqual({ unitMb: E2E_LANE_PEAK_MB, baseMb: 0 });
    expect(suiteWeight('unit')).toEqual({
      unitMb: TEST_WORKER_PEAK_MB,
      baseMb: TEST_RUN_BASE_MB,
    });
    // This repository's own e2e, 64 files that boot and build apps, is not one app's browser lane.
    const repository = join(import.meta.dir, '..', '..', '..');
    expect(suiteWeight('e2e', undefined, repository)).toEqual({
      unitMb: REPO_E2E_PEAK_MB,
      baseMb: 0,
    });
    expect(suiteWeight('e2e', undefined, join(repository, 'examples', 'dummy'))).toEqual({
      unitMb: E2E_LANE_PEAK_MB,
      baseMb: 0,
    });
  });

  test('a batch re-plans against the memory free right now, never below one', async () => {
    const GiB = 2 ** 30;
    const take = machineLease(ledger(8), {
      cwd: '/app',
      label: 'test',
      perWorkerBytes: GiB,
      available: () => 2 * GiB + PARENT_RESERVE_BYTES,
    });
    const held = await take?.(6);
    expect(held?.count).toBe(2);
    held?.release();
    const starved = machineLease(ledger(8), { cwd: '/app', label: 't', available: () => 0 });
    const one = await starved?.(6);
    expect(one?.count).toBe(1);
    one?.release();
  });

  // #1468: narrowed by live memory to one worker, the lease hands back the other three: a second
  // batch that needs three workers is admitted while the first still runs, not queued behind it.
  test('a lease narrowed by live memory shrinks its reservation to the width it got', async () => {
    const GiB = 2 ** 30;
    const env = ledger(4);
    let free = 0;
    const take = machineLease(env, {
      cwd: '/app',
      label: 't',
      perWorkerBytes: TEST_WORKER_PEAK_MB * 2 ** 20,
      available: () => free,
    });
    const narrowed = await take?.(4);
    expect(narrowed?.count).toBe(1);
    const binding = await flockBinding();
    if (!binding.ok) return expect.unreachable(binding.reason);
    const view = readLedger(env.ULTIMATE_HEAVY_DIR, binding.tryLock);
    expect(view.holds.map((one) => one.mb)).toEqual([TEST_RUN_BASE_MB + TEST_WORKER_PEAK_MB]);
    free = 64 * GiB;
    const beside = await take?.(3);
    expect(beside?.count).toBe(3);
    beside?.release();
    narrowed?.release();
  });

  // Two shrinks started before either is awaited: each re-checks the width under the gate, so the
  // second cannot raise the hold back above the first's.
  test('concurrent shrinks keep the narrowest width', async () => {
    const env = ledger(4);
    const take = machineLease(env, { cwd: '/app', label: 't', available: () => Infinity });
    const held = await take?.(4);
    expect(held?.count).toBe(4);
    await Promise.all([held?.shrink?.(1), held?.shrink?.(2)]);
    const binding = await flockBinding();
    if (!binding.ok) return expect.unreachable(binding.reason);
    const view = readLedger(env.ULTIMATE_HEAVY_DIR, binding.tryLock);
    expect(view.holds.map((one) => one.mb)).toEqual([TEST_RUN_BASE_MB + TEST_WORKER_PEAK_MB]);
    held?.release();
  });

  // A shrink that fails after admission (here: the gate cannot be opened) must not strand the
  // granted hold: the lease is released, then the failure surfaces.
  test('a shrink that fails releases the lease and rethrows', async () => {
    const env = ledger(4);
    const gate = join(env.ULTIMATE_HEAVY_DIR, 'gate');
    const take = machineLease(env, {
      cwd: '/app',
      label: 't',
      perWorkerBytes: TEST_WORKER_PEAK_MB * 2 ** 20,
      // Read once admission is granted, before the shrink: a directory where the gate file was.
      available: () => {
        rmSync(gate, { force: true });
        mkdirSync(gate);
        return 0;
      },
    });
    await expect(take?.(4)).rejects.toThrow();
    const binding = await flockBinding();
    if (!binding.ok) return expect.unreachable(binding.reason);
    expect(readLedger(env.ULTIMATE_HEAVY_DIR, binding.tryLock).holds).toEqual([]);
  });

  // A queued lease is narrowed by what is free once it is ADMITTED: the memory the holder ahead of
  // it held is free by then, and a reading taken before the wait would keep the batch narrow.
  test('live memory is read when the lease is granted, not before it queued', async () => {
    const GiB = 2 ** 30;
    // Room for the holder's four workers and no fifth: the second batch must wait for it.
    const env = ledger(3);
    let free = 64 * GiB;
    const take = machineLease(env, {
      cwd: '/app',
      label: 't',
      perWorkerBytes: GiB,
      available: () => free,
    });
    // A holder takes the whole ledger at full width: the next batch queues behind it while memory
    // is short.
    const holder = await take?.(4);
    expect(holder?.count).toBe(4);
    free = 0;
    const queued = take?.(4);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The holder exits and its memory is free again, before the queued batch is admitted.
    free = 4 * GiB + PARENT_RESERVE_BYTES;
    holder?.release();
    const held = await queued;
    expect(held?.count).toBe(4);
    held?.release();
  });

  test('an explicit width is not narrowed by live memory either', async () => {
    const take = machineLease(ledger(8), {
      cwd: '/app',
      label: 't',
      exact: true,
      available: () => 0,
    });
    const held = await take?.(3);
    expect(held?.count).toBe(3);
    held?.release();
  });

  test.skipIf(process.platform !== 'linux')(
    "each worker's resident peak is recorded beside the ledger, per suite",
    async () => {
      const env = ledger(8);
      const take = machineLease(env, { cwd: '/app', label: 't', suite: 'unit:isolate' });
      const held = await take?.(2);
      // Two live children of this process stand in for a batch's workers: sampled as they start.
      const workers = [Bun.spawn(['sleep', '30']), Bun.spawn(['sleep', '30'])];
      held?.watch?.(process.pid);
      held?.release();
      for (const worker of workers) worker.kill();
      await Promise.all(workers.map((worker) => worker.exited));
      // Written before release returns: nothing to wait for.
      const peaks = readSuitePeaks(env.ULTIMATE_HEAVY_DIR, 'unit:isolate');
      expect(peaks.length).toBeGreaterThanOrEqual(2);
      for (const peak of peaks) expect(peak).toBeGreaterThan(0);
    },
  );
});
