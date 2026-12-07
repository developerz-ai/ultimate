// The per-worker figure a plan divides by: the p95 of the worker peaks earlier runs measured, per
// suite, and the documented default until enough of them exist.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-dir primitive.
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun ships no temp-dir primitive.
import { tmpdir } from 'node:os';
import { ISOLATED_WORKER_BYTES, WORKER_BYTES } from './test-workers';
import {
  KEPT_PEAKS,
  MIN_PEAKS,
  p95,
  perWorkerBytes,
  readSuitePeaks,
  recordWorkerPeaks,
  suiteDir,
  suiteKey,
  suitePlan,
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
  test('learned whole-tree cost reduces suite width inside its admitted lane', async () => {
    const dir = scratch();
    const env = { ULTIMATE_HEAVY_DIR: dir, ULTIMATE_LANE_BYTES: '4g' };
    const input = {
      memory: { bytes: 64 * 1024 * MiB, source: 'machine' as const },
      cpu: { cpus: 16, source: 'machine' as const },
      coreCap: 16,
    };
    const key = 'project:unit';
    expect((await suitePlan(env, key, input)).workers).toBe(3);
    recordWorkerPeaks(dir, key, Array(MIN_PEAKS).fill(3 * 1024 * MiB));
    const measured = await suitePlan(env, key, input);
    expect(measured.budgetBytes).toBe(4 * 1024 * MiB);
    expect(measured.workers).toBe(1);
  });

  test('p95 is the nearest-rank 95th percentile', () => {
    const values = Array.from({ length: 20 }, (_, index) => (index + 1) * MiB);
    expect(p95(values)).toBe(19 * MiB);
    expect(p95([3 * MiB])).toBe(3 * MiB);
  });
  test('too few samples plan on the documented default, never on one lucky worker', () => {
    const unit = suiteKey('/app', 'unit', false);
    expect(perWorkerBytes(unit, [])).toBe(WORKER_BYTES);
    expect(perWorkerBytes(unit, [200 * MiB])).toBe(WORKER_BYTES);
    // An isolated suite's default is its own measured figure.
    expect(perWorkerBytes(suiteKey('/app', 'contract', true), [])).toBe(ISOLATED_WORKER_BYTES);
  });
  test('enough samples plan on their p95', () => {
    const peaks = Array.from({ length: MIN_PEAKS }, () => 600 * MiB);
    expect(perWorkerBytes(suiteKey('/app', 'unit', false), peaks)).toBe(600 * MiB);
  });

  // Two checkouts on one machine share the ledger's directory: a light suite in one must never
  // stand in for a heavy one in the other.
  test('a suite is keyed by its project as well as its type and mode', () => {
    expect(suiteKey('/a', 'unit', true)).not.toBe(suiteKey('/b', 'unit', true));
    expect(suiteKey('/a', 'unit', true)).not.toBe(suiteKey('/a', 'unit', false));
    expect(suiteKey('/a', undefined, false)).toEndWith(':all');
    expect(suiteKey('/a', 'unit', true)).toEndWith(':unit:isolate');
  });

  test('recorded peaks persist, newest kept, per suite', () => {
    const dir = scratch();
    recordWorkerPeaks(dir, 'p:unit', [1 * MiB, 2 * MiB]);
    for (let batch = 0; batch < KEPT_PEAKS; batch += 1) recordWorkerPeaks(dir, 'p:unit', [9 * MiB]);
    recordWorkerPeaks(dir, 'p:contract', [5 * MiB]);
    const unit = readSuitePeaks(dir, 'p:unit');
    expect(unit).toHaveLength(KEPT_PEAKS);
    expect(unit.every((peak) => peak === 9 * MiB)).toBe(true);
    expect(readSuitePeaks(dir, 'p:contract')).toEqual([5 * MiB]);
  });

  // Two batches releasing at once (`test-slots.ts`) each write a record of their own: neither can
  // read the other's snapshot and rename over it.
  test('overlapping writes from two batches both survive', async () => {
    const dir = scratch();
    await Promise.all([
      Promise.resolve().then(() => recordWorkerPeaks(dir, 'p:unit', [1 * MiB])),
      Promise.resolve().then(() => recordWorkerPeaks(dir, 'p:unit', [2 * MiB])),
      Promise.resolve().then(() => recordWorkerPeaks(dir, 'p:contract', [3 * MiB])),
    ]);
    expect([...readSuitePeaks(dir, 'p:unit')].sort()).toEqual([1 * MiB, 2 * MiB]);
    expect(readSuitePeaks(dir, 'p:contract')).toEqual([3 * MiB]);
  });

  // With the store full, one writer's prune must not unlink another writer's staging file before
  // that writer renames it in: staging names are never read or pruned.
  test("a full store's prune leaves another writer's staging file alone", () => {
    const dir = scratch();
    for (let batch = 0; batch < KEPT_PEAKS; batch += 1) recordWorkerPeaks(dir, 'p:unit', [1]);
    const staging = `${suiteDir(dir, 'p:unit')}/.000000000000000000-1-pending.json`;
    writeFileSync(staging, '[2]');
    recordWorkerPeaks(dir, 'p:unit', [3]);
    expect(existsSync(staging)).toBe(true);
    expect(readSuitePeaks(dir, 'p:unit')).toHaveLength(KEPT_PEAKS);
  });

  // The ledger outlives checkouts: a suite nobody recorded for 60 days is removed on the next write.
  test('a stale suite directory is pruned when another suite records', () => {
    const dir = scratch();
    recordWorkerPeaks(dir, 'gone:unit', [1]);
    const gone = suiteDir(dir, 'gone:unit');
    writeFileSync(`${gone}/000000000000000001-1-old.json`, '[1]');
    rmSync(
      `${gone}/${readdirSync(gone)
        .filter((name) => !name.startsWith('000000000000000001'))
        .at(0)}`,
    );
    recordWorkerPeaks(dir, 'here:unit', [2]);
    expect(existsSync(gone)).toBe(false);
    expect(readSuitePeaks(dir, 'here:unit')).toEqual([2]);
  });

  // A prune removes the stale records it saw, never the directory under a writer's fresh record.
  test("a stale suite's prune keeps a staging file that arrived meanwhile", () => {
    const dir = scratch();
    recordWorkerPeaks(dir, 'old:unit', [1]);
    const old = suiteDir(dir, 'old:unit');
    for (const name of readdirSync(old)) rmSync(`${old}/${name}`);
    writeFileSync(`${old}/000000000000000001-1-old.json`, '[1]');
    writeFileSync(`${old}/.000000000000000002-2-pending.json`, '[2]');
    recordWorkerPeaks(dir, 'here:unit', [3]);
    expect(existsSync(`${old}/000000000000000001-1-old.json`)).toBe(false);
    expect(existsSync(`${old}/.000000000000000002-2-pending.json`)).toBe(true);
  });

  test('a missing or corrupt record is skipped: the default plans', () => {
    const dir = scratch();
    expect(readSuitePeaks(dir, 'p:unit')).toEqual([]);
    recordWorkerPeaks(dir, 'p:unit', [5]);
    writeFileSync(`${suiteDir(dir, 'p:unit')}/0-corrupt.json`, '{not json');
    writeFileSync(`${suiteDir(dir, 'p:unit')}/1-bad.json`, '["x",-1]');
    expect(readSuitePeaks(dir, 'p:unit')).toEqual([5]);
  });

  test('no samples recorded writes nothing', () => {
    const dir = scratch();
    recordWorkerPeaks(dir, 'p:unit', []);
    expect(existsSync(suiteDir(dir, 'p:unit'))).toBe(false);
  });
});
