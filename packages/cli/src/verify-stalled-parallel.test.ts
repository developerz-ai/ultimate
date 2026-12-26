// How far each file of a stopped `bun test --parallel` got, read from what bun 1.5.0 printed: every
// fixture here is its output to the line. A doubt is never read as a pass.

import { describe, expect, test } from 'bun:test';
import { isParallel, runOutcomes, widthOfRun } from './verify-stalled-files';
import { ABCD, parallel, pass, said, stop } from './verify-stalled-files-fixture';

describe('a parallel run', () => {
  test('a first worker that dies last is no replacement: its file is never passed', () => {
    // To the line, from a worker that held 1.5 GB: the kernel took it apart while three
    // replacements came and went. What a file printed before the first stop says whose it was.
    const files = ['a.test.ts', 'c.test.ts', 'd.test.ts', 'late.test.ts'];
    const text = [
      pass('a.test.ts'),
      pass('late.test.ts'),
      stop('a.test.ts'),
      pass('c.test.ts'),
      '✗ c.test.ts (worker crashed: SIGKILL)',
      stop('d.test.ts'),
      stop('late.test.ts'),
    ].join('\n');
    const stops = ['a.test.ts', 'c.test.ts', 'd.test.ts', 'late.test.ts'];
    const closing = '\n\n 0 pass\n 4 fail\nRan 4 tests across 4 files. [1297.00ms]';
    for (const printed of [text, `${text}${closing}`]) {
      expect(said(runOutcomes(parallel(files, printed, stops)))).toEqual([
        'a.test.ts interrupted',
        'c.test.ts never_started',
        'd.test.ts never_started',
        'late.test.ts interrupted',
      ]);
    }
  });

  test('of more stops than workers, a file nothing was printed of is not told apart', () => {
    // One of the two was on the other first worker, and the order of the stops does not say which.
    const text = [stop('a.test.ts'), stop('b.test.ts'), stop('c.test.ts')];
    const stops = ['a.test.ts', 'b.test.ts', 'c.test.ts'];
    expect(said(runOutcomes(parallel(ABCD, text.join('\n'), stops)))).toEqual([
      'a.test.ts interrupted',
      'b.test.ts unknown',
      'c.test.ts unknown',
      'd.test.ts never_started',
    ]);
  });

  test('a killed worker bun named no file for may have held any that was printed', () => {
    const text = [pass('a.test.ts'), pass('b.test.ts'), stop('a.test.ts'), stop('c.test.ts')];
    const run = parallel(ABCD, text.join('\n'), ['a.test.ts', 'c.test.ts']);
    expect(said(runOutcomes(run))[1]).toBe('b.test.ts finished/passed');
    expect(said(runOutcomes({ ...run, unnamedStops: 1 }))).toEqual([
      'a.test.ts interrupted',
      'b.test.ts unknown',
      'c.test.ts unknown',
      'd.test.ts unknown',
    ]);
  });

  test('the files printed before the stops were cut; a worker bun started again held none before', () => {
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `${name}.test.ts`);
    // As bun 1.5.0 does it: each killed worker is replaced, handed the next file, and killed again.
    const text = [
      pass('a.test.ts'),
      '\nb.test.ts:\n(pass) one [1ms]\n(fail) two [1ms]',
      '\nc.test.ts:\n(pass) before the hang [1ms]',
      '\nd.test.ts:\n(pass) before the hang [1ms]',
      stop('c.test.ts'),
      stop('d.test.ts'),
      'warn: test worker 1 exited during startup (SIGKILL), retrying',
      stop('e.test.ts'),
      // And one of those got as far as a test before the coordinator went.
      pass('f.test.ts'),
    ].join('\n');
    const stops = ['c.test.ts', 'd.test.ts', 'e.test.ts'];
    expect(said(runOutcomes(parallel(files, text, stops)))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts finished/failed',
      'c.test.ts interrupted',
      'd.test.ts interrupted',
      'e.test.ts never_started',
      'f.test.ts never_started',
      'g.test.ts never_started',
    ]);
  });

  test('a file’s results in two pieces are one file’s', () => {
    const text = [
      '\na.test.ts:\n(fail) one [1ms]',
      pass('b.test.ts'),
      '\na.test.ts:\n(pass) two [1ms]',
      stop('c.test.ts'),
      stop('d.test.ts'),
    ].join('\n');
    expect(said(runOutcomes(parallel(ABCD, text, ['c.test.ts', 'd.test.ts'])))).toEqual([
      'a.test.ts finished/failed',
      'b.test.ts finished/passed',
      'c.test.ts interrupted',
      'd.test.ts interrupted',
    ]);
  });

  test('another file’s name in a test’s own output starts nothing', () => {
    // A test's stdout is in the coordinator's text too, above the test's own line.
    for (const own of ['b.test.ts:', '\nb.test.ts:\nsaid', '\n::group::b.test.ts:']) {
      const text = [
        `\na.test.ts:\n${own}\n(pass) one [1ms]`,
        stop('c.test.ts'),
        stop('d.test.ts'),
      ].join('\n');
      expect(said(runOutcomes(parallel(ABCD, text, ['c.test.ts', 'd.test.ts'])))).toEqual([
        'a.test.ts finished/passed',
        'b.test.ts never_started',
        'c.test.ts interrupted',
        'd.test.ts interrupted',
      ]);
    }
  });

  test('a file with no test prints no header: bun’s closing line says that it had finished', () => {
    const cut = `${pass('a.test.ts')}\n${pass('b.test.ts')}\n${stop('d.test.ts')}`;
    const closed = `${cut}\n\n 2 pass\n 1 fail\nRan 3 tests across 4 files. [3.06s]`;
    expect(said(runOutcomes(parallel(ABCD, closed, ['d.test.ts'])))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts finished/passed',
      'c.test.ts finished/none',
      'd.test.ts interrupted',
    ]);
  });

  test('a closing line a test printed does not end the run', () => {
    const child = '\n 4 pass\n 0 fail\nRan 4 tests across 4 files. [9.00ms]';
    const inner = ABCD.map((file) => pass(`inner/${file}`)).join('\n');
    // The summary alone, a whole run's output, and that before any file here had a result.
    for (const text of [
      `${pass('a.test.ts')}\n${child}`,
      `${pass('a.test.ts')}\n${inner}\n${child}`,
      `${inner}\n${child}`,
    ]) {
      expect(said(runOutcomes(parallel(ABCD, text)))).toEqual(
        ABCD.map((file) => `${file} unknown`),
      );
    }
    // Bun's own, of a process that stayed after it: skipped and crashed ones are counted as well.
    const whole = [
      '\na.test.ts:\n(pass) one [1ms]\n(skip) two\n(todo) three',
      '\nb.test.ts:\n(fail) one [1ms]',
      '\nc.test.ts:\n✗ c.test.ts (worker crashed: SIGSEGV)',
      '\n 1 pass\n 1 skip\n 1 todo\n 2 fail\nRan 5 tests across 4 files. [9.00ms]',
    ].join('\n');
    expect(said(runOutcomes(parallel(ABCD, whole)))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts finished/failed',
      'c.test.ts finished/failed',
      'd.test.ts finished/none',
    ]);
    // A run that ended by itself printed that line last, however little it printed of its tests.
    const quiet = `${pass('a.test.ts')}\n\n 9 pass\n 0 fail\nRan 9 tests across 4 files. [9.00ms]`;
    expect(said(runOutcomes({ ...parallel(ABCD, quiet), stopped: false }))).toEqual([
      'a.test.ts finished/passed',
      ...ABCD.slice(1).map((file) => `${file} finished/none`),
    ]);
  });

  test('of a file that crashed the closing line counts one, whatever it had printed', () => {
    // A file that passes one test and hangs in the next, and one that does not load, to the line.
    const text = [
      pass('a.test.ts'),
      '\nb.test.ts:\n# Unhandled error between tests',
      '\nd.test.ts:\n(pass) before [0.02ms]\n(fail) red [0.19ms]\n(skip) later',
      stop('d.test.ts'),
      '\n 1 pass\n 2 fail\n 1 error\nRan 3 tests across 4 files. [378.00ms]',
    ].join('\n');
    expect(said(runOutcomes(parallel(ABCD, text, ['d.test.ts'])))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts finished/failed',
      'c.test.ts finished/none',
      'd.test.ts interrupted/failed',
    ]);
  });

  test('a reporter that prints failures alone does not say which files had started', () => {
    // `onlyFailures` in `bunfig.toml`: the first had passed. One file red besides, or none.
    const cut = `${stop('c.test.ts')}\n${stop('d.test.ts')}`;
    const red = '\nb.test.ts:\n(fail) x [0.14ms]\n';
    for (const [text, b] of [
      [`${cut}\n\n 2 pass\n 2 fail\nRan 4 tests across 4 files. [389.00ms]`, 'unknown'],
      [`${red}${cut}`, 'finished/failed'],
    ] as const) {
      expect(said(runOutcomes(parallel(ABCD, text, ['c.test.ts', 'd.test.ts'])))).toEqual([
        'a.test.ts unknown',
        `b.test.ts ${b}`,
        'c.test.ts interrupted',
        'd.test.ts interrupted',
      ]);
    }
  });

  test('a file bun gave up for want of a worker never started, though the closing line counts it', () => {
    // To the line, as bun 1.5.0 answers when the workers it starts again are killed too.
    const text = [
      pass('a.test.ts'),
      stop('b.test.ts'),
      stop('c.test.ts'),
      'warn: test worker 1 exited during startup (SIGKILL), retrying',
      'error: test worker 1 exited during startup (SIGKILL) 2 times',
      '✗ d.test.ts (no live workers)',
      '✗ e.test.ts (worker process crashed before reporting results)',
      '\n 1 pass\n 4 fail\nRan 5 tests across 6 files. [421.00ms]',
    ].join('\n');
    const files = [...ABCD, 'e.test.ts', 'f.test.ts'];
    expect(said(runOutcomes(parallel(files, text, ['b.test.ts', 'c.test.ts'])))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts interrupted',
      'c.test.ts interrupted',
      'd.test.ts never_started',
      'e.test.ts unknown',
      'f.test.ts finished/none',
    ]);
  });

  test('a stop bun had no time to report leaves the printed files in doubt, never passed', () => {
    // Two workers were killed and one is named: the other held a file that may be printed already.
    const text = `${pass('a.test.ts')}\n\nb.test.ts:\n(fail) one [1ms]\n${stop('d.test.ts')}\n\nc.test.ts:\n✗ c.test.ts (worker cra`;
    expect(said(runOutcomes(parallel(ABCD, text, ['d.test.ts'])))).toEqual([
      'a.test.ts unknown',
      'b.test.ts unknown/failed',
      'c.test.ts unknown',
      'd.test.ts interrupted',
    ]);
    // Windows kills the coordinator with its workers: no stop is named at all.
    expect(said(runOutcomes(parallel(ABCD, pass('a.test.ts'))))).toEqual(
      ABCD.map((file) => `${file} unknown`),
    );
  });

  test('with no width stated nothing says how many files were running', () => {
    const text = `${pass('a.test.ts')}\n${pass('b.test.ts')}\n${stop('c.test.ts')}`;
    for (const flag of ['--parallel', '--parallel=auto']) {
      const command = ['bun', 'test', flag, ...ABCD];
      expect(isParallel(command)).toBe(true);
      expect(widthOfRun(command)).toBeUndefined();
      const run = { command, text, stopped: true, gateStops: ['c.test.ts'] };
      // The first stop named the file of a first worker, whatever their number.
      expect(said(runOutcomes(run))).toEqual(
        ABCD.map((file) => `${file} ${file === 'c.test.ts' ? 'interrupted' : 'unknown'}`),
      );
    }
    expect(isParallel(['bun', 'test', '--parallelism', ...ABCD])).toBe(false);
  });

  test('a worker that crashed on its own is that file’s failure', () => {
    const text = [stop('a.test.ts'), pass('b.test.ts'), stop('c.test.ts'), stop('d.test.ts')].join(
      '\n',
    );
    expect(said(runOutcomes(parallel(ABCD, text, ['c.test.ts', 'd.test.ts'])))[0]).toBe(
      'a.test.ts finished/failed',
    );
  });

  test('a run that never settled says nothing of its files', () => {
    const { command } = parallel(ABCD, '');
    expect(said(runOutcomes({ command, stopped: true }))).toEqual(
      ABCD.map((file) => `${file} unknown`),
    );
  });
});
