// What a run printed before its deadline: the tests that failed on their own are an X_TEST_FAILED
// finding, and the step's output carries them ahead of what the stopped runs printed. And the
// numbers a timeout finding names: the one written, the paced one, the capped one.

import { describe, expect, test } from 'bun:test';
import type { StepExpiry } from './verify-deadline';
import type { FailedRuns } from './verify-failed-runs';
import { failedRunsTally } from './verify-failed-runs';
import { failedBeforeDeadline, stalledOutput, stepTimeoutFinding } from './verify-stalled';
import { saveStoppedOutput } from './verify-timeout-artifact';

const FILES = [
  'packages/a/src/a.test.ts',
  'packages/a/src/b.test.ts',
  'packages/a/src/c.test.tsx',
  'packages/a/src/d.test.ts',
];

const PARALLEL = ['bun', 'test', '--parallel=3', ...FILES];

const crash = (file: string): string => `✗ ${file} (worker crashed: SIGKILL)`;

const printed = (...files: readonly string[]): string =>
  [
    'bun test v1.4.0 (34cbb9a40) 3x PARALLEL',
    ...files.flatMap((file) => ['', `${file}:`, '(pass) one [0.06ms]']),
  ].join('\n');

const expiry = (over: Partial<StepExpiry> = {}): StepExpiry => ({
  killed: [{ pid: 42, command: 'bun test --test-worker --isolate --timeout=5000' }],
  inFlight: [],
  ...over,
});

/** The red runs as the guard keeps them: each a `bun test` unless `command` says otherwise. */
const settled = (texts: readonly string[], command = ['bun', 'test']): FailedRuns => {
  const tally = failedRunsTally();
  for (const text of texts) tally.add(command, text);
  return tally.read() as FailedRuns;
};

describe('failedBeforeDeadline', () => {
  test('a test that failed on its own is its own X_TEST_FAILED; an interrupted file is not one', () => {
    const red = ['packages/a/src/a.test.ts:', '(pass) one [1ms]', '(fail) two [3ms]'].join('\n');
    const killed = [
      `::group::${FILES[1] as string}:`,
      '(fail) three [2ms]',
      '::endgroup::',
      crash(FILES[3] as string),
    ].join('\n');
    const finding = failedBeforeDeadline(
      'unit',
      expiry({ failed: settled([red]), inFlight: [{ command: PARALLEL, output: killed }] }),
      'bun run verify',
    );
    expect(finding?.code).toBe('X_TEST_FAILED');
    expect(finding?.cause).toBe(
      'step "unit" had 2 failing test(s) before its deadline stopped it: packages/a/src/a.test.ts, packages/a/src/b.test.ts',
    );
    expect(finding?.at).toBe('packages/a/src/a.test.ts');
    // `./`: a bare relative path is a substring filter to bun, which runs every file containing it.
    expect(finding?.fix).toStartWith(
      'bun test ./packages/a/src/a.test.ts   # the first failing file',
    );
    expect(finding?.meta).toEqual({
      step: 'unit',
      count: 2,
      failed: ['(fail) two [3ms]', '(fail) three [2ms]'],
      files: ['packages/a/src/a.test.ts', 'packages/a/src/b.test.ts'],
    });
  });

  test('a stop that interrupted files and found no failure adds no finding', () => {
    const output = `${printed(...FILES)}\n${crash(FILES[1] as string)}`;
    expect(
      failedBeforeDeadline(
        'unit',
        expiry({ inFlight: [{ command: PARALLEL, output }] }),
        'x verify',
      ),
    ).toBeUndefined();
  });

  test('a failure printed under no file header reruns the step', () => {
    const finding = failedBeforeDeadline(
      'unit',
      expiry({ failed: settled(['(fail) two [3ms]']) }),
      'x verify',
    );
    expect(finding?.fix).toBe('x verify --only unit --json');
    expect(finding?.at).toBeUndefined();
  });

  test('a program that is not `bun test` printing `(fail)` is not a failing test', () => {
    const check = ['packages/a/src/a.test.ts:', '(fail) check'].join('\n');
    expect(
      failedBeforeDeadline(
        'lint',
        expiry({
          failed: settled([check], ['bunx', 'biome', 'check']),
          inFlight: [{ command: ['sh', '-c', 'lint'], output: check }],
        }),
        'x verify',
      ),
    ).toBeUndefined();
  });

  test('an absolute path is run as written', () => {
    const red = ['/repo/a.test.ts:', '(fail) two [3ms]'].join('\n');
    const finding = failedBeforeDeadline('unit', expiry({ failed: settled([red]) }), 'x verify');
    expect(finding?.fix).toStartWith('bun test /repo/a.test.ts   # ');
  });
});

