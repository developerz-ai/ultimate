// The gate's stderr progress, on a fake clock and a fake timer: a line per finished step and a
// heartbeat while one runs, in every render mode, so a harness that kills on silence never sees a
// healthy gate go quiet. No test here sleeps.

import { expect, test } from 'bun:test';
// why: a scratch root of this test's own; Bun ships no mkdtemp.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun ships no tmpdir primitive.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { frozenClock } from '@ultimat3/core';
import { msg } from './messages';
import { gateMemoryPlan } from './verify-memory';
import type { Every } from './verify-progress';
import {
  elapsedLabel,
  HEARTBEAT_MS,
  humanStepLine,
  narrowestRerun,
  stepLine,
  withVerifyProgress,
} from './verify-progress';
import { runVerify } from './verify-run';
import { redactedText } from './verify-stalled-redact';
import type { VerifyContext, VerifyStep } from './verify-step';

/** A timer that fires only when the test says, and records whether it was stopped. */
const fakeEvery = () => {
  const timer = { tick: (): void => {}, intervalMs: 0, stopped: false };
  const every: Every = (tick, intervalMs) => {
    timer.tick = tick;
    timer.intervalMs = intervalMs;
    return () => {
      timer.stopped = true;
    };
  };
  return { timer, every };
};

const runner: VerifyContext['runner'] = async () => ({
  command: ['true'],
  code: 0,
  ok: true,
  stdout: '',
  stderr: '',
  durationMs: 0,
});

test('one finished step is one line of JSON: the step, its verdict, its milliseconds', () => {
  const line = stepLine({ name: 'lint', ok: true, durationMs: 21_987, findings: [] });
  expect(line).not.toContain('\n');
  expect(JSON.parse(line)).toEqual({ step: 'lint', ok: true, ms: 21_987 });
});

test('a step that did not apply says so, and a red one is ok:false', () => {
  expect(
    JSON.parse(stepLine({ name: 'e2e', ok: true, durationMs: 0, skipped: true, findings: [] })),
  ).toEqual({ step: 'e2e', ok: true, ms: 0, skipped: true });
  expect(
    JSON.parse(stepLine({ name: 'unit', ok: false, durationMs: 9, skipped: false, findings: [] })),
  ).toEqual({ step: 'unit', ok: false, ms: 9 });
});

test('repro: a run writes progress as each step finishes and while one runs, not only at the end', async () => {
  // The defect: without `--json` the gate wrote nothing until it ended, so a harness that kills
  // after 30 silent minutes killed green runs. Here the run is the real `runVerify` loop.
  const written: string[] = [];
  const clock = frozenClock();
  const { timer, every } = fakeEvery();
  const seenBySecond: string[] = [];
  const steps: readonly VerifyStep[] = [
    { name: 'lint', summary: 'lint', run: async () => ({ ok: true, findings: [] }) },
    {
      name: 'unit',
      summary: 'unit',
      run: async () => {
        // Mid-step: the first step's line is already out, and a long step still makes noise.
        seenBySecond.push(...written);
        clock.advance(HEARTBEAT_MS + 5_000);
        timer.tick();
        return { ok: true, findings: [] };
      },
    },
  ];
  await withVerifyProgress(
    (line) => written.push(line),
    (progress) => runVerify(steps, { root: '/nowhere', runner, ...progress }),
    { clock, every },
  );
  expect(seenBySecond.map((line) => JSON.parse(line).step)).toEqual(['lint']);
  expect(written).toHaveLength(3);
  expect(JSON.parse(written[0] ?? '').step).toBe('lint');
  expect(written[1]).toBe(msg('cli.verify.stillRunning', { steps: 'unit (1m 5s)' }));
  expect(JSON.parse(written[2] ?? '').step).toBe('unit');
});

test('the heartbeat names every step still running, each with its own elapsed time', async () => {
  const written: string[] = [];
  const clock = frozenClock();
  const { timer, every } = fakeEvery();
  await withVerifyProgress(
    (line) => written.push(line),
    async ({ onStepStart, onStep }) => {
      timer.tick(); // nothing has started: silence is not a heartbeat's to fill
      onStepStart('live');
      clock.advance(4 * 60_000);
      onStepStart('lint');
      clock.advance(30_000);
      timer.tick();
      onStep({ name: 'lint', ok: true, durationMs: 30_000, findings: [] });
      onStep({ name: 'live', ok: true, durationMs: 270_000, findings: [] });
      timer.tick(); // everything finished: no heartbeat
    },
    { clock, every },
  );
  expect(timer.intervalMs).toBe(HEARTBEAT_MS);
  expect(written.filter((line) => !line.startsWith('{'))).toEqual([
    msg('cli.verify.stillRunning', { steps: 'live (4m 30s), lint (30s)' }),
  ]);
});

test('the heartbeat is stopped when the run resolves and when it throws', async () => {
  const resolved = fakeEvery();
  expect(
    await withVerifyProgress(
      () => {},
      async () => 7,
      { every: resolved.every },
    ),
  ).toBe(7);
  expect(resolved.timer.stopped).toBe(true);

  const thrown = fakeEvery();
  const failure = new RangeError('the gate itself threw');
  const outcome = await withVerifyProgress(
    () => {},
    async () => {
      throw failure;
    },
    { every: thrown.every },
  ).catch((error: unknown) => error);
  expect(outcome).toBe(failure);
  expect(thrown.timer.stopped).toBe(true);
});

