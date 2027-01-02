// The ONE scheduling rule the gate has: the static steps run beside the serial suites instead of
// before them (#14). What is pinned is the order a reader sees — unchanged — and the overlap itself.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { APP_CONFIG_FILE } from '@ultimat3/core';
import { defaultWorkers, sharedWorkers } from './test-workers';
import { runVerify as runWithBudget } from './verify-run';
import type { VerifyContext, VerifyStep } from './verify-step';
import { VERIFY_STEP_NAMES } from './verify-step';
import { suiteKey, suitePlan } from './worker-peaks';

// A roomy manual cgroup so the overlap ceiling, not the kernel limit, decides what runs together.
const GiB = 1024 ** 3;
const runVerify = (steps: readonly VerifyStep[], ctx: VerifyContext, bytes = 15 * GiB) =>
  runWithBudget(steps, ctx, {
    cpu: { cpus: 16, source: 'machine' },
    memory: { bytes: 32 * GiB, source: 'cgroup' },
    env: { ULTIMATE_HEAVY_MEMORY: '0' },
    budget: { totalBytes: 32 * GiB, reserveBytes: GiB, availableBytes: bytes, cgroupLimited: true },
  });

const runner: VerifyContext['runner'] = async () => ({
  command: ['true'],
  code: 0,
  ok: true,
  stdout: '',
  stderr: '',
  durationMs: 0,
});

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/** Under the test's own 5 s: an overlap the scheduler allows is there long before, busy or not. */
const HOLD_MS = 4_000;

/**
 * Every step of the real list, each logging its start and end around a tick. A `hold` keeps
 * one step open until another has started, or for `HOLD_MS`. One tick, and 10,000 of them, were a
 * race against the run's own I/O on a loaded machine, so an overlap the scheduler allows was missed.
 */
function recordingSteps(
  log: string[],
  holds: readonly { readonly step: string; readonly started: string }[] = [],
): readonly VerifyStep[] {
  return VERIFY_STEP_NAMES.map((name) => ({
    name,
    summary: name,
    run: async () => {
      log.push(`start ${name}`);
      // A macrotask, so a step that is truly concurrent with another shows up between its edges.
      // `setImmediate` is one with no clock in it: the order is the scheduler's, never a race.
      await turn();
      for (const hold of holds.filter((h) => h.step === name)) {
        const until = performance.now() + HOLD_MS;
        while (!log.includes(`start ${hold.started}`) && performance.now() < until) {
          // real-clock: the run reads files between two steps, in a time of its own
          await Bun.sleep(1);
        }
      }
      log.push(`end ${name}`);
      return { ok: true, findings: [] };
    },
  }));
}

/** Where `line` is in the log, which must hold it: `indexOf` answers -1, below every position. */
const at = (log: readonly string[], line: string): number => {
  expect(log).toContain(line);
  return log.indexOf(line);
};

