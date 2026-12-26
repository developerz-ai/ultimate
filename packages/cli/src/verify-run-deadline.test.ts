// A step that hangs fails BY NAME and leaves no process behind, and every finished step is told
// to the caller as it finishes — the two halves of #589, driven through the real runner.

import { describe, expect, jest, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the floor file is a real file in a real root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { Runner } from './exec';
import { exec } from './exec';
import type { CommandResult, StepResult } from './output';
import { renderHuman, renderJson } from './output';
import { VERIFY_FLOOR_FILE } from './verify-floor';
import { runVerify } from './verify-run';
import type { StepOutcome, VerifyStep } from './verify-step';

const MARK = 'ULTIMATE_DEADLINE_TEST_MARK';

/** Live processes started with `MARK=<mark>` — what a hung step would leave behind. */
async function marked(mark: string): Promise<readonly number[]> {
  const pids: number[] = [];
  for await (const entry of new Bun.Glob('[0-9]*').scan({ cwd: '/proc', onlyFiles: false })) {
    const environ = await Bun.file(`/proc/${entry}/environ`)
      .text()
      .catch(() => '');
    // A killed child is a zombie until reaped, with an empty environ: only the living match.
    if (environ.split('\0').includes(`${MARK}=${mark}`)) pids.push(Number(entry));
  }
  return pids;
}

const goneSoon = async (mark: string): Promise<boolean> => {
  for (let i = 0; i < 100; i += 1) {
    if ((await marked(mark)).length === 0) return true;
    // real-clock: the kernel ends a killed process, and init reaps an orphan, on their own time
    await Bun.sleep(20);
  }
  return false;
};

const ok = (name: VerifyStep['name'], ran: string[]): VerifyStep => ({
  name,
  summary: name,
  run: async () => {
    ran.push(name);
    return { ok: true, findings: [] };
  },
});

/**
 * Hangs on a child, and — like a batch loop — starts another the moment the first returns.
 * `after` settles with what that second start answered: the step's code runs on past the verdict.
 */
const hangs = (
  name: VerifyStep['name'],
  mark: string,
  after: (stderr: string) => void,
): VerifyStep => ({
  name,
  summary: 'hangs on its child',
  run: async (ctx) => {
    const options = { cwd: process.cwd(), env: { [MARK]: mark } };
    await ctx.runner(['sh', '-c', 'sleep 300 & sleep 300'], options);
    const second = await ctx.runner(['sleep', '300'], options);
    after(second.stderr);
    return { ok: true, findings: [] };
  },
});

/**
 * The gate on Bun's fake timers, each `slow` step settling green once `takesMs` of that time has
 * passed under it — so a duration against a deadline is decided by the numbers and never by a
 * loaded runner. Time moves only while a step is outstanding; between, the floor file and an
 * expired step's process-table sweep are real I/O, which event-loop turns let land.
 */
async function onFakeTime(
  takesMs: number,
  start: (
    slow: (name: VerifyStep['name']) => VerifyStep,
    wait: () => Promise<StepOutcome>,
  ) => ReturnType<typeof runVerify>,
): ReturnType<typeof runVerify> {
  jest.useFakeTimers();
  try {
    let moved = 0;
    const waiting: { readonly from: number; readonly done: (outcome: StepOutcome) => void }[] = [];
    const wait = () =>
      new Promise<StepOutcome>((done) => {
        waiting.push({ from: moved, done });
      });
    const slow = (name: VerifyStep['name']): VerifyStep => ({
      name,
      summary: `takes ${String(takesMs)} ms`,
      run: wait,
    });
    let settled = false;
    const running = start(slow, wait).finally(() => {
      settled = true;
    });
    for (; !settled; await new Promise<void>((done) => setImmediate(done))) {
      if (waiting.length === 0) continue;
      if (moved > takesMs * 10) expect.unreachable('a step still waits after 10x its fake time');
      jest.advanceTimersByTime(5);
      moved += 5;
      for (const step of waiting.filter((one) => moved - one.from >= takesMs)) {
        waiting.splice(waiting.indexOf(step), 1);
        step.done({ ok: true, findings: [] });
      }
    }
    return await running;
  } finally {
    jest.useRealTimers();
  }
}

describe('a step past its deadline', () => {
  test('fails by name, kills every process it started, and the steps after it still run', async () => {
    const mark = crypto.randomUUID();
    const ran: string[] = [];
    let told: (stderr: string) => void = () => undefined;
    const after = new Promise<string>((resolve) => {
      told = resolve;
    });
    const result = await runVerify(
      [ok('typecheck', ran), hangs('lint', mark, told), ok('drift', ran)],
      { root: '/nowhere', runner: exec, stepTimeoutMs: { lint: 400 }, command: 'bun run verify' },
    );
    expect(ran).toEqual(['typecheck', 'drift']);
    expect(result.ok).toBe(false);
    const lint = result.steps?.find((step) => step.name === 'lint');
    expect(lint?.ok).toBe(false);
    expect(lint?.findings.map((finding) => finding.code)).toEqual(['X_VERIFY_STEP_TIMEOUT']);
    expect(lint?.findings[0]?.cause).toContain('step "lint" did not finish within its 400 ms');
    expect(lint?.findings[0]?.cause).toMatch(/[2-9] process\(es\) it had started were killed/);
    // The call the step was waiting on is named — registered when it started, so no race decides it.
    expect(lint?.findings[0]?.cause).toEndWith('; it was waiting on: sh -c sleep 300 & sleep 300');
    expect(lint?.findings[0]?.meta?.['step']).toBe('lint');
    expect(lint?.findings[0]?.fix).toStartWith('bun run verify --only lint --json');
    expect(lint?.durationMs).toBeGreaterThanOrEqual(400);
    expect(lint?.durationMs).toBeLessThan(5_000);
    // No orphan: the shell, both sleepers, and the child the step tried to start afterwards.
    expect(await goneSoon(mark)).toBe(true);
    // The step's own code, run on after its kill: its next child was refused, never started.
    expect(await after).toBe('not started: the step is past its deadline');
    expect(await marked(mark)).toEqual([]);
  });

  test('a step that hangs in this process is failed the same way, with nothing to kill', async () => {
    const never: VerifyStep = {
      name: 'filesize',
      summary: 'never settles',
      run: () => new Promise(() => undefined),
    };
    const result = await runVerify([never], {
      root: '/nowhere',
      runner: exec,
      stepTimeoutMs: { filesize: 30 },
    });
    const [finding] = result.steps?.[0]?.findings ?? [];
    expect(finding?.code).toBe('X_VERIFY_STEP_TIMEOUT');
    expect(finding?.cause).toContain('0 process(es)');
    expect(finding?.fix).toStartWith('x verify --only filesize --json');
  });

  test('and one with a longer deadline than its run has, when the run ends', async () => {
    const never: VerifyStep = {
      name: 'live',
      summary: 'never settles',
      run: () => new Promise(() => undefined),
    };
    const result = await runVerify([never], {
      root: '/nowhere',
      runner: exec,
      stepTimeoutMs: { live: 60_000 },
      pace: { factor: 2, cpus: 4, probeMs: 80 },
      withinMs: 60,
    });
    const [finding] = result.steps?.[0]?.findings ?? [];
    expect(finding?.code).toBe('X_VERIFY_STEP_TIMEOUT');
    expect(finding?.meta).toMatchObject({ declaredMs: 60_000, within: 60 });
    expect(finding?.meta?.['deadlineMs']).toBeWithin(1, 61);
  });

  test('a hung unit step still yields an actionable verdict when performance.now is frozen', async () => {
    const never: VerifyStep = {
      name: 'unit',
      summary: 'never settles',
      run: () => new Promise(() => undefined),
    };
    const previousNow = performance.now;
    const frozenAt = previousNow();
    performance.now = () => frozenAt;
    let result: Awaited<ReturnType<typeof runVerify>>;
    let nowAtReturn: number;
    try {
      result = await runVerify([never], {
        root: '/nowhere',
        runner: exec,
        stepTimeoutMs: { unit: 25 },
      });
      nowAtReturn = performance.now();
    } finally {
      performance.now = previousNow;
    }
    // The pinned clock stayed pinned, yet the verdict still came: a deadline measured with
    // performance.now would never have fired and this test would hang to the runner's timeout.
    expect(nowAtReturn).toBe(frozenAt);
    expect(result.steps?.[0]?.ok).toBe(false);
    const [finding] = result.steps?.[0]?.findings ?? [];
    expect(finding?.code).toBe('X_VERIFY_STEP_TIMEOUT');
    expect(finding?.meta?.['step']).toBe('unit');
    // The failing suite is named and the narrowest rerun is pasted into the fix.
    expect(finding?.fix).toStartWith('x verify --only unit --json');
  });

  // A fake runner starts no worker, so the gate stops none: the SIGKILL line it prints is a crash
  // of the run's own (an OOM kill) and stays one. The gate's own stop, told apart from such a crash
  // in one batch, is `verify-stalled-worker.test.ts`'s, against a real `bun test --parallel`.
  test.each(['failing.test.ts', 'crashed.test.ts'])(
    'both renderers keep the assertion in %s, and a SIGKILL the gate did not send as printed',
    async (genuine) => {
      const killed = 'crashed.test.ts';
      const assertion = '(fail) a genuine assertion [1ms]';
      const own = `✗ ${killed} (worker crashed: SIGKILL)`;
      const result = await onFakeTime(200, (_slow, wait) => {
        const unit: VerifyStep = {
          name: 'unit',
          summary: 'interrupted first batch',
          run: async (ctx) => {
            await ctx.runner(['bun', 'test', '--parallel=2', ...new Set([genuine, killed])], {
              cwd: process.cwd(),
            });
            return { ok: true, findings: [] };
          },
        };
        return runVerify([unit], {
          root: '/nowhere',
          stepTimeoutMs: { unit: 120 },
          runner: async (command) => {
            await wait();
            const stdout = `${genuine}:\n${assertion}\n  expected: 1\n${own}`;
            return { command, code: 137, ok: false, stdout, stderr: '', durationMs: 200 };
          },
        });
      });
      const human = renderHuman(result);
      expect(human).toContain('X_VERIFY_STEP_TIMEOUT [step=unit]');
      expect(human).toContain(`X_TEST_FAILED (${genuine})`);
      const json: CommandResult = JSON.parse(renderJson(result));
      const step = json.steps?.[0];
      expect(step?.findings.map(({ code, at }) => [code, at])).toEqual([
        ['X_VERIFY_STEP_TIMEOUT', undefined],
        ['X_TEST_FAILED', genuine],
      ]);
      expect(step?.findings[0]?.meta).toMatchObject({
        step: 'unit',
        deadlineMs: 120,
        inFlight: [{ interrupted: [], stuck: [] }],
      });
      expect(step?.findings[0]?.cause).not.toContain(killed);
      for (const output of [human, step?.output]) {
        expect(output).toContain(assertion);
        expect(output).toContain('expected: 1');
        expect(output).toContain(own);
        expect(output).not.toContain('interrupted worker');
      }
    },
  );

  test('x.verify.json states a step’s own deadline, and a step inside it is untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-verify-deadline-'));
    try {
      await Bun.write(
        join(root, VERIFY_FLOOR_FILE),
        JSON.stringify({ steps: [], stepTimeoutMs: { filesize: 40 } }),
      );
      const result = await onFakeTime(150, (slow) =>
        runVerify([slow('filesize'), slow('lint')], { root, runner: exec }),
      );
      expect(result.steps?.map((step) => [step.name, step.ok])).toEqual([
        ['filesize', false],
        ['lint', true],
      ]);
      expect(result.steps?.[0]?.findings[0]?.cause).toContain('40 ms');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a measured pace reaches every step and the document, and stretches a stated number too', async () => {
    // A repo's number is measured where its gate runs at pace 1, like the declared ones (#1416):
    // 30 ms stated is 300 ms at ×10, and the finding says which number it was stretched from.
    const pace = { factor: 10, cpus: 2, probeMs: 200 };
    const seen: unknown[] = [];
    const never: VerifyStep = {
      name: 'filesize',
      summary: 'never settles',
      run: (ctx) => {
        seen.push(ctx.pace);
        return new Promise(() => undefined);
      },
    };
    const result = await runVerify([never], {
      root: '/nowhere',
      runner: exec,
      stepTimeoutMs: { filesize: 30 },
      pace,
    });
    expect(seen).toEqual([pace]);
    expect(result.data).toMatchObject({ pace });
    const step = result.steps?.[0];
    expect(step?.findings[0]?.cause).toContain(
      "within its 300 ms deadline (the declared 30 ms at this machine's pace, ×10), so",
    );
    expect(step?.findings[0]?.meta).toMatchObject({ deadlineMs: 300, declaredMs: 30, pace: 10 });
  }, 10_000);

  test('the timer runs at the paced number: a step past the stated one but inside it passes', async () => {
    // A stated 30 from x.verify.json at ×10 is a 300 ms timer: 150 ms of fake time is green only
    // if the timer is the 300, and 310 is red only if it is not the suite default either.
    const pace = { factor: 10, cpus: 2, probeMs: 200 };
    const root = await mkdtemp(join(tmpdir(), 'ultimate-paced-unit-'));
    try {
      await Bun.write(
        join(root, VERIFY_FLOOR_FILE),
        JSON.stringify({ steps: [], stepTimeoutMs: { unit: 30 } }),
      );
      const cases = [
        [1, 150, { deadlineMs: 30, declaredMs: 30 }],
        [pace.factor, 150, undefined],
        [pace.factor, 310, { deadlineMs: 300, declaredMs: 30, pace: pace.factor }],
      ] as const;
      for (const [factor, takesMs, timedOut] of cases) {
        const result = await onFakeTime(takesMs, (slow) =>
          runVerify([slow('unit')], { root, runner: exec, pace: { ...pace, factor } }),
        );
        const unit = result.steps?.[0];
        expect(unit?.ok).toBe(timedOut === undefined);
        if (timedOut === undefined) expect(unit?.findings).toEqual([]);
        else expect(unit?.findings[0]?.meta).toMatchObject(timedOut);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a test batch that failed before another timed out is reported, with what it printed', async () => {
    const mark = crypto.randomUUID();
    const red = {
      command: [],
      code: 1,
      ok: false,
      stdout: 'packages/a/src/red.test.ts:\n(fail) adds [1ms]\n  expected 2, received 3',
      stderr: '',
      durationMs: 5,
    };
    // The red batch answers at once; the next one hangs on a real child the deadline kills.
    const runner: Runner = (command, options) =>
      command[2] === 'packages/a/src/red.test.ts'
        ? Promise.resolve({ ...red, command })
        : exec(['sh', '-c', 'sleep 300'], options);
    const batches: VerifyStep = {
      name: 'unit',
      summary: 'two batches',
      run: async (ctx) => {
        const options = { cwd: process.cwd(), env: { [MARK]: mark } };
        await ctx.runner(['bun', 'test', 'packages/a/src/red.test.ts'], options);
        await ctx.runner(['bun', 'test', 'packages/a/src/hang.test.ts'], options);
        return { ok: true, findings: [] };
      },
    };
    const result = await runVerify([batches], {
      root: '/nowhere',
      runner,
      stepTimeoutMs: { unit: 400 },
    });
    const step = result.steps?.[0];
    expect(step?.ok).toBe(false);
    expect(step?.findings.map((finding) => finding.code)).toEqual([
      'X_VERIFY_STEP_TIMEOUT',
      'X_TEST_FAILED',
    ]);
    expect(step?.findings[1]?.at).toBe('packages/a/src/red.test.ts');
    expect(step?.output).toContain('(fail) adds [1ms]\n  expected 2, received 3');
    expect(await goneSoon(mark)).toBe(true);
  });
});

test.each([false, true])('full transcript and timeout JSON, parallel=%s', async (parallel) => {
  const root = await mkdtemp(join(tmpdir(), 'verify-timeout-files-'));
  try {
    const files = ['a.test.ts', 'b.test.ts'];
    const pass = "import { test } from 'bun:test'; test('passes', () => {});";
    const stop = `${'x'.repeat(5_000)}STOP_END`;
    for (const file of [...files, 'green.test.ts', 'red.test.ts', 'z.test.ts']) {
      const spin = file === 'b.test.ts' ? "test('spin', () => { for (;;) {} });" : '';
      await Bun.write(join(root, file), `${pass}${spin}`);
    }
    const green = `green.test.ts:\n(pass) ok\n${'g'.repeat(5_000)}GREEN_END`;
    const red = `red.test.ts:\n(fail) bad\nRan 1 test across 1 file.\n${'r'.repeat(5_000)}RED_END`;
    const printed = `a.test.ts:\n(pass) one\nb.test.ts:\n(pass) first\n${stop}`;
    const hanging: Runner = async (command, options) => {
      const ok = command.includes('green.test.ts');
      if (ok || command.includes('red.test.ts')) {
        const stdout = ok ? green : red;
        return { command, ok, code: ok ? 0 : 1, stdout, stderr: '', durationMs: 1 };
      }
      if (parallel) {
        const result = await exec(command, options);
        return { ...result, stdout: `${result.stdout}${stop}` };
      }
      options.onOutput?.('stdout', `${printed}\nAPI_KEY=fake-token-value`);
      options.onOutput?.('stderr', 'STDERR_END');
      return new Promise<never>(() => undefined);
    };
    const hangingStep: VerifyStep = {
      name: 'unit',
      summary: 'hangs on a test file',
      run: async (ctx) => {
        await ctx.runner(['bun', 'test', 'green.test.ts'], { cwd: root });
        await ctx.runner(['bun', 'test', 'red.test.ts'], { cwd: root });
        const flags = parallel ? ['--parallel=2'] : [];
        await ctx.runner(['bun', 'test', ...flags, ...files], { cwd: root });
        return { ok: true, findings: [] };
      },
    };
    const result = await runVerify([hangingStep], {
      root,
      runner: hanging,
      stepTimeoutMs: { unit: parallel ? 1_200 : 30 },
      command: 'bun run verify',
    });
    const json: CommandResult = JSON.parse(renderJson(result, false, {}));
    const [finding, failure] = json.steps?.[0]?.findings ?? [];
    const cause = finding?.cause ?? '';
    expect(finding?.code).toBe('X_VERIFY_STEP_TIMEOUT');
    expect(failure?.code).toBe('X_TEST_FAILED');
    expect(cause).toContain(
      '3 of 5 files had finished: 2 passed, 1 failed, 0 skipped; 1 interrupted; 1 never started',
    );
    const named = /full output: (\.x\/verify-timeout-unit-[^\s]+\.log)/.exec(cause)?.[1];
    const onDisk = await Bun.file(join(root, named ?? '')).text();
    expect(onDisk).toStartWith(`${green}\n${red}\n`);
    expect(onDisk).not.toContain('fake-token-value');
    const end = parallel ? stop : `${printed}\nAPI_KEY=[redacted]\nSTDERR_END`;
    expect(onDisk.includes(end)).toBe(true);
    expect(finding?.fix).toStartWith('bun run verify --only unit --json');
    expect(finding?.meta).toMatchObject({
      outputFile: named,
      fileOutcomes: [
        { path: 'a.test.ts', status: 'finished', verdict: 'passed' },
        { path: 'b.test.ts', status: 'interrupted' },
        { path: 'green.test.ts', status: 'finished', verdict: 'passed' },
        { path: 'red.test.ts', status: 'finished', verdict: 'failed' },
        { path: 'z.test.ts', status: 'never_started' },
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe('onStep', () => {
  test('is told each step as it finishes, with the result the table will carry', async () => {
    const told: StepResult[] = [];
    const ran: string[] = [];
    const skipped: VerifyStep = { ...ok('e2e', ran), applies: async () => false };
    const result = await runVerify([ok('typecheck', ran), skipped, ok('drift', ran)], {
      root: '/nowhere',
      runner: exec,
      onStep: (step) => {
        // Told when the step FINISHES: the next one has not started yet.
        told.push(step);
        expect(ran.length).toBeLessThanOrEqual(told.length);
      },
    });
    expect(told.map((step) => step.name)).toEqual(['typecheck', 'e2e', 'drift']);
    expect(told).toEqual([...(result.steps ?? [])]);
    // No floor is strict (32.0.0): the listener hears the red verdict the table carries.
    expect(told[1]?.findings[0]?.code).toBe('X_VERIFY_STRICT_UNRUN');
  });

  test('a listener that throws does not take the gate down with it', async () => {
    const ran: string[] = [];
    const result = await runVerify([ok('typecheck', ran), ok('drift', ran)], {
      root: '/nowhere',
      runner: exec,
      onStep: () => {
        throw new TypeError('stderr is closed');
      },
    });
    expect(ran).toEqual(['typecheck', 'drift']);
    expect(result.ok).toBe(true);
  });
});
