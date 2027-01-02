// Stopping a real `bun test`, serial and `--parallel`, with a file of every outcome in it: the
// finding, its `meta` and the file with the whole output agree on what had finished. Nothing here is
// timed: the stop comes once each test that hangs has said that it is running.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the fixture suite is real files in a real root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { ExecResult, Runner } from './exec';
import { exec } from './exec';
import type { CommandResult } from './output';
import { renderHuman, renderJson } from './output';
import { anchored } from './test-shards';
import { guardStep } from './verify-deadline';
import { runVerify } from './verify-run';
import { failedBeforeDeadline, stepTimeoutFinding } from './verify-stalled';
import { inOneRun } from './verify-stalled-redact';
import type { StoppedStep } from './verify-stalled-stop';
import { recordRuns, stopStep } from './verify-stalled-stop';
import type { VerifyStep } from './verify-step';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const IMPORT = "import { expect, test } from 'bun:test';\n";
const QUICK: Readonly<Record<string, string>> = {
  'a-pass.test.ts': `${IMPORT}test('one', () => {});\n`,
  'b-fail.test.ts': `${IMPORT}test('two', () => expect(1).toBe(2));\n`,
  'c-skip.test.ts': `${IMPORT}test.skip('three', () => {});\n`,
};
const PLAIN = {
  CLAUDECODE: undefined,
  AGENT: undefined,
  REPL_ID: undefined,
  GITHUB_ACTIONS: undefined,
};
const RUN_ID = '0a1b2c3d';

/** Runs `quick` and then `hang` as one `bun test`, stopped once `running` of the latter hang. */
async function stopped(
  hang: readonly string[],
  running: number,
  flags: readonly string[],
  quick = QUICK,
): Promise<StoppedStep & { readonly root: string; readonly ran: readonly string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'x-stop-step-'));
  roots.push(root);
  for (const [name, source] of Object.entries(quick)) await Bun.write(join(root, name), source);
  const marks = hang.map((name) => join(root, `${name}.running`));
  for (const [at, name] of hang.entries()) {
    const source = `${IMPORT}import { writeFileSync } from 'node:fs';\ntest('before', () => {});\ntest('hangs', async () => { writeFileSync(${JSON.stringify(marks[at])}, ''); await Bun.sleep(600_000); }, 600_000);\n`;
    await Bun.write(join(root, name), source);
  }
  const guard = guardStep(exec, `unit@${crypto.randomUUID()}`, {});
  const record = recordRuns(guard.runner);
  const files = [...Object.keys(quick), ...hang].map(anchored);
  let seen = '';
  const run = record.runner(['bun', 'test', ...flags, ...files], {
    cwd: root,
    env: PLAIN,
    onOutput: (_stream, text) => {
      seen += text;
    },
  });
  /** The files that say they are running: each hangs, so before the stop there are no others. */
  const saying = async (): Promise<readonly string[]> => {
    const said = await Promise.all(marks.map((mark) => Bun.file(mark).exists()));
    return hang.filter((_name, at) => said[at]);
  };
  // Each that prints one, not the last alone: with two workers a later file may be done before the first.
  const verdicts = ['(pass) one', '(fail) two', '(skip) three'].filter((_verdict, at) =>
    Object.keys(quick).some((name) => name === Object.keys(QUICK)[at]),
  );
  const told = (): boolean => verdicts.every((verdict) => seen.includes(verdict));
  let ran = await saying();
  for (let i = 0; i < 2_400 && !(told() && ran.length === running); i += 1) {
    // real-clock: a `bun test`, another process, gets to its hanging files on its own time
    await Bun.sleep(25);
    ran = await saying();
  }
  const step = await stopStep({
    selecting: { root },
    step: 'unit',
    runId: RUN_ID,
    guard,
    record,
  });
  await run;
  return { ...step, root, ran };
}

const finding = (step: StoppedStep) =>
  stepTimeoutFinding('unit', { ms: 1, declaredMs: 1 }, step.expiry, 'x verify', step.report);

const statuses = (step: StoppedStep): Readonly<Record<string, string>> =>
  Object.fromEntries(
    (step.report.files ?? []).map(({ path, status, verdict }) => [path, verdict ?? status]),
  );