describe('unit · the static steps overlap the serial suites', () => {
  test('the table reads in declared order, whatever order the steps finished in', async () => {
    const result = await runVerify(recordingSteps([]), { root: '/nonexistent', runner });
    expect(result.steps?.map((step) => step.name)).toEqual([...VERIFY_STEP_NAMES]);
  });

  test('a one-lane budget runs the complete selection without overlap', async () => {
    const log: string[] = [];
    await runVerify(recordingSteps(log), { root: '/nonexistent', runner }, GiB);
    expect(log).toEqual(VERIFY_STEP_NAMES.flatMap((name) => [`start ${name}`, `end ${name}`]));
  });

  test('lint starts after unit and contract, and while live is still running', async () => {
    const log: string[] = [];
    await runVerify(
      recordingSteps(log, [
        { step: 'live', started: 'lint' },
        { step: 'lint', started: 'live' },
      ]),
      {
        root: '/nonexistent',
        runner,
        only: ['lint', 'errors', 'unit', 'contract', 'live', 'drift'],
      },
    );

    // Never beside `unit`, which saturates every core, and never beside `typecheck`, which writes.
    expect(log.indexOf('start lint')).toBeGreaterThan(log.indexOf('end contract'));
    expect(log.indexOf('end contract')).toBeGreaterThan(-1);
    // Beside `live`: started before `live` ended, and not finished before `live` began — the
    // two edges together, since either alone holds for a lint run wholly before or after it.
    expect(log.indexOf('start lint')).toBeLessThan(log.indexOf('end live'));
    expect(log.indexOf('start live')).toBeLessThan(log.indexOf('end lint'));
    expect(log.indexOf('start lint')).toBeGreaterThan(-1);
    expect(log.indexOf('start live')).toBeGreaterThan(-1);
    // And joined before anything after the serial suites reads the app.
    expect(log.indexOf('end errors')).toBeLessThan(log.indexOf('start drift'));
    expect(log.indexOf('end errors')).toBeGreaterThan(-1);
  });

  test('manifest runs beside live too: it reads committed files and writes none', async () => {
    const log: string[] = [];
    await runVerify(recordingSteps(log, [{ step: 'live', started: 'manifest' }]), {
      root: '/nonexistent',
      runner,
      only: ['contract', 'live', 'drift', 'manifest'],
    });
    expect(at(log, 'start manifest')).toBeLessThan(at(log, 'end live'));
    expect(at(log, 'start manifest')).toBeGreaterThan(at(log, 'end contract'));
    expect(at(log, 'end manifest')).toBeLessThan(at(log, 'start drift'));
  });

  test('heavy steps denied overlap run exactly once in their normal turns', async () => {
    const log: string[] = [];
    const result = await runVerify(recordingSteps(log, [{ step: 'live', started: 'e2e' }]), {
      root: '/nonexistent',
      runner,
      isolate: true,
    });

    expect(at(log, 'start e2e')).toBeLessThan(at(log, 'end live'));
    expect(at(log, 'end lint')).toBeLessThan(at(log, 'start unit'));
    expect(at(log, 'end policy')).toBeLessThan(at(log, 'start manifest'));
    for (const step of ['lint', 'manifest']) {
      expect(log.filter((line) => line === `start ${step}` || line === `end ${step}`)).toEqual([
        `start ${step}`,
        `end ${step}`,
      ]);
    }
    expect(result.ok).toBe(true);
    expect(result.steps?.map((step) => step.name)).toEqual([...VERIFY_STEP_NAMES]);
  });

  for (const suite of ['job', 'eval'] as const) {
    test(`an overlapping ${suite} receives the allowance that bounds its worker width`, async () => {
      const log: string[] = [];
      let received: VerifyContext['env'];
      const steps = recordingSteps(log, [{ step: 'e2e', started: suite }]).map((step) => ({
        ...step,
        run: async (ctx: VerifyContext) => {
          if (step.name === suite) received = ctx.env;
          return step.run(ctx);
        },
      }));
      const result = await runVerify(steps, {
        root: '/nonexistent',
        runner,
        env: { ULTIMATE_HEAVY_MEMORY: '0' },
        isolate: true,
        only: ['live', suite, 'e2e'],
      });
      expect(result.ok).toBe(true);
      expect(at(log, `start ${suite}`)).toBeLessThan(at(log, 'end e2e'));
      expect(received?.['ULTIMATE_LANE_BYTES']).toBe(String(3.5 * GiB));
      // Plan outside the scheduler's async lane: only the received environment can narrow it.
      const plan = await suitePlan(received ?? {}, suiteKey('/nonexistent', suite, true), {
        cpu: { cpus: 16, source: 'machine' },
        memory: { bytes: 32 * GiB, source: 'cgroup' },
        coreCap: undefined,
      });
      expect(plan.workers).toBe(2);
    });
  }

  // #537 narrowed a suite inside the window to one worker per core; since 22.7 the default is at
  // most that everywhere, so no step's context is rewritten — each plans its own budgeted width.
  test('no suite has its width rewritten, inside the window or out', async () => {
    const seen = new Map<string, number | undefined>();
    const steps = VERIFY_STEP_NAMES.map(
      (name): VerifyStep => ({
        name,
        summary: name,
        run: async (ctx) => {
          seen.set(name, ctx.workers);
          await new Promise<void>((resolve) => setTimeout(resolve, 1));
          return { ok: true, findings: [] };
        },
      }),
    );
    await runVerify(steps, { root: '/nonexistent', runner });
    expect(seen.get('unit')).toBeUndefined();
    expect(seen.get('contract')).toBeUndefined();
    for (const name of ['live', 'job', 'e2e', 'eval']) expect(seen.get(name)).toBeUndefined();
    // The static steps themselves and everything after the join see the caller's context.
    expect(seen.get('lint')).toBeUndefined();
    expect(seen.get('drift')).toBeUndefined();
    expect(sharedWorkers()).toBe(defaultWorkers());
  });

  test("an explicit --workers is the caller's, inside the window too", async () => {
    const seen = new Map<string, number | undefined>();
    const steps = VERIFY_STEP_NAMES.map(
      (name): VerifyStep => ({
        name,
        summary: name,
        run: async (ctx) => {
          seen.set(name, ctx.workers);
          return { ok: true, findings: [] };
        },
      }),
    );
    await runVerify(steps, { root: '/nonexistent', runner, workers: 20 });
    expect([seen.get('unit'), seen.get('job')]).toEqual([20, 20]);
  });

  test('a one-step run is exactly that step, never the group it belongs to', async () => {
    const log: string[] = [];
    await runVerify(recordingSteps(log), { root: '/nonexistent', runner, only: 'lint' });
    expect(log).toEqual(['start lint', 'end lint']);
  });
});