describe('a step that outgrew its deadline, with a file that failed before the stop', () => {
  test('says the stop interrupted it, and leaves its verdict to X_TEST_FAILED', () => {
    const output = [
      printed(FILES[0] as string),
      `${FILES[1] as string}:`,
      '(fail) three [2ms]',
      crash(FILES[1] as string),
    ].join('\n');
    const stopped = expiry({
      finished: { runs: 40, slowestMs: 90_000 },
      inFlight: [{ command: PARALLEL, output, runningMs: 60_000, gateStops: [FILES[1] as string] }],
    });
    const timeout = stepTimeoutFinding(
      'unit',
      { ms: 480_000, declaredMs: 480_000 },
      stopped,
      'x verify',
    );
    expect(timeout.cause).toContain('; the stop interrupted 1 file(s)');
    expect(timeout.cause).toContain(
      '0 of 4 files had finished: 0 passed, 0 failed, 0 skipped; 1 interrupted; 0 never started; 3 unknown',
    );
    expect(timeout.cause).not.toContain('did not fail');
    // A file that failed before the stop has no verdict in the timeout finding: X_TEST_FAILED owns it.
    expect(timeout.meta).toMatchObject({
      fileOutcomes: [
        { path: FILES[0], status: 'unknown' },
        { path: FILES[1], status: 'interrupted' },
        { path: FILES[2], status: 'unknown' },
        { path: FILES[3], status: 'unknown' },
      ],
    });
    // A prior failure already has its own finding: the step's deadline advice stays whole-step.
    expect(timeout.fix).toStartWith(
      'x verify --only unit --workers <n> --json   # it outgrew its deadline',
    );
    expect(failedBeforeDeadline('unit', stopped, 'x verify')?.at).toBe(FILES[1]);
  });
});

