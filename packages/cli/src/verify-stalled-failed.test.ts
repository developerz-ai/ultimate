// What a run printed before its deadline: the tests that failed on their own are an X_TEST_FAILED
// finding, and the step's output carries them ahead of what the stopped runs printed. And the
// numbers a timeout finding names: the one written, the paced one, the capped one.

import { describe, expect, test } from 'bun:test';
import type { StepExpiry } from './verify-deadline';
import type { FailedRuns } from './verify-failed-runs';
import { failedRunsTally } from './verify-failed-runs';
import { failedBeforeDeadline, stalledOutput, stepTimeoutFinding } from './verify-stalled';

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
    expect(timeout.cause).toEndWith('; the stop interrupted 1 file(s)');
    expect(timeout.cause).not.toContain('did not fail');
    expect(failedBeforeDeadline('unit', stopped, 'x verify')?.at).toBe(FILES[1]);
  });
});

describe('stalledOutput', () => {
  test('is what the killed runs had printed, clipped to its tail', () => {
    expect(stalledOutput(expiry())).toBeUndefined();
    expect(stalledOutput(expiry({ inFlight: [{ command: PARALLEL, output: 'a.test.ts:' }] }))).toBe(
      'a.test.ts:',
    );
    const long = stalledOutput(
      expiry({ inFlight: [{ command: PARALLEL, output: `${'x '.repeat(4_500)}END` }] }),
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
        inFlight: [{ command: PARALLEL, output: `${'k '.repeat(4_500)}END` }],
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
        inFlight: [{ command: PARALLEL, output: 'k '.repeat(4_500) }],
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