test('a heartbeat whose write throws (stderr closed) does not escape the timer', async () => {
  const { timer, every } = fakeEvery();
  const epipe = new RangeError('EPIPE');
  await withVerifyProgress(
    () => {
      throw epipe;
    },
    async ({ onStepStart }) => {
      onStepStart('unit');
      expect(() => timer.tick()).not.toThrow();
    },
    { every },
  );
});

test('elapsed reads as minutes and seconds, seconds alone under a minute', () => {
  expect(elapsedLabel(0)).toBe('0s');
  expect(elapsedLabel(59_999)).toBe('59s');
  expect(elapsedLabel(60_000)).toBe('1m 0s');
  expect(elapsedLabel(29 * 60_000 + 48_000)).toBe('29m 48s');
});

// Plan 101 19b Y8: a person's `x verify` printed 21 lines of JSON on stderr, then the table. The
// JSON line is the `--json` reader's; a person reads a mark, the step, the seconds — and a red
// step names the narrowest command that runs it again.
const finding = (at?: string) => ({
  code: 'X_TEST_FAILED',
  cause: 'a test failed',
  fix: 'x test',
  ...(at === undefined ? {} : { at }),
});

test('a red suite re-runs only the test files its findings name', () => {
  const red = {
    name: 'unit',
    ok: false,
    durationMs: 1,
    findings: [
      finding('apps/web/a.test.ts'),
      finding('apps/web/b.test.ts'),
      finding('apps/web/a.test.ts'),
    ],
  };
  expect(narrowestRerun(red)).toBe(
    'x test unit --filter apps/web/a.test.ts,apps/web/b.test.ts --json',
  );
});

test('a red step with no test file to name re-runs that step alone', () => {
  expect(
    narrowestRerun({ name: 'lint', ok: false, durationMs: 1, findings: [finding('a.ts')] }),
  ).toBe('x verify --only lint --json');
  // A suite whose finding is not at a test file (the runner died) is the step, not a filter.
  expect(narrowestRerun({ name: 'unit', ok: false, durationMs: 1, findings: [finding()] })).toBe(
    'x verify --only unit --json',
  );
});

test('a file with a space is quoted, so the printed command runs as printed', () => {
  const red = {
    name: 'e2e',
    ok: false,
    durationMs: 1,
    findings: [finding('apps/web/my page.e2e.test.ts')],
  };
  expect(narrowestRerun(red)).toBe("x test e2e --filter 'apps/web/my page.e2e.test.ts' --json");
});

test('the human line is a mark, the step and its seconds; red adds its re-run, never JSON', () => {
  expect(humanStepLine({ name: 'lint', ok: true, durationMs: 21_987, findings: [] })).toBe(
    '✓ lint 22.0s',
  );
  expect(humanStepLine({ name: 'seo', ok: true, skipped: true, durationMs: 3, findings: [] })).toBe(
    '○ seo 0.0s',
  );
  const red = humanStepLine({ name: 'boundaries', ok: false, durationMs: 1_250, findings: [] });
  expect(red).toBe('✗ boundaries 1.3s → x verify --only boundaries --json');
  expect(() => JSON.parse(red)).toThrow();
});

test('render: human writes the human line, and the default stays the JSON one', async () => {
  const step = { name: 'lint', ok: true, durationMs: 5, findings: [] };
  const { every } = fakeEvery();
  const human: string[] = [];
  await withVerifyProgress(
    (line) => human.push(line),
    async (hooks) => hooks.onStep(step),
    {
      every,
      render: 'human',
    },
  );
  expect(human).toEqual(['✓ lint 0.0s']);
  const json: string[] = [];
  await withVerifyProgress(
    (line) => json.push(line),
    async (hooks) => hooks.onStep(step),
    { every },
  );
  expect(json).toEqual([stepLine(step)]);
});

test('the pointer on a red step runs where `x` is not on PATH, and only there', () => {
  const red = { name: 'boundaries', ok: false, durationMs: 1_250, findings: [] } as const;
  expect(humanStepLine(red, { runner: 'bunx x' })).toBe(
    '✗ boundaries 1.3s → bunx x verify --only boundaries --json',
  );
  expect(humanStepLine(red)).toBe('✗ boundaries 1.3s → x verify --only boundaries --json');
});

test('a framework gate points to the repository command even for test-file findings', async () => {
  const red = { name: 'unit', ok: false, durationMs: 1, findings: [finding('a.test.ts')] };
  const written: string[] = [];
  await withVerifyProgress(
    (line) => written.push(line),
    async (hooks) => hooks.onStep(red),
    { every: fakeEvery().every, render: 'human', repoGate: 'bun run verify' },
  );
  expect(written).toEqual(['✗ unit 0.0s → bun run verify --only unit --json']);
});