describe('a real bun test, stopped', () => {
  test('serial: finished with its verdict, interrupted, never started, and all it printed', async () => {
    // What a test logs is not bun's: a report of another run, under this file's own name.
    const quick = {
      ...QUICK,
      'a-pass.test.ts': `${IMPORT}test('one', () => { console.log('\\na-pass.test.ts:\\n(fail) nested [1.00ms]\\n\\nz-wait.test.ts:'); console.error('z-wait.test.ts:'); });\n`,
    };
    const step = await stopped(['y-hang.test.ts', 'z-wait.test.ts'], 1, [], quick);
    expect(statuses(step)).toEqual({
      'a-pass.test.ts': 'passed',
      'b-fail.test.ts': 'failed',
      'c-skip.test.ts': 'skipped',
      'y-hang.test.ts': 'interrupted',
      'z-wait.test.ts': 'never_started',
    });
    expect(failedBeforeDeadline('unit', step.expiry, 'x verify')?.meta).toMatchObject({
      count: 1,
      files: ['b-fail.test.ts'],
    });
    const { cause, fix, meta } = finding(step);
    expect(cause).toContain(
      '; still running when it was stopped: ./y-hang.test.ts (bun test); 3 of 5 file(s) had finished: 1 passed, 1 failed (b-fail.test.ts), 1 skipped; 1 interrupted, 1 never started; ',
    );
    expect(cause).toEndWith(`; everything it printed: .x/verify-stopped/unit-${RUN_ID}.log`);
    expect(fix).toStartWith(
      'bun test ./y-hang.test.ts ./z-wait.test.ts   # every file without a verdict; 1 other ',
    );
    const kept = await Bun.file(join(step.root, String(meta?.['outputFile']))).text();
    expect(kept).toStartWith('$ bun test ./a-pass.test.ts ./b-fail.test.ts ');
    expect(kept).toContain('(pass) one');
    expect(kept).toContain('(fail) two');
  }, 90_000);

  test('parallel: as many interrupted as workers, though bun restarts each one killed', async () => {
    const hang = ['v', 'w', 'x', 'y', 'z'].map((name) => `${name}-hang.test.ts`);
    const step = await stopped(hang, 2, ['--parallel=2']);
    const {
      'a-pass.test.ts': a,
      'b-fail.test.ts': b,
      'c-skip.test.ts': c,
      ...rest
    } = statuses(step);
    expect([a, b, c]).toEqual(['passed', 'failed', 'skipped']);
    expect(Object.values(rest).sort()).toEqual([
      'interrupted',
      'interrupted',
      'unknown',
      'unknown',
      'unknown',
    ]);
    // The two that were running are the two that had said so before the stop.
    expect(step.ran).toHaveLength(2);
    expect(hang.filter((name) => rest[name] === 'interrupted')).toEqual([...step.ran]);
    const { cause, meta } = finding(step);
    expect(cause).toContain(
      '; 3 of 8 file(s) had finished: 1 passed, 1 failed (b-fail.test.ts), 1 skipped; 2 interrupted, 0 never started, 3 the run did not say the end of; ',
    );
    const inFlight = meta?.['inFlight'] as readonly { readonly interrupted: readonly string[] }[];
    expect(inFlight[0]?.interrupted).toHaveLength(2);
  }, 90_000);

  test('parallel: one file hangs, and the others that printed a result had finished', async () => {
    const quick = {
      'a-pass.test.ts': `${IMPORT}test('one', () => {});\n`,
      'b-empty.test.ts': 'export const nothing = 1;\n',
      'c-skip.test.ts': QUICK['c-skip.test.ts'] ?? '',
    };
    const step = await stopped(['y-hang.test.ts'], 1, ['--parallel=2'], quick);
    expect(statuses(step)).toEqual({
      'a-pass.test.ts': 'passed',
      // Bun prints nothing of a file with no test in it, as of one that never began.
      'b-empty.test.ts': 'unknown',
      'c-skip.test.ts': 'skipped',
      'y-hang.test.ts': 'interrupted',
    });
    expect(finding(step).fix).toStartWith(
      'bun test ./b-empty.test.ts ./y-hang.test.ts   # every file without a verdict; ',
    );
  }, 90_000);
});