describe('per-file progress at a deadline stop', () => {
  test('a quiet reporter still reports a completed red suite, not a synthetic stop', () => {
    const stopped = expiry({
      inFlight: [
        {
          command: ['bun', 'test', '--parallel=2', 'red.test.ts', 'stuck.test.ts'],
          report: [
            { path: 'red.test.ts', status: 'finished', verdict: 'failed' },
            { path: 'stuck.test.ts', status: 'interrupted' },
          ],
        },
      ],
    });
    expect(failedBeforeDeadline('unit', stopped, 'x verify')).toMatchObject({
      code: 'X_TEST_FAILED',
      meta: { count: 1, files: ['red.test.ts'] },
    });
  });

  test('an unwritable log destination does not hide the finding', async () => {
    const stopped = expiry({ inFlight: [{ command: ['bun', 'test'], output: 'last line' }] });
    // This module is a file, so mkdir cannot create a .x directory underneath it.
    const path = await saveStoppedOutput(import.meta.path, 'unit', 'run-1', stopped);
    const finding = stepTimeoutFinding('unit', { ms: 1, declaredMs: 1 }, stopped, 'x verify', path);
    expect(finding.code).toBe('X_VERIFY_STEP_TIMEOUT');
    expect(finding.cause).not.toContain('full output:');
    expect(finding.meta?.['outputFile']).toBeUndefined();
  });

  test.each(['(pass)', '(skip)'])('a failure before %s stays red across batches', (mark) => {
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 1, declaredMs: 1 },
      expiry({
        settled: [
          {
            command: ['bun', 'test', 'a.test.ts'],
            output: `a.test.ts:\n(fail) first\n${mark} next`,
          },
          { command: ['bun', 'test', 'b.test.ts'], output: 'b.test.ts:\n(pass) ok' },
          { command: ['bunx', 'tsc'], output: 'fake.test.ts:\n(pass) fake' },
          { command: ['bun', 'test', 'a.test.ts'], output: 'a.test.ts:\n(pass) retry' },
        ],
        inFlight: [{ command: ['bun', 'test', 'c.test.ts'], output: 'c.test.ts:\n(pass) first' }],
      }),
      'x verify',
    );
    expect(JSON.parse(JSON.stringify(finding.meta)).fileOutcomes).toEqual([
      { path: 'a.test.ts', status: 'finished', verdict: 'failed' },
      { path: 'b.test.ts', status: 'finished', verdict: 'passed' },
      { path: 'c.test.ts', status: 'interrupted' },
    ]);
    expect(finding.cause).toContain(
      '2 of 3 files had finished: 1 passed, 1 failed, 0 skipped; 1 interrupted; 0 never started',
    );
    expect(finding.fix).toStartWith('x verify --only unit --json');
  });

  test('a serial file list reports finished, interrupted and never-started files', () => {
    const [a, b, c, d] = FILES as [string, string, string, string];
    const stopped = expiry({
      selectedFiles: FILES,
      inFlight: [
        {
          command: ['bun', 'test', ...FILES],
          output: [`${a}:`, '(pass) one [1ms]', `${b}:`, '(skip) two', `${c}:`].join('\n'),
        },
      ],
    });
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 480_000, declaredMs: 480_000 },
      stopped,
      'x verify',
      '.x/verify-timeout-unit-run-1.log',
    );
    expect(finding.cause).toContain(
      '2 of 4 files had finished: 1 passed, 0 failed, 1 skipped; 1 interrupted; 1 never started',
    );
    expect(finding.cause).toEndWith('full output: .x/verify-timeout-unit-run-1.log');
    expect(finding.meta).toMatchObject({
      outputFile: '.x/verify-timeout-unit-run-1.log',
      fileOutcomes: [
        { path: a, status: 'finished', verdict: 'passed' },
        { path: b, status: 'finished', verdict: 'skipped' },
        { path: c, status: 'interrupted' },
        { path: d, status: 'never_started' },
      ],
    });
    // The interrupted lead plus the file that never started: files without a verdict widen the
    // fix, so the wrong assumption that the rest passed is not made.
    expect(finding.fix).toStartWith(`bun test ./${c} ./${d}   # no verdict before the stop;`);
    expect(finding.fix).toContain('the whole step: x verify --only unit --json');
  });

  test('a --parallel step offers the narrow fix only when every other file finished cleanly', () => {
    const [a, b, c] = FILES as [string, string, string];
    const stopped = expiry({
      selectedFiles: [a, b, c],
      settled: [{ command: ['bun', 'test', a], output: printed(a) }],
      inFlight: [
        {
          command: ['bun', 'test', '--parallel=3', b, c],
          output: printed(b, c),
          report: [
            { path: `./${b}`, status: 'finished', verdict: 'passed' },
            { path: c, status: 'interrupted' },
          ],
        },
      ],
    });
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 480_000, declaredMs: 480_000 },
      stopped,
      'x verify',
    );
    expect(finding.cause).toContain(
      '2 of 3 files had finished: 2 passed, 0 failed, 0 skipped; 1 interrupted; 0 never started',
    );
    expect(finding.fix).toStartWith(
      `bun test ./${c}   # what had not finished, alone; the whole step: x verify --only unit --json`,
    );
    expect(finding.meta).toMatchObject({
      fileOutcomes: [
        { path: a, status: 'finished', verdict: 'passed' },
        { path: b, status: 'finished', verdict: 'passed' },
        { path: c, status: 'interrupted' },
      ],
    });
  });

  test('a prior failure in a finished file never earns the narrow fix', () => {
    const [a, b] = FILES as [string, string];
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 480_000, declaredMs: 480_000 },
      expiry({
        selectedFiles: [a, b],
        inFlight: [
          {
            command: ['bun', 'test', a, b],
            output: [`${a}:`, '(fail) two [2ms]', `${b}:`, crash(b)].join('\n'),
            gateStops: [b],
          },
        ],
      }),
      'x verify',
    );
    expect(finding.cause).toContain(
      '1 of 2 files had finished: 0 passed, 1 failed, 0 skipped; 1 interrupted; 0 never started',
    );
    expect(finding.fix).toStartWith('x verify --only unit --json   # reproduce it alone;');
  });

  test('a complete inventory widens the fix to unproven and unsubmitted files', () => {
    const [a, b, c, d] = FILES as [string, string, string, string];
    const stopped = expiry({
      selectedFiles: FILES,
      settled: [{ command: ['bun', 'test', a], output: printed(a, b) }],
      inFlight: [
        {
          command: ['bun', 'test', '--parallel=2', b, c],
          output: printed(b, c),
          report: [{ path: c, status: 'interrupted' }],
        },
      ],
    });
    const finding = stepTimeoutFinding('unit', { ms: 1, declaredMs: 1 }, stopped, 'x verify');
    expect(finding.meta?.['fileOutcomes']).toEqual([
      { path: a, status: 'finished', verdict: 'passed' },
      { path: b, status: 'unknown' },
      { path: c, status: 'interrupted' },
      { path: d, status: 'never_started' },
    ]);
    expect(finding.fix).toStartWith(
      `bun test ./${b} ./${c} ./${d}   # no verdict before the stop;`,
    );
  });

  test('a skipped verdict is counted as skipped, not passed or failed', () => {
    const [a, b] = FILES as [string, string];
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 480_000, declaredMs: 480_000 },
      expiry({
        settled: [
          {
            command: ['bun', 'test', a, b],
            output: [`${a}:`, '(skip) one [1ms]', `${b}:`, '(todo) two [1ms]'].join('\n'),
          },
        ],
      }),
      'x verify',
    );
    expect(finding.cause).toContain(
      '2 of 2 files had finished: 0 passed, 0 failed, 2 skipped; 0 interrupted; 0 never started',
    );
    expect(finding.meta).toMatchObject({
      fileOutcomes: [
        { path: a, status: 'finished', verdict: 'skipped' },
        { path: b, status: 'finished', verdict: 'skipped' },
      ],
    });
  });
});