test('the memory plan prints before the first step and the peak after the last', async () => {
  const written: string[] = [];
  const { every } = fakeEvery();
  const memory = {
    plan: async () => ({
      lines: ['memory limit 10.0 GB (cgroup), 12 cores (machine)', 'unit: 4 workers = …'],
    }),
    watch: () => () => 'peak memory 3.2 GB',
  };
  await withVerifyProgress(
    (line) => written.push(line),
    async ({ onStep }) => {
      onStep({ name: 'lint', ok: true, durationMs: 1, findings: [] });
    },
    { every, render: 'human', memory },
  );
  expect(written).toEqual([
    'memory limit 10.0 GB (cgroup), 12 cores (machine)',
    'unit: 4 workers = …',
    '✓ lint 0.0s',
    'peak memory 3.2 GB',
  ]);
  // Under `--json` a JSON line on stderr is a finished step and nothing else: the memory lines
  // stay plain text, so a reader counting parsed lines counts steps.
  const json: string[] = [];
  await withVerifyProgress(
    (line) => json.push(line),
    async ({ onStep }) => {
      onStep({ name: 'lint', ok: true, durationMs: 1, findings: [] });
    },
    { every, memory },
  );
  expect(json.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))).toEqual([
    { step: 'lint', ok: true, ms: 1 },
  ]);
  expect(json).toContain('peak memory 3.2 GB');
});

// A test budget that does not parse is the parallel steps' refusal, not the gate's: the real memory
// hook says it and every step still runs.
test('a budget override that does not parse never stops the gate before its steps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-verify-memory-'));
  try {
    const env = { ULTIMATE_TEST_MEMORY_BUDGET: 'lots' };
    const lintOnly = async (only: readonly string[]): Promise<string[]> => {
      const written: string[] = [];
      await withVerifyProgress(
        (line) => written.push(line),
        async ({ onStep }) => {
          onStep({ name: 'lint', ok: true, durationMs: 1, findings: [] });
        },
        {
          every: fakeEvery().every,
          render: 'human',
          memory: { plan: () => gateMemoryPlan({ root, env, only }), watch: () => () => 'peak' },
        },
      );
      return written;
    };
    // No parallel suite selected: no test budget is read at all.
    const lint = await lintOnly(['lint']);
    expect(lint).toContain('✓ lint 0.0s');
    expect(lint.join('\n')).not.toContain('X_TEST_BUDGET_INVALID');
    // A parallel suite selected: the refusal is said, and lint still runs.
    const both = await lintOnly(['unit', 'lint']);
    expect(both.some((line) => line.startsWith('X_TEST_BUDGET_INVALID'))).toBe(true);
    expect(both).toContain('✓ lint 0.0s');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// An explicit `--workers` is the width: a test budget or cap override the steps never read must not
// be reported against them.
test('an explicit width previews no plan, so a cap it never reads is not refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-verify-memory-'));
  try {
    const plan = await gateMemoryPlan({
      root,
      env: { ULTIMATE_TEST_MAX_WORKERS: '0' },
      only: ['unit'],
      workers: 2,
    });
    expect(plan.lines.at(-1)).toBe(
      `unit: ${msg('cli.verify.workers', { workers: 2 })} (--workers)`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const render of ['human', 'json'] as const) {
  test(`memory sees overlapping ${render} steps and stops on failure`, async () => {
    const written: string[] = [];
    let active: () => readonly string[] = () => [];
    const failure = new RangeError('interrupted');
    const outcome = await withVerifyProgress(
      (line) => written.push(line),
      async ({ onStepStart, onStep }) => {
        expect(written).toEqual(['plan']);
        onStepStart('unit');
        onStepStart('lint');
        expect(active()).toEqual(['unit', 'lint']);
        onStep({ name: 'unit', ok: true, durationMs: 1, findings: [] });
        expect(active()).toEqual(['lint']);
        throw failure;
      },
      {
        render,
        every: fakeEvery().every,
        memory: {
          plan: async () => ({ lines: ['plan'] }),
          watch: (phases) => {
            active = phases;
            return () => 'stopped';
          },
        },
      },
    ).catch((error: unknown) => error);
    expect(outcome).toBe(failure);
    expect(written.at(-1)).toBe('stopped');
  });
}

test('what one step’s child was given is known to the steps after it, and gone with the run', async () => {
  const value = 'given-to-the-first-step';
  const step = (name: VerifyStep['name'], run: VerifyStep['run']): VerifyStep => ({
    name,
    summary: name,
    run,
  });
  let later = '';
  await withVerifyProgress(
    () => undefined,
    (hooks) =>
      runVerify(
        [
          step('typecheck', async (ctx) => {
            await ctx.runner(['tool', '--token', value], { cwd: '/nowhere' });
            return { ok: true, findings: [] };
          }),
          step('drift', async () => {
            later = redactedText(`it said ${value}`);
            return { ok: true, findings: [] };
          }),
        ],
        { root: '/nowhere', runner, ...hooks },
      ),
    { every: fakeEvery().every },
  );
  expect(later).toBe('it said [redacted]');
  expect(redactedText(`it said ${value}`)).toBe(`it said ${value}`);
});
