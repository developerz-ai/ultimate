// The ONE scheduling rule the gate has: the static steps run beside the serial suites instead of
// before them (#14). What is pinned is the order a reader sees — unchanged — and the overlap itself.

import { describe, expect, test } from 'bun:test';
import { defaultWorkers, sharedWorkers } from './test-workers';
import { runVerify as runWithBudget } from './verify-run';
import type { VerifyContext, VerifyStep } from './verify-step';
import { VERIFY_STEP_NAMES } from './verify-step';

// A limit that holds every overlapped step at its measured peak (`verify-memory.test.ts` pins the
// caps that do not): what this file asserts is the order, never which steps a small cap admits.
const GiB = 1024 ** 3;
const runVerify = (steps: readonly VerifyStep[], ctx: VerifyContext, bytes = 15 * GiB) =>
  runWithBudget(steps, ctx, {
    cpu: { cpus: 16, source: 'machine' },
    memory: { bytes: 32 * GiB, source: 'cgroup' },
    env: {},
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

/**
 * Every step of the real list, each logging its start and end around a tick. A `hold` keeps
 * one step open until another has started, bounded in turns (never a clock): one tick was a race
 * against the run's own I/O on a loaded runner, so an overlap the scheduler allows was missed.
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
        for (let i = 0; i < 10_000 && !log.includes(`start ${hold.started}`); i += 1) await turn();
      }
      log.push(`end ${name}`);
      return { ok: true, findings: [] };
    },
  }));
}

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
    await runVerify(recordingSteps(log), { root: '/nonexistent', runner });
    expect(log.indexOf('start manifest')).toBeGreaterThan(-1);
    expect(log.indexOf('start manifest')).toBeLessThan(log.indexOf('end live'));
    expect(log.indexOf('start manifest')).toBeGreaterThan(log.indexOf('end contract'));
    expect(log.indexOf('end contract')).toBeGreaterThan(-1);
    expect(log.indexOf('end manifest')).toBeLessThan(log.indexOf('start drift'));
    expect(log.indexOf('end manifest')).toBeGreaterThan(-1);
  });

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