describe('stalledOutput', () => {
  test('is what the killed runs had printed, clipped to its tail', () => {
    expect(stalledOutput(expiry())).toBeUndefined();
    expect(stalledOutput(expiry({ inFlight: [{ command: PARALLEL, output: 'a.test.ts:' }] }))).toBe(
      'a.test.ts:',
    );
    const long = stalledOutput(
      expiry({ inFlight: [{ command: PARALLEL, output: `${'x'.repeat(9_000)}END` }] }),
    );
    expect(long).toHaveLength(4_001);
    expect(long).toEndWith('END');
  });

  test('carries what the red runs printed before the deadline, ahead of the killed ones', () => {
    expect(
      stalledOutput(
        expiry({
          failed: settled(['(fail) two']),
          inFlight: [{ command: PARALLEL, output: 'a.test.ts:' }],
        }),
      ),
    ).toBe('(fail) two\na.test.ts:');
  });

  test('a stopped run that printed the whole budget cannot push an earlier failure out', () => {
    const red = `${'r'.repeat(3_000)}(fail) two`;
    const out = stalledOutput(
      expiry({
        failed: settled([red]),
        inFlight: [{ command: PARALLEL, output: `${'k'.repeat(9_000)}END` }],
      }),
    );
    expect(out).toContain('(fail) two');
    expect(out).toEndWith('END');
    // One budget, two clipped tails: each `…` marks a cut.
    expect(out?.length).toBeLessThanOrEqual(4_003);
    // Red output short of half the budget keeps all of it, and the stopped runs get the rest.
    const short = stalledOutput(
      expiry({
        failed: settled(['(fail) two']),
        inFlight: [{ command: PARALLEL, output: 'k'.repeat(9_000) }],
      }),
    );
    expect(short).toStartWith('(fail) two\n…');
    expect(short).toHaveLength('(fail) two\n…'.length + 4_000 - '(fail) two'.length);
  });
});

describe('the deadline a timeout names', () => {
  // A CI job of ten minutes and a step of fifteen on a slow runner: the job went first, and its log
  // named nothing.
  test('the end of the run, with no advice to raise a number that did not bind', () => {
    const cut = { ms: 420_000, declaredMs: 900_000, pace: 1.5, within: 420_000 };
    const hung = expiry({
      selectedFiles: ['a.live.test.ts'],
      inFlight: [{ command: ['bun', 'test'], output: 'a.live.test.ts:\n', runningMs: 420_000 }],
    });
    const finding = stepTimeoutFinding('live', cut, hung, 'bun run verify');
    expect(finding.cause).toContain(
      "within its 420000 ms deadline (the declared 900000 ms at this machine's pace, ×1.5, cut to what was left of the 420000 ms this run has), so",
    );
    expect(finding.cause).toContain('still running when it was stopped: a.live.test.ts');
    expect(finding.fix).toStartWith('bun test ./a.live.test.ts ');
    expect(finding.meta).toMatchObject({ deadlineMs: 420_000, within: 420_000 });
    const outgrew = expiry({
      finished: { runs: 4, slowestMs: 90_000 },
      inFlight: [{ command: PARALLEL, output: '', runningMs: 60_000 }],
    });
    for (const seen of [hung, outgrew]) {
      const { fix } = stepTimeoutFinding('live', cut, seen, 'bun run verify');
      expect(fix).toContain('--shard');
      expect(fix).not.toContain('x.verify.json');
    }
  });

  // A stated 1500000 ms at pace 1e9 is cut to the longest timer: dividing that back by the pace
  // said the declared number was 2 ms, and the fix told the reader to raise it above the cap.
  test('a capped deadline names the number written, never one divided back out of the cap', () => {
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 2 ** 31 - 1, declaredMs: 1_500_000, pace: 1e9, capped: true },
      expiry({
        finished: { runs: 4, slowestMs: 90_000 },
        inFlight: [{ command: PARALLEL, output: '', runningMs: 60_000 }],
      }),
      'x verify',
    );
    expect(finding.cause).toContain(
      "deadline (the declared 1500000 ms at this machine's pace, ×1000000000, cut to the longest timer that fires), so",
    );
    expect(finding.fix).toContain('above the declared 1500000 ');
    expect(finding.meta).toMatchObject({
      deadlineMs: 2 ** 31 - 1,
      declaredMs: 1_500_000,
      pace: 1e9,
      capped: true,
    });
    const unpaced = stepTimeoutFinding(
      'unit',
      { ms: 2 ** 31 - 1, declaredMs: 2 ** 40, capped: true },
      expiry(),
      'x verify',
    );
    expect(unpaced.cause).toContain(
      `deadline (the declared ${String(2 ** 40)} ms, cut to the longest timer that fires), so`,
    );
  });
});