describe('stopStep', () => {
  test('a worker bun named no file for leaves the printed ones in doubt, in the finding too', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-stop-step-'));
    roots.push(root);
    const command = ['bun', 'test', '--parallel=2', './a.test.ts', './b.test.ts', './c.test.ts'];
    const crash = (file: string): string => `✗ ${file} (worker crashed: SIGKILL)`;
    const output = `\na.test.ts:\n(pass) one\n\nb.test.ts:\n(pass) one\n\na.test.ts:\n${crash('a.test.ts')}\n\nc.test.ts:\n${crash('c.test.ts')}`;
    const record = recordRuns(() => new Promise(() => undefined));
    void record.runner(command, { cwd: root });
    const inFlight = [{ command, output, gateStops: ['a.test.ts', 'c.test.ts'], unnamedStops: 1 }];
    const guard = { expire: async () => ({ killed: [], inFlight }) };
    const step = await stopStep({
      selecting: { root },
      step: 'unit',
      runId: RUN_ID,
      guard,
      record,
    });
    expect(statuses(step)).toEqual({
      'a.test.ts': 'interrupted',
      'b.test.ts': 'unknown',
      'c.test.ts': 'unknown',
    });
    const read = finding(step).meta?.['inFlight'] as readonly { readonly interrupted: unknown }[];
    expect(read[0]?.interrupted).toEqual(['./a.test.ts']);
  });

  const answer = (command: readonly string[], over: Partial<ExecResult>): ExecResult => ({
    command,
    code: 0,
    ok: true,
    stdout: '',
    stderr: '',
    durationMs: 1_200,
    ...over,
  });

  test('a run that had finished green is in it, and a run the step starts too late is not', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-stop-step-'));
    roots.push(root);
    for (const name of ['a', 'b', 'c']) await Bun.write(join(root, `${name}.test.ts`), '');
    let settle: (result: ExecResult) => void = () => undefined;
    const runner: Runner = (command) =>
      command[2] === './a.test.ts'
        ? Promise.resolve(
            answer(command, {
              stderr: '\na.test.ts:\n(pass) one\n\n 1 pass\nRan 1 test across 1 file. [1.00ms]',
            }),
          )
        : new Promise((resolve) => {
            settle = resolve;
          });
    const guard = guardStep(runner, 'unit@0a1b2c3d', {});
    const record = recordRuns(guard.runner);
    await record.runner(['bun', 'test', './a.test.ts'], { cwd: root });
    const open = record.runner(['bun', 'test', './b.test.ts'], { cwd: root });
    const stopping = stopStep({
      selecting: { root },
      step: 'unit',
      runId: RUN_ID,
      guard,
      record,
    });
    const late = record.runner(['bun', 'test', './c.test.ts'], { cwd: root });
    settle(answer(['bun'], { code: 137, ok: false, stderr: '\nb.test.ts:' }));
    const step = await stopping;
    await Promise.all([open, late]);
    expect(statuses(step)).toEqual({
      'a.test.ts': 'passed',
      'b.test.ts': 'interrupted',
      'c.test.ts': 'never_started',
    });
    expect(step.expiry.finished?.runs).toBe(1);
    const kept = await Bun.file(join(root, `.x/verify-stopped/unit-${RUN_ID}.log`)).text();
    expect(kept).toStartWith(
      '$ bun test ./a.test.ts   # exit 0 after 1.2 s\n\na.test.ts:\n(pass) ',
    );
    expect(kept).toContain('$ bun test ./b.test.ts   # stopped after ');
    expect(kept).not.toContain('c.test.ts');
  });
});

