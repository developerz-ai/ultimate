// The gate's two memory reports: the startup plan every pool prints, and the peak broken down by
// the phases and overlapping pools resident at that instant. Readings are injected; no test depends
// on the machine's cgroup or CPU count.

import { describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no temp-directory, tmpdir or path-join API; the fixture needs an isolated scratch dir.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PoolInput } from './concurrency-budget';
import * as concurrency from './concurrency-budget';
import { memoryBudget, widths } from './concurrency-budget';
import { msg } from './messages';
import { gateMemoryPlan, peakReport, sharedBudgetLine } from './verify-memory';

const GIB = 1024 ** 3;
const ENV: Readonly<Record<string, string | undefined>> = {
  ULTIMATE_TEST_MEMORY_BUDGET: '3g',
};

/** Readings fully injected: neither the cgroup nor the CPU quota of the test machine is read. */
const readings = (bytes: number, source: 'cgroup' | 'machine', cpus = 8): PoolInput => ({
  env: ENV,
  cpu: { cpus, source: 'machine' },
  memory: { bytes, source },
  budget: memoryBudget(ENV, cpus, { bytes, source }, source === 'cgroup' ? 2 * bytes : bytes),
});

describe('startup memory plan', () => {
  test('every planned pool width and the shared budget are printed', () => {
    const reading = readings(8 * GIB, 'cgroup', 12);
    const line = sharedBudgetLine(reading);
    expect(line).toContain(`${reading.budget.availableBytes} bytes available`);
    expect(line).toContain('cgroup memory.max 8192 MiB');
    const sizes = widths(reading);
    expect(line).toContain(`workers ${sizes.testWorkers}, bundler ${sizes.bundler}`);
    expect(line).toContain(`compiler ${sizes.compiler}, app gates ${sizes.appGates}`);
  });

  test('a run without a finite cgroup limit reports the host envelope', () => {
    const reading = readings(16 * GIB, 'machine', 4);
    const line = sharedBudgetLine(reading);
    expect(line).toContain('host RAM 16384 MiB');
    expect(line).toContain(`${reading.budget.availableBytes} bytes available`);
  });

  test('two consecutive suites share one lane beside a static check only when both fit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-overlap-plan-'));
    const read = spyOn(concurrency, 'budgetReadings');
    const input = { root, env: ENV, only: ['boundaries', 'live', 'job'] };
    try {
      read.mockReturnValue(readings(8 * GIB, 'cgroup'));
      const fitting = await gateMemoryPlan(input);
      expect(fitting.lines[1]).toContain('standalone pool ceilings:');
      // Of 3072 MiB, reserve 1280 for one suite and 1536 for boundaries; split the 256 left.
      expect(fitting.lines[2]).toBe('overlap allocation: live/job: 1408 MiB, boundaries: 1664 MiB');

      read.mockReturnValue(readings(2 * GIB, 'cgroup'));
      const insufficient = await gateMemoryPlan(input);
      expect(insufficient.lines[2]).toBe('overlap allocation: none');
    } finally {
      read.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the gate plan embeds the shared-budget line before the per-suite lines', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-verify-memory-'));
    try {
      const plan = await gateMemoryPlan({ root, env: ENV });
      const explicit = await gateMemoryPlan({ root, env: ENV, workers: 7, only: ['unit'] });
      expect(explicit.lines[1]).toContain('workers 7');
      expect(explicit.lines.at(-1)).toContain('7 workers (--workers)');
      const lint = await gateMemoryPlan({
        root,
        only: ['lint'],
        env: { ULTIMATE_TEST_MAX_WORKERS: 'invalid' },
      });
      expect(lint.lines[1]).toContain('workers none');
      expect(plan.lines.length).toBeGreaterThan(2);
      expect(plan.lines[1]).toMatch(
        /^shared budget .*workers \d+, bundler \d+, compiler \d+, app gates \d+$/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('attributed peak report', () => {
  const peak = {
    peakBytes: 4.5 * 2 ** 20,
    at: 1000,
    phases: ['live', 'budgets'],
    pools: [{ label: 'workers', bytes: 3 * 2 ** 20 }],
    parentBytes: 2 ** 20,
    unknownBytes: 2 ** 19,
  };
  test('reports fractional MiB, UTC and simultaneous phases and pools', () => {
    const report = peakReport(peak);
    expect(report).toContain('4.5 MiB at 1970-01-01T00:00:01.000Z');
    expect(report).toContain('peak phases: live, budgets');
    expect(report).toContain('peak pools: workers 3 MiB, parent 1 MiB, unclassified 0.5 MiB');
  });
  test('no reading differs from a measured zero', () => {
    expect(peakReport(undefined)).toBe(msg('cli.verify.peakUnmeasured'));
    expect(
      peakReport({ ...peak, pools: [], parentBytes: 0, unknownBytes: 0, peakBytes: 0 }),
    ).toContain('0 MiB at');
  });
});
