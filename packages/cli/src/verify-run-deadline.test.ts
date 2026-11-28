// A step that hangs fails BY NAME and leaves no process behind, and every finished step is told
// to the caller as it finishes — the two halves of #589, driven through the real runner.

import { describe, expect, jest, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the floor file is a real file in a real root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import type { StepResult } from './output';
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

  test('x.verify.json states a step’s own deadline, and a step inside it is untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-verify-deadline-'));
    try {
      await Bun.write(
        join(root, VERIFY_FLOOR_FILE),
        JSON.stringify({ steps: [], stepTimeoutMs: { filesize: 40 } }),
      );
      // 150 ms of FAKE time: Bun's fake timers move the gate's deadline, and this loop ends each
      // step once 150 ms of that time has passed under it — so 150 against 40 is decided by the
      // numbers and never by a loaded runner.
      jest.useFakeTimers();
      let moved = 0;
      const waiting: { readonly from: number; readonly done: (outcome: StepOutcome) => void }[] =
        [];
      const slow = (name: VerifyStep['name']): VerifyStep => ({
        name,
        summary: 'takes 150 ms',
        run: () =>
          new Promise<StepOutcome>((done) => {
            waiting.push({ from: moved, done });
          }),
      });
      let settled = false;
      const running = runVerify([slow('filesize'), slow('lint')], { root, runner: exec }).finally(
        () => {
          settled = true;
        },
      );
      // Time moves only while a step's 150 ms is outstanding; between, the floor file and the
      // expired step's process-table sweep are real I/O, which event-loop turns let land.
      for (; !settled; await new Promise<void>((done) => setImmediate(done))) {
        if (waiting.length === 0) continue;
        if (moved > 1_000) expect.unreachable('a 150 ms step still waits after 1 s of fake time');
        jest.advanceTimersByTime(5);
        moved += 5;
        for (const step of waiting.filter((one) => moved - one.from >= 150)) {
          waiting.splice(waiting.indexOf(step), 1);
          step.done({ ok: true, findings: [] });
        }
      }
      const result = await running;
      expect(result.steps?.map((step) => [step.name, step.ok])).toEqual([
        ['filesize', false],
        ['lint', true],
      ]);
      expect(result.steps?.[0]?.findings[0]?.cause).toContain('40 ms');
    } finally {
      jest.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a measured pace reaches every step and the document, and never stretches a stated number', async () => {
    // ×1000, so a stretched deadline is 30 s against a stated 30 ms: the ceiling below can be wide
    // enough for a loaded runner (it measured 522 ms against a 250 ms ceiling at ×10) and still
    // tell the two apart.
    const pace = { factor: 1000, cpus: 2, probeMs: 200 };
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
    // 30 ms as written, not 300: a repo's own number already is this machine's.
    expect(step?.durationMs).toBeLessThan(5_000);
    expect(step?.findings[0]?.cause).toContain('within its 30 ms deadline, so');
  }, 10_000);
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
