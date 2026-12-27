// What a stopped step's finding says of its files and which command it offers: the interrupted file
// alone only when nothing else is open, else every file without a verdict, else the whole step.

import { describe, expect, test } from 'bun:test';
import { stepTimeoutFinding } from './verify-stalled';
import type { FileOutcome } from './verify-stalled-files';
import { stepStalledFinding } from './verify-stalled-idle';
import type { StoppedReport } from './verify-stalled-progress';
import { NAMED_IN_FIX, stoppedFix } from './verify-stalled-progress';

const passed = (count: number, from = 0): readonly FileOutcome[] =>
  Array.from({ length: count }, (_, at) => ({
    path: `src/p${String(from + at)}.test.ts`,
    status: 'finished',
    verdict: 'passed',
  }));
const failed: FileOutcome = { path: 'src/red.test.ts', status: 'finished', verdict: 'failed' };
const cut: FileOutcome = { path: 'src/hung.test.ts', status: 'interrupted' };
const waiting = (count: number): readonly FileOutcome[] =>
  Array.from({ length: count }, (_, at) => ({
    path: `src/w${String(at)}.test.ts`,
    status: 'never_started',
  }));

const HUNG = { command: ['bun', 'test', './src/hung.test.ts'], output: '\nsrc/hung.test.ts:' };

const finding = (report: StoppedReport, inFlight = [HUNG]) =>
  stepTimeoutFinding(
    'e2e',
    { ms: 1_000, declaredMs: 1_000 },
    { killed: [], inFlight },
    'x verify',
    report,
  );

describe('the line of counts', () => {
  test('adds the files up, and names the failed ones', () => {
    const files: readonly FileOutcome[] = [
      ...passed(28),
      failed,
      { path: 'src/off.test.ts', status: 'finished', verdict: 'skipped' },
      cut,
      ...waiting(1),
    ];
    const { cause, meta } = finding({ files });
    expect(cause).toEndWith(
      '; still running when it was stopped: ./src/hung.test.ts (bun test); 30 of 32 file(s) had finished: 28 passed, 1 failed (src/red.test.ts), 1 skipped; 1 interrupted, 1 never started',
    );
    expect(cause).not.toContain('\n');
    expect(meta?.['fileOutcomes']).toEqual([...files]);
    expect(meta?.['fileCounts']).toEqual({
      total: 32,
      finished: 30,
      passed: 28,
      failed: 1,
      skipped: 1,
      none: 0,
      interrupted: 1,
      neverStarted: 1,
      unknown: 0,
    });
  });

  test('says what is neither: a file without a test, and one its run did not tell the end of', () => {
    const { cause } = finding({
      files: [
        { path: 'src/empty.test.ts', status: 'finished', verdict: 'none' },
        // A file cut after a failure in it is counted once, as cut.
        { ...cut, verdict: 'failed' },
        { path: 'src/x.test.ts', status: 'unknown' },
      ],
    });
    expect(cause).toEndWith(
      '; 1 of 3 file(s) had finished: 0 passed, 0 failed, 0 skipped, 1 with no test; 1 interrupted, 0 never started, 1 the run did not say the end of',
    );
  });

  test('a step that is no suite has none, in the cause or in `meta`', () => {
    const { cause, meta } = finding({});
    expect(cause).not.toContain('had finished');
    expect(Object.keys(meta ?? {})).not.toContain('fileOutcomes');
  });
});

