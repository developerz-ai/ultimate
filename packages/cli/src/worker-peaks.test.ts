// The per-worker figure a plan divides by: the p95 of the worker peaks earlier runs measured, per
// suite, and the documented default until enough of them exist.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-dir primitive.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun ships no temp-dir primitive.
import { tmpdir } from 'node:os';
import { ISOLATED_WORKER_BYTES, WORKER_BYTES } from './test-workers';
import {
  KEPT_PEAKS,
  MIN_PEAKS,
  p95,
  perWorkerBytes,
  readWorkerPeaks,
  recordWorkerPeaks,
  suiteKey,
} from './worker-peaks';

const MiB = 2 ** 20;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
/** A store directory of this test's own, removed after it. */
const scratch = (): string => {
  const dir = mkdtempSync(`${tmpdir()}/worker-peaks-`);
  dirs.push(dir);
  return dir;
};

describe('unit · the measured per-worker peak', () => {
  test('p95 is the nearest-rank 95th percentile', () => {
    const values = Array.from({ length: 20 }, (_, index) => (index + 1) * MiB);
    expect(p95(values)).toBe(19 * MiB);
    expect(p95([3 * MiB])).toBe(3 * MiB);
  });
  test('too few samples plan on the documented default, never on one lucky worker', () => {
    expect(perWorkerBytes('unit', {})).toBe(WORKER_BYTES);
    expect(perWorkerBytes('unit', { unit: [200 * MiB] })).toBe(WORKER_BYTES);
    // An isolated suite's default is its own measured figure.
    expect(perWorkerBytes(suiteKey('contract', true), {})).toBe(ISOLATED_WORKER_BYTES);
    expect(suiteKey('contract', true)).toBe('contract:isolate');
    expect(suiteKey(undefined, false)).toBe('all');
  });
  test('enough samples plan on their p95, per suite', () => {
    const unit = Array.from({ length: MIN_PEAKS }, () => 600 * MiB);
    expect(perWorkerBytes('unit', { unit })).toBe(600 * MiB);
    expect(perWorkerBytes('contract', { unit })).toBe(WORKER_BYTES);
  });
  test('recorded peaks persist, newest kept, per suite', async () => {
    const dir = scratch();
    await recordWorkerPeaks(dir, 'unit', [1 * MiB, 2 * MiB]);
    await recordWorkerPeaks(
      dir,
      'unit',
      Array.from({ length: KEPT_PEAKS }, () => 9 * MiB),
    );
    await recordWorkerPeaks(dir, 'contract', [5 * MiB]);
    const store = await readWorkerPeaks(dir);
    expect(store['unit']).toHaveLength(KEPT_PEAKS);
    expect(store['unit']?.every((peak) => peak === 9 * MiB)).toBe(true);
    expect(store['contract']).toEqual([5 * MiB]);
  });
  test('a missing or corrupt store is an empty one: the default plans', async () => {
    const dir = scratch();
    expect(await readWorkerPeaks(dir)).toEqual({});
    await Bun.write(`${dir}/worker-peaks.json`, '{not json');
    expect(await readWorkerPeaks(dir)).toEqual({});
    await Bun.write(`${dir}/worker-peaks.json`, '{"unit":["x",-1,5]}');
    expect(await readWorkerPeaks(dir)).toEqual({ unit: [5] });
  });
  test('no samples recorded writes nothing', async () => {
    const dir = scratch();
    await recordWorkerPeaks(dir, 'unit', []);
    expect(await Bun.file(`${dir}/worker-peaks.json`).exists()).toBe(false);
  });
});