describe('what bun reported is read as it was printed, and shown cut', () => {
  // The password is a word, as in many a CI file, and the names of files and tests have it in them.
  const PASSWORD = 'postgres';
  beforeEach(() => {
    process.env['PROBE_DB_PASSWORD'] = PASSWORD;
  });
  afterEach(() => {
    delete process.env['PROBE_DB_PASSWORD'];
  });

  /** Each a run of its own: what one was started with is nothing the next knows. */
  const told = (...input: Parameters<typeof toldInRun>) => inOneRun(() => toldInRun(...input));
  const toldInRun = async (command: readonly string[], stderr: string, settled = false) => {
    const root = await mkdtemp(join(tmpdir(), 'x-stop-step-'));
    roots.push(root);
    const done = ['bun', 'test', './postgres-done.test.ts'];
    const runner: Runner = async (argv) => {
      const result = { command: argv, code: 0, ok: true, stdout: '', durationMs: 1 };
      if (argv === done)
        return {
          ...result,
          stderr:
            '\npostgres-done.test.ts:\n(pass) one [1ms]\n\n 1 pass\n 0 fail\nRan 1 test across 1 file. [9.00ms]',
        };
      // real-clock: settles inside the kill's own wait
      await Bun.sleep(100);
      return { ...result, code: 1, ok: false, stderr };
    };
    // On disk as well: the suite is listed from there.
    for (const arg of settled ? [...done, ...command] : command)
      if (arg.startsWith('./')) await Bun.write(join(root, arg), '');
    const guard = guardStep(runner, `unit@${crypto.randomUUID()}`, {});
    const record = recordRuns(guard.runner);
    if (settled) await record.runner(done, { cwd: root });
    void record.runner(command, { cwd: root });
    // real-clock: past twice the slowest run that finished, so what is in flight reads as a hang
    await Bun.sleep(20);
    const selecting = { root, runner };
    const { expiry, report } = await stopStep({
      selecting,
      step: 'unit',
      runId: RUN_ID,
      guard,
      record,
    });
    const deadline = { ms: 50, declaredMs: 50 };
    return {
      report,
      stop: stepTimeoutFinding('unit', deadline, expiry, 'x verify', report),
      red: failedBeforeDeadline('unit', expiry, 'x verify'),
    };
  };

  test('a file is found by its name, whatever is cut from the text, and a fix names it', async () => {
    const files = ['./postgres.test.ts', './b.test.ts', './c.test.ts'];
    const { report, stop } = await told(
      ['bun', 'test', ...files],
      // The value never closes: everything after it is cut, and nothing after it is lost.
      '\npostgres.test.ts:\n(pass) one [1ms]\ntoken: "a\n\nb.test.ts:\n(fail) two [1ms]\n\nc.test.ts:\n',
      true,
    );
    expect(report.files).toEqual([
      { path: 'b.test.ts', status: 'finished', verdict: 'failed' },
      { path: 'c.test.ts', status: 'interrupted' },
      { path: '[redacted]-done.test.ts', status: 'finished', verdict: 'passed' },
      { path: '[redacted].test.ts', status: 'finished', verdict: 'passed' },
    ]);
    expect(stop.fix).toStartWith('bun test ./c.test.ts   # ');
    expect(stop.meta).toMatchObject({ fileInventoryComplete: true });
  });

  test('a file with a credential in its name is shown cut, and the fix is the whole step', async () => {
    // The other one only reads like a rule's text: no value of this process is in it.
    const plain = 'src/Basic Auth2.test.ts';
    const { stop } = await told(
      ['bun', 'test', '--parallel=2', './src/as-postgres.test.ts', `./${plain}`],
      `\nsrc/as-postgres.test.ts:\n(pass) one\n\n${plain}:\n(pass) one\n`,
      true,
    );
    expect(JSON.stringify(stop)).not.toContain(PASSWORD);
    expect(stop.meta?.['fileOutcomes']).toEqual([
      { path: '[redacted]-done.test.ts', status: 'finished', verdict: 'passed' },
      { path: plain, status: 'unknown' },
      { path: 'src/as-[redacted].test.ts', status: 'unknown' },
    ]);
    expect(stop.fix).toStartWith(
      'x verify --only unit --json   # 2 of 3 file(s) have no verdict and a name among them is cut, so the whole step',
    );
    // Behind a name whose value every rule cuts, known or not: the known one decides.
    const assigned = await told(['bun', 'test', './token=postgres.test.ts'], '');
    expect(JSON.stringify(assigned.stop)).not.toContain(PASSWORD);
    expect(assigned.stop.meta?.['fileOutcomes']).toEqual([
      { path: 'token=[redacted]', status: 'unknown' },
    ]);
    const hung = await told(
      ['bun', 'test', './src/as-postgres.test.ts', `./${plain}`],
      '\nsrc/as-postgres.test.ts:\n',
    );
    expect(JSON.stringify(hung.stop)).not.toContain(PASSWORD);
    expect(hung.stop.cause).toContain(
      'still running when it was stopped: ./src/as-[redacted].test.ts',
    );
  });

  test('a run handed a file the suite does not list leaves the inventory incomplete', async () => {
    const { stop } = await told(
      ['bun', 'test', './a.test.ts', 'unlisted.test.ts'],
      '\na.test.ts:\n(pass) one\n\nunlisted.test.ts:\n',
    );
    expect(stop.meta).toMatchObject({ fileInventoryComplete: false });
    // What else is missing from the list nobody knows, so no command is said to be all of it.
    expect(stop.fix).toStartWith('x verify --only unit --json   # ');
  });

  test('a name known only from the text is shown cut, and no command is made of it', async () => {
    const { stop, red } = await told(
      ['bun', 'test', '.live.test.'],
      '\nsrc/postgres.live.test.ts:\n(fail) as postgres [1ms]\n\nsrc/postgres-two.live.test.ts:\n',
    );
    expect(red?.cause).toContain(
      '1 failing test(s) before its deadline stopped it: src/[redacted].live.test.ts',
    );
    expect(red?.meta).toMatchObject({ failed: ['(fail) as [redacted] [1ms]'], count: 1 });
    expect(red?.fix).toBe('x verify --only unit --json');
    expect(red?.at).toBeUndefined();
    expect(stop.cause).toContain(
      'still running when it was stopped: src/[redacted]-two.live.test.ts',
    );
    expect(stop.fix).toStartWith('x verify --only unit --json   # ');
    expect(JSON.stringify([stop, red])).not.toContain(PASSWORD);
  });
});