describe('the fix', () => {
  test('is the interrupted file alone when every other file had finished without a failure', () => {
    const { fix } = finding({ files: [...passed(31), cut] });
    expect(fix).toStartWith(
      'bun test ./src/hung.test.ts   # what had not finished, alone: every other file had finished without a failure; the whole step: x verify --only e2e --json; ',
    );
    // The only file of the step: there is no other one to speak of.
    expect(finding({ files: [cut] }).fix).toStartWith(
      'bun test ./src/hung.test.ts   # what had not finished, alone; the whole step: ',
    );
  });

  test('is every file without a verdict when others are open, whatever left them so', () => {
    const { fix } = finding({
      files: [
        ...passed(3),
        cut,
        ...waiting(2),
        { path: 'src/a b.test.ts', status: 'unknown', verdict: 'failed' },
      ],
    });
    expect(fix).toStartWith(
      "bun test ./src/hung.test.ts ./src/w0.test.ts ./src/w1.test.ts './src/a b.test.ts'   # every file without a verdict; the whole step: x verify --only e2e --json; ",
    );
  });

  test('does not say that a rerun of one file is enough when another had failed', () => {
    const { fix } = finding({ files: [...passed(3), failed, cut] });
    expect(fix).toStartWith(
      'bun test ./src/hung.test.ts   # every file without a verdict; 1 other file(s) had failed; the whole step: ',
    );
    expect(fix).not.toContain('without a failure');
  });

  test('is the whole step past ten files, and says which one was running', () => {
    const files = [...passed(1), cut, ...waiting(NAMED_IN_FIX - 1)];
    expect(finding({ files }).fix).toStartWith('bun test ./src/hung.test.ts ./src/w0.test.ts ');
    const { fix } = finding({ files: [...files, ...waiting(20).slice(NAMED_IN_FIX - 1)] });
    expect(fix).toStartWith(
      'x verify --only e2e --json   # 21 of 22 file(s) have no verdict, so the whole step; what was running, alone: bun test ./src/hung.test.ts; ',
    );
    expect(fix).not.toContain('w0.test.ts');
  });

  test('is the whole step when no file had finished, or when all had', () => {
    expect(finding({ files: waiting(3) }, []).fix).toStartWith(
      'x verify --only e2e --json   # 3 of 3 file(s) have no verdict, so the whole step; if it ',
    );
    expect(finding({ files: passed(3) }, []).fix).toStartWith(
      'x verify --only e2e --json   # every file had finished and the run did not exit; if it ',
    );
  });

  test('claims nothing for the whole suite where the list may lack some of it', () => {
    for (const files of [passed(3), [...passed(3), cut]]) {
      const { fix, cause } = finding({ files, partial: true }, []);
      expect(fix).toStartWith(
        'x verify --only e2e --json   # not every file of the step is known, so the whole step; if it ',
      );
      expect(cause).toContain(`; 3 of ${String(files.length)} known file(s) had finished: `);
    }
  });

  test('is the whole step when a run had failed and named no file, and the cause says so', () => {
    const files = [...passed(3), cut];
    const { fix, cause } = finding({ files, redRuns: 1 });
    expect(fix).toStartWith(
      'x verify --only e2e --json   # 1 test run(s) had failed and named no file, so the whole step; if it ',
    );
    expect(cause).toEndWith('0 never started; 1 test run(s) had failed and named no file');
  });

  test('and so it is where the files are not all known, or none of them is', () => {
    for (const report of [{ redRuns: 1 }, { redRuns: 1, files: [cut], partial: true }]) {
      const { fix, cause } = finding(report);
      expect(fix).toStartWith(
        'x verify --only e2e --json   # 1 test run(s) had failed and named no file, so the whole step; ',
      );
      expect(cause).toEndWith('; 1 test run(s) had failed and named no file');
    }
  });

  test('names no file when the name of one that was running is cut', () => {
    const say = { rerun: 'x verify --only e2e --json', longer: 'a longer limit' };
    const running = ['src/a-[redacted].test.ts', 'src/b.test.ts'];
    expect(stoppedFix({ ...say, running })).toStartWith('x verify --only e2e --json   # ');
    expect(stoppedFix({ ...say, running: running.slice(1) })).toStartWith(
      'bun test ./src/b.test.ts   # ',
    );
  });

  test('an idle step is told the same way', () => {
    const { cause, fix, meta } = stepStalledFinding(
      'e2e',
      { idleMs: 1_000, quietMs: 1_200 },
      { killed: [], inFlight: [HUNG] },
      'x verify',
      { files: [...passed(1), cut, ...waiting(1)], output: { path: '.x/verify-stopped/e.log' } },
    );
    expect(cause).toEndWith(
      '; 1 of 3 file(s) had finished: 1 passed, 0 failed, 0 skipped; 1 interrupted, 1 never started; everything it printed: .x/verify-stopped/e.log',
    );
    expect(fix).toStartWith('bun test ./src/hung.test.ts ./src/w0.test.ts   # every file without ');
    expect(meta).toMatchObject({
      fileCounts: { total: 3 },
      outputFile: '.x/verify-stopped/e.log',
    });
  });
});

test('a file that holds the start and the end is not said to hold everything', () => {
  const path = '.x/verify-stopped/e.log';
  expect(finding({ output: { path } }).cause).toEndWith(`; everything it printed: ${path}`);
  const { cause, meta } = finding({ output: { path, clipped: true } });
  expect(cause).toEndWith(`; the start and the end of what it printed: ${path}`);
  expect(meta?.['outputFile']).toBe(path);
});

test('a file with a run in it that gave no result is not said to hold everything', () => {
  const path = '.x/verify-stopped/e.log';
  for (const clipped of [{}, { clipped: true } as const])
    expect(finding({ output: { path, ...clipped }, unended: true }).cause).toEndWith(
      `; what could be read of what it printed, for one run gave no result: ${path}`,
    );
});

test('output that could not be kept is said, with the reason', () => {
  const { cause, meta } = finding({ output: { notKept: 'EACCES: permission denied' } });
  expect(cause).toEndWith(
    '; what it printed could not be kept under .x/verify-stopped: EACCES: permission denied',
  );
  expect(Object.keys(meta ?? {})).not.toContain('outputFile');
});
