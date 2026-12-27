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
import {
  GATE_PARENT_PEAK_MB,
  LINT_PEAK_MB,
  MANIFEST_PEAK_MB,
  REPO_E2E_PEAK_MB,
} from './heavy-weights';
import { msg } from './messages';
import { ISOLATED_WORKER_BYTES } from './test-workers';
import { gateMemoryPlan, overlapAllocations, peakReport, sharedBudgetLine } from './verify-memory';
import type { VerifyStepName } from './verify-step';
import { VERIFY_STEP_NAMES } from './verify-step';
import { suiteKey, suitePlan } from './worker-peaks';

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
    // Named by the file that set it: one planned on `memory.high` is throttled, never killed.
    const memory = { ...reading.memory, file: 'memory.high' as const };
    expect(sharedBudgetLine({ ...reading, memory })).toContain('cgroup memory.high 8192 MiB');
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

// CI, `As of 2026-12-21`: `e2e` at this repository's root peaked at 6,361-7,630 MiB over 34 runs
// where the plan booked 3,072 (one app's figure), `manifest` at 3,566-3,859 of compiler where it
// booked 1,536. Beside `live` in a 10 GB cap that is 12 GB of work planned as 8.
describe('overlapped steps never add up past the memory limit', () => {
  const MIB = 2 ** 20;
  const MEASURED: Readonly<Record<string, number>> = {
    e2e: REPO_E2E_PEAK_MB * MIB,
    manifest: MANIFEST_PEAK_MB * MIB,
    lint: LINT_PEAK_MB * MIB,
  };
  const reading = (
    gib: number,
    source: 'cgroup' | 'machine',
    env: PoolInput['env'] = {},
  ): PoolInput => {
    const memory = { bytes: gib * GIB, source };
    return {
      env: { ULTIMATE_HEAVY_MEMORY: '0', ...env },
      cpu: { cpus: 16, source: 'machine' },
      memory,
      budget: memoryBudget(env, 16, memory, source === 'cgroup' ? 128 * GIB : memory.bytes),
    };
  };
  const planned = async (
    input: PoolInput,
    root = '/nonexistent',
    selected: readonly VerifyStepName[] = VERIFY_STEP_NAMES,
  ): Promise<readonly string[]> => [
    ...(await overlapAllocations(selected, input, root, true)).keys(),
  ];

  for (const [mode, env] of [
    ['a CI runner', { GITLAB_CI: 'true' }],
    ['a shared box', {}],
  ] as const) {
    test(`${mode}: at every cap, what runs together fits it at its measured peak`, async () => {
      for (let gib = 2; gib <= 40; gib += 1) {
        const steps = await planned(reading(gib, 'cgroup', env));
        const together =
          GATE_PARENT_PEAK_MB * MIB +
          (steps.includes('live') ? ISOLATED_WORKER_BYTES : 0) +
          steps.reduce((sum, name) => sum + (MEASURED[name] ?? 0), 0);
        expect({ gib, over: steps.length > 0 && together > gib * GIB }).toEqual({
          gib,
          over: false,
        });
      }
    });
  }

  test('a roomy CI cgroup admits manifest beside e2e where the same manual run defers it', async () => {
    const selected = ['live', 'e2e', 'manifest'] as const;
    const env = { ULTIMATE_TEST_MEMORY_BUDGET: '15g' };
    const shared = reading(20, 'cgroup', env);
    const ci = reading(20, 'cgroup', { ...env, GITLAB_CI: 'true' });
    expect(shared.budget.availableBytes).toBe(ci.budget.availableBytes);
    expect(await planned(shared, '/nonexistent', selected)).toEqual(['live', 'e2e']);
    expect(await planned(ci, '/nonexistent', selected)).toEqual(['live', 'e2e', 'manifest']);
  });

  test('a roomy manual cgroup still leaves headroom in the overlap plan and its preview', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-overlap-headroom-'));
    const input = reading(20_426 / 1024, 'cgroup');
    const read = spyOn(concurrency, 'budgetReadings').mockReturnValue(input);
    try {
      const steps = await planned(input, root);
      expect(steps).toContain('live');
      expect(steps).toContain('e2e');
      const together =
        GATE_PARENT_PEAK_MB * MIB +
        ISOLATED_WORKER_BYTES +
        steps.reduce((sum, name) => sum + (MEASURED[name] ?? 0), 0);
      expect(together / MIB).toBeLessThanOrEqual(12_288);
      const plan = await gateMemoryPlan({ root, env: input.env, isolate: true });
      expect(plan.lines[1]).toContain('standalone pool ceilings:');
      expect(plan.lines[2]).toContain('e2e:');
      expect(plan.lines[2]).not.toContain('lint:');
      expect(plan.lines[2]).not.toContain('manifest:');
    } finally {
      read.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const suite of ['job', 'eval'] as const) {
    test(`a roomy manual cgroup bounds all ${suite} workers while e2e overlaps`, async () => {
      const root = '/nonexistent';
      const input = reading(20_426 / 1024, 'cgroup', { ULTIMATE_HEAVY_CORES: '4' });
      const lanes = await overlapAllocations(['live', suite, 'e2e'], input, root, true);
      expect(lanes.has('e2e')).toBe(true);
      const bytes = lanes.get(suite);
      expect(bytes).toBeDefined();
      const plan = await suitePlan(
        { ...input.env, ULTIMATE_LANE_BYTES: String(bytes) },
        suiteKey(root, suite, true),
        { cpu: input.cpu, memory: input.memory },
      );
      const together =
        GATE_PARENT_PEAK_MB + REPO_E2E_PEAK_MB + (plan.workers * plan.perWorkerBytes) / MIB;
      expect(together).toBeLessThanOrEqual(12_288);
      expect(plan.workers).toBe(2);
    });
  }

  // In an app the long lane is `x exercise`, and `e2e` waits in the serial one. A whole gate books
  // more than it holds; `--only` over a heavy step is where the measured sum decides.
  test('an app: what runs beside exercise fits every cap at its measured peak too', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-overlap-caps-'));
    const measured: Readonly<Record<string, number>> = {
      exercise: 919 * MIB,
      lint: LINT_PEAK_MB * MIB,
      manifest: MANIFEST_PEAK_MB * MIB,
    };
    try {
      await Bun.write(join(root, 'app.config.ts'), 'export {};\n');
      for (const selected of [VERIFY_STEP_NAMES, ['live', 'exercise', 'manifest'] as const]) {
        const overlapped: number[] = [];
        for (let gib = 2; gib <= 40; gib += 1) {
          const input = reading(gib, 'cgroup', { GITLAB_CI: 'true' });
          const steps = await planned(input, root, selected);
          if (!steps.includes('exercise')) continue;
          overlapped.push(gib);
          const together =
            GATE_PARENT_PEAK_MB * MIB +
            ISOLATED_WORKER_BYTES +
            steps.reduce((sum, name) => sum + (measured[name] ?? 0), 0);
          expect({ gib, over: together > gib * GIB }).toEqual({ gib, over: false });
        }
        expect(overlapped).toContain(8);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a cap with the room still overlaps, and one without runs e2e in its turn', async () => {
    // 7.5 GB of e2e, 1.75 of live and the parent's 1: 10 GB is a quarter short, 12 has the room.
    expect(await planned(reading(12, 'cgroup'))).toContain('e2e');
    expect(await planned(reading(10, 'cgroup'))).not.toContain('e2e');
    expect(await planned(reading(8, 'cgroup'))).not.toContain('e2e');
    // The room e2e would have taken goes to what does fit.
    expect(await planned(reading(8, 'cgroup'))).toContain('lint');
  });

  test('a host without a cgroup cap still admits a useful overlap', async () => {
    const steps = await planned(reading(64, 'machine'));
    for (const name of ['live', 'e2e', 'boundaries']) expect(steps).toContain(name);
  });
});

describe("an app's lanes", () => {
  test('on four cores exercise takes one, ahead of the scans that cost a tenth of it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-overlap-app-'));
    try {
      await Bun.write(join(root, 'app.config.ts'), 'export {};\n');
      const lanes = (gib: number) =>
        overlapAllocations(
          VERIFY_STEP_NAMES,
          {
            ...readings(gib * GIB, 'cgroup', 4),
            env: {},
            budget: memoryBudget({}, 4, { bytes: gib * GIB, source: 'cgroup' }, 64 * GIB),
          },
          root,
          false,
        );
      const four = [...(await lanes(16)).keys()];
      expect(four).toContain('exercise');
      // Beside the serial suites, never one of them: `e2e` stays in their lane in an app.
      expect(four).toContain('lint');
      expect((await lanes(16)).get('e2e')).toBe((await lanes(16)).get('live'));
      // No room for a second lane: everything takes its turn.
      expect([...(await lanes(2)).keys()]).toEqual([]);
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