describe('the gate, end to end', () => {
  test('says how far each file got, and where all it printed is, in both renderers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-verify-stopped-'));
    try {
      const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts'];
      for (const file of files) await Bun.write(join(root, file), '');
      // Two batches, the first of them red before the stop; `e` is in one that never came.
      const batches = [
        {
          files: files.slice(0, 2),
          stdout: 'API_KEY=sk-live-123',
          stderr:
            '\na.test.ts:\n(pass) one [1ms]\n\nb.test.ts:\n(fail) two [1ms]\n\n 1 pass\n 1 fail\nRan 2 tests across 2 files. [9.00ms]',
        },
        {
          files: files.slice(2, 4),
          // Out of a test's own mouth: the run was in `c`, and `d` had not started.
          stdout: '\nd.test.ts:',
          stderr: `\nc.test.ts:\n(pass) one [1ms]\n${'said\n'.repeat(1_500)}dial postgres://u:hunter2@db/x`,
        },
      ];
      const unit: VerifyStep = {
        name: 'unit',
        summary: 'two batches',
        run: async (ctx) => {
          for (const batch of batches) {
            await ctx.runner(['bun', 'test', ...batch.files.map(anchored)], { cwd: root });
          }
          return { ok: true, findings: [] };
        },
      };
      const result = await runVerify([unit], {
        root,
        stepTimeoutMs: { unit: 50 },
        runner: async (command) => {
          const batch = batches.find((one) => command.includes(anchored(one.files[0] ?? '')));
          // real-clock: outlasts the 50 ms deadline, and settles inside the kill's own wait
          if (batch === batches[1]) await Bun.sleep(400);
          const { stdout = '', stderr = '' } = batch ?? {};
          return { command, code: 1, ok: false, stdout, stderr, durationMs: 1 };
        },
      });
      const json: CommandResult = JSON.parse(renderJson(result));
      const [step] = json.steps ?? [];
      const [timeout, red] = step?.findings ?? [];
      expect(timeout?.meta?.['fileOutcomes']).toEqual([
        { path: 'a.test.ts', status: 'finished', verdict: 'passed' },
        { path: 'b.test.ts', status: 'finished', verdict: 'failed' },
        { path: 'c.test.ts', status: 'interrupted' },
        { path: 'd.test.ts', status: 'never_started' },
        { path: 'e.test.ts', status: 'never_started' },
      ]);
      expect(timeout?.meta).toMatchObject({
        finished: { runs: 1 },
        fileCounts: { total: 5, finished: 2, passed: 1, failed: 1, interrupted: 1 },
      });
      const line =
        '; 2 of 5 file(s) had finished: 1 passed, 1 failed (b.test.ts), 0 skipped; 1 interrupted, 2 never started; everything it printed: .x/verify-stopped/unit-';
      expect(timeout?.cause).toContain(line);
      expect(renderHuman(result)).toContain(line);
      expect(red).toMatchObject({ code: 'X_TEST_FAILED', at: 'b.test.ts', meta: { count: 1 } });

      const path = String(timeout?.meta?.['outputFile']);
      const kept = await Bun.file(join(root, path)).text();
      // The shown tail begins after the verdicts; the file has them.
      expect(step?.output?.match(/said/g)?.length).toBeLessThan(1_000);
      expect(kept.match(/^said$/gm)).toHaveLength(1_500);
      expect(kept).toContain('(pass) one [1ms]');
      for (const text of [kept, step?.output ?? '']) {
        expect(text).toEndWith(
          'dial postgres://u:[redacted]@db/x'.concat(text === kept ? '\n' : ''),
        );
        expect(text).not.toContain('sk-live-123');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