// CI splits `live` across runners (`--shard i/n`, `.github/workflows/ci.yml`), and a shard may name
// no other step — so the static steps sit in a part of their own, with `eval`. Serial there they
// were the sum of six whole-tree scans (~400 s on a runner); beside `eval`, the slowest of them.
describe('unit · without live, the static steps overlap the first serial suite listed', () => {
  const STATIC = ['lint', 'boundaries', 'filesize', 'package-shape', 'errors', 'manifest'] as const;

  test('beside the first serial suite listed, when live is not', async () => {
    const log: string[] = [];
    await runVerify(recordingSteps(log), {
      root: '/nonexistent',
      runner,
      only: [...STATIC, 'eval', 'drift'],
    });
    expect(log.indexOf('start manifest')).toBeGreaterThan(-1);
    expect(log.indexOf('start manifest')).toBeLessThan(log.indexOf('end lint'));
    expect(log.indexOf('start lint')).toBeGreaterThan(-1);
    expect(log.indexOf('start lint')).toBeLessThan(log.indexOf('end eval'));
    // Joined before a step after the serial suites reads the app, as with live.
    expect(log.indexOf('end manifest')).toBeGreaterThan(-1);
    expect(log.indexOf('end manifest')).toBeLessThan(log.indexOf('start drift'));
  });

  test('a list with no serial suite keeps declared order', async () => {
    const log: string[] = [];
    await runVerify(recordingSteps(log), {
      root: '/nonexistent',
      runner,
      only: ['lint', 'errors'],
    });
    expect(log).toEqual(['start lint', 'end lint', 'start errors', 'end errors']);
  });

  test('typecheck stays alone and first, and e2e without live still runs after it', async () => {
    const log: string[] = [];
    await runVerify(recordingSteps(log), {
      root: '/nonexistent',
      runner,
      only: ['typecheck', 'e2e'],
    });
    expect(log).toEqual(['start typecheck', 'end typecheck', 'start e2e', 'end e2e']);
  });
});

// `x exercise` is one child on a scratch database of its own. An app waited for it alone: 6.6 s of
// `examples/dummy`'s gate, 1.4-2.7 s of a fresh scaffold's (CI, 2026-12-24).
describe('unit · in an app, exercise runs beside the serial suites', () => {
  let app = '';
  beforeAll(async () => {
    app = await mkdtemp(join(tmpdir(), 'ultimate-verify-overlap-app-'));
    await Bun.write(join(app, APP_CONFIG_FILE), 'export {};\n');
  });
  afterAll(() => rm(app, { recursive: true, force: true }));

  test('it starts with live, and e2e still waits for live and job', async () => {
    const log: string[] = [];
    const holds = [
      { step: 'live', started: 'exercise' },
      { step: 'exercise', started: 'e2e' },
    ];
    const result = await runVerify(recordingSteps(log, holds), { root: app, runner });
    expect(at(log, 'start exercise')).toBeGreaterThan(at(log, 'end contract'));
    expect(at(log, 'start exercise')).toBeLessThan(at(log, 'end live'));
    // Held open until `e2e` started: the browser suite does not wait for it either.
    expect(at(log, 'start e2e')).toBeLessThan(at(log, 'end exercise'));
    // The suites that share an app's services keep their order.
    expect(at(log, 'end live')).toBeLessThan(at(log, 'start job'));
    expect(at(log, 'end job')).toBeLessThan(at(log, 'start e2e'));
    // Joined before `drift`, which stays after `e2e`; the table keeps the declared order.
    expect(at(log, 'end exercise')).toBeLessThan(at(log, 'start drift'));
    expect(at(log, 'end e2e')).toBeLessThan(at(log, 'start drift'));
    expect(result.steps?.map((step) => step.name)).toEqual([...VERIFY_STEP_NAMES]);
  });

  test('alone, or with no suite to run beside, it is an ordinary step in its turn', async () => {
    for (const only of [['exercise'], ['lint', 'exercise', 'drift']] as const) {
      const log: string[] = [];
      await runVerify(recordingSteps(log), { root: app, runner, only });
      expect(log).toEqual(only.flatMap((name) => [`start ${name}`, `end ${name}`]));
    }
  });

  test('a package monorepo has no app to exercise: the step keeps its turn there', async () => {
    const log: string[] = [];
    await runVerify(recordingSteps(log), { root: '/nonexistent', runner });
    expect(at(log, 'end job')).toBeLessThan(at(log, 'start exercise'));
  });
});

// Row n: a throwing `applies` escaped `runStep`'s catch and took the whole gate down with it.
describe('unit · a step whose applies() throws fails that step, and the gate runs on', () => {
  test("the throw is the step's finding, and the next step still runs", async () => {
    const ran: string[] = [];
    const steps: readonly VerifyStep[] = [
      {
        name: 'lint',
        summary: 'lint',
        applies: async () => {
          throw new TypeError('config unreadable');
        },
        run: async () => ({ ok: true, findings: [] }),
      },
      {
        name: 'boundaries',
        summary: 'boundaries',
        run: async () => {
          ran.push('boundaries');
          return { ok: true, findings: [] };
        },
      },
    ];
    const result = await runVerify(steps, { root: '/nonexistent', runner });
    expect(result.steps?.map((step) => [step.name, step.ok])).toEqual([
      ['lint', false],
      ['boundaries', true],
    ]);
    expect(result.steps?.[0]?.findings[0]?.code).toBe('X_VERIFY_FAILED');
    expect(ran).toEqual(['boundaries']);
  });
});
