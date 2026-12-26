// How far each file of a stopped `bun test` got, read from what bun 1.5.0 printed: every fixture here
// is its output to the line, under `--parallel` and without it. A doubt is never read as a pass.

import { describe, expect, test } from 'bun:test';
import type { FileOutcome, TestRunOutput } from './verify-stalled-files';
import { fileOutcomes, runOutcomes } from './verify-stalled-files';

/** `path status[/verdict]`, one a line: what a table of outcomes reads like. */
const said = (files: readonly FileOutcome[]): readonly string[] =>
  files.map(({ path, status, verdict }) =>
    verdict === undefined ? `${path} ${status}` : `${path} ${status}/${verdict}`,
  );

const serial = (files: readonly string[], text: string, stopped = true): TestRunOutput => ({
  command: ['bun', 'test', '--timeout=60000', ...files.map((file) => `./${file}`)],
  text,
  stopped,
});

const parallel = (
  files: readonly string[],
  text: string,
  gateStops: readonly string[] = [],
  width = 2,
): TestRunOutput => ({
  command: ['bun', 'test', `--parallel=${String(width)}`, '--update-timings', ...files],
  text,
  stopped: true,
  gateStops,
});

const stop = (file: string): string => `\n${file}:\n✗ ${file} (worker crashed: SIGKILL)`;
const pass = (file: string): string => `\n${file}:\n(pass) one [0.04ms]`;

const ABCD = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'];

describe('a serial run', () => {
  test('each file before the last header finished, the last was cut, the rest never started', () => {
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => `src/${name}.test.ts`);
    const text = [
      '\nsrc/a.test.ts:\n(pass) one [0.04ms]\n(skip) two',
      '\nsrc/b.test.ts:\n(skip) one\n(todo) two',
      // No test in it: bun prints its header all the same.
      '\nsrc/c.test.ts:',
      '\nsrc/d.test.ts:\n(pass) one [0.02ms]\n(fail) two [2.06ms]',
      '\nsrc/e.test.ts:\n\n# Unhandled error between tests\n-------------------------------',
      '\nsrc/f.test.ts:\n(pass) one [0.02ms]\n',
    ].join('\n');
    expect(said(runOutcomes(serial(files, text)))).toEqual([
      'src/a.test.ts finished/passed',
      'src/b.test.ts finished/skipped',
      'src/c.test.ts finished/none',
      'src/d.test.ts finished/failed',
      'src/e.test.ts finished/failed',
      'src/f.test.ts interrupted',
      'src/g.test.ts never_started',
      'src/h.test.ts never_started',
    ]);
  });

  test('under GitHub Actions, and coloured, the same', () => {
    const grouped = ABCD.slice(0, 3)
      .map((file) => `\n::group::${file}:\n(pass) one [0.04ms]\n\n::endgroup::`)
      .join('\n');
    const read = ['a.test.ts finished/passed', 'b.test.ts finished/passed'];
    expect(said(runOutcomes(serial(ABCD, grouped)))).toEqual([
      ...read,
      'c.test.ts interrupted',
      'd.test.ts never_started',
    ]);
    const esc = '\u001b';
    const coloured = `\na.test.ts:\n${esc}[0m${esc}[31m✗${esc}[0m ${esc}[0m${esc}[1mone${esc}[0m [1.00ms]\n\nb.test.ts:\n`;
    expect(said(runOutcomes(serial(ABCD, coloured)))[0]).toBe('a.test.ts finished/failed');
  });

  test('a test that failed before the hang stays failed, in a file that did not finish', () => {
    const text = '\na.test.ts:\n(pass) one [1ms]\n\nb.test.ts:\n(fail) loads [5000.12ms]';
    expect(said(runOutcomes(serial(ABCD, text))).slice(0, 2)).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts interrupted/failed',
    ]);
  });

  test('another file’s name in a test’s own output starts nothing', () => {
    // Right under a line of the test.
    for (const own of ['c.test.ts:', 'b.test.ts:']) {
      const text = `\na.test.ts:\n(pass) one [1ms]\n${own}\n`;
      expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
        'a.test.ts interrupted',
        'b.test.ts never_started',
        'c.test.ts never_started',
        'd.test.ts never_started',
      ]);
    }
    // Nor does it take the lines of the file it names, once that one runs.
    const later = '\na.test.ts:\nb.test.ts:\n(fail) one [1ms]\n\nb.test.ts:\n(pass) one [1ms]\n';
    expect(said(runOutcomes(serial(ABCD, `${later}\nc.test.ts:`))).slice(0, 3)).toEqual([
      'a.test.ts finished/failed',
      'b.test.ts finished/passed',
      'c.test.ts interrupted',
    ]);
  });

  test('a name set apart as a header is, out of turn: that file is in doubt', () => {
    // A test's own text, or a shuffled run that hangs in its second file: the output is the same.
    for (const own of ['\nd.test.ts:\n(pass) nested [1ms]', '\nd.test.ts:']) {
      const text = `\na.test.ts:\n(pass) one [1ms]\n${own}\n`;
      expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
        'a.test.ts interrupted',
        'b.test.ts never_started',
        'c.test.ts never_started',
        'd.test.ts unknown',
      ]);
    }
  });

  test('a closing line a test printed does not end the run', () => {
    const text = '\na.test.ts:\n 1 pass\n 0 fail\nRan 1 test across 1 file. [9.00ms]';
    expect(said(runOutcomes(serial(ABCD, text)))[0]).toBe('a.test.ts interrupted');
    // Nor one that counts as many files as this run has, or more.
    for (const files of [4, 9]) {
      const child = `Ran 4 tests across ${String(files)} files. [9.00ms]`;
      expect(said(runOutcomes(serial(ABCD, `\na.test.ts:\n 4 pass\n 0 fail\n${child}`)))).toEqual([
        'a.test.ts interrupted',
        'b.test.ts never_started',
        'c.test.ts never_started',
        'd.test.ts never_started',
      ]);
      // In the last file, each header is there: it counts other tests than the run printed.
      const last = `${ABCD.slice(0, 3).map(pass).join('\n')}\n\nd.test.ts:\n${child}`;
      expect(said(runOutcomes(serial(ABCD, last)))[3]).toBe('d.test.ts interrupted');
    }
    // Bun's own counts every file: they all finished, and the process stayed.
    const whole = `${ABCD.map(pass).join('\n')}\n\n 4 pass\n 0 fail\nRan 4 tests across 4 files. [9.00ms]`;
    expect(said(runOutcomes(serial(ABCD, whole)))).toEqual(
      ABCD.map((file) => `${file} finished/passed`),
    );
  });

  test('a run that printed no file at all does not say that none had started', () => {
    // `onlyFailures` in `bunfig.toml`: two files had passed and the third hung, to the line.
    expect(said(runOutcomes(serial(ABCD, 'bun test v1.5.0 (9749a871a)\n')))).toEqual(
      ABCD.map((file) => `${file} unknown`),
    );
  });

  test('output cut in the middle of a line claims nothing for it', () => {
    const cuts = ['\n(pass) tw', '\n\nb.te', '\n\nb.test.ts', '\n(fai'];
    for (const cut of cuts) {
      const text = `\na.test.ts:\n(pass) one [1ms]${cut}`;
      expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
        'a.test.ts interrupted',
        'b.test.ts never_started',
        'c.test.ts never_started',
        'd.test.ts never_started',
      ]);
    }
  });

  test('text a test wrote with no newline hides neither a failure nor the next file', () => {
    // As bun prints them: the mark right behind the text, and a header with no empty line above.
    const text =
      '\na.test.ts:\ndangling(pass) one [23.24ms]\ndangling(fail) two [5000.00ms]\nbye\nb.test.ts:\n(pass) one [1ms]\n\nc.test.ts:\n';
    expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
      'a.test.ts finished/failed',
      'b.test.ts finished/passed',
      'c.test.ts interrupted',
      'd.test.ts never_started',
    ]);
    // A test named after such a line is not one.
    for (const [line, verdict] of [
      ["(pass) reads '(fail) adds [1.00ms]' [0.10ms]", 'passed'],
      ['(skip) reads (fail) adds [1.00ms]', 'skipped'],
    ]) {
      const named = `\na.test.ts:\n${line ?? ''}\n\nb.test.ts:`;
      expect(said(runOutcomes(serial(ABCD, named)))[0]).toBe(`a.test.ts finished/${verdict ?? ''}`);
    }
  });

  test('a shuffled order is followed as printed', () => {
    const text = `${['c.test.ts', 'a.test.ts'].map(pass).join('\n')}\n\nd.test.ts:\n`;
    expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts never_started',
      'c.test.ts finished/passed',
      'd.test.ts interrupted',
    ]);
  });

  test('a reporter that prints failures alone does not say where the run was', () => {
    const text = '\nc.test.ts:\n(fail) one [1ms]\n';
    expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
      'a.test.ts unknown',
      'b.test.ts unknown',
      'c.test.ts finished/failed',
      'd.test.ts unknown',
    ]);
  });

  test('a process that ended by itself with no closing line died in its last file', () => {
    const text = `${pass('a.test.ts')}\n\nb.test.ts:\n(pass) one [1ms]`;
    expect(said(runOutcomes(serial(ABCD, text, false))).slice(0, 3)).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts finished/failed',
      'c.test.ts never_started',
    ]);
  });
});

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

describe('fileOutcomes', () => {
  test('a file that failed in one run stays failed, whatever a later one says of it', () => {
    const ended = (text: string): TestRunOutput => serial(['a.test.ts'], text, false);
    const red = ended('\na.test.ts:\n(fail) one [1ms]\n\n 1 fail\nRan 1 test across 1 file. [2ms]');
    const green = ended(`${pass('a.test.ts')}\n\n 1 pass\nRan 1 test across 1 file. [2ms]`);
    const cut = serial(['b.test.ts', 'a.test.ts'], '\nb.test.ts:\n');
    for (const runs of [
      [red, green],
      [green, red],
      [red, cut],
    ]) {
      expect(said(fileOutcomes(['a.test.ts'], runs))[0]).toBe('a.test.ts finished/failed');
    }
  });

  test('a run that was handed a filter may have been in any file it was not told of', () => {
    const filtered = { command: ['bun', 'test', '.live.test.'], text: '', stopped: true };
    const listed = serial(['a.test.ts'], pass('a.test.ts'), false);
    expect(said(fileOutcomes(ABCD.slice(0, 2), [filtered]))).toEqual([
      'a.test.ts unknown',
      'b.test.ts unknown',
    ]);
    expect(said(fileOutcomes(ABCD.slice(0, 2), [listed, filtered]))[1]).toBe('b.test.ts unknown');
  });

  test('is every file of the step once: a batch not started yet is in it too', () => {
    const done = {
      ...parallel(['./a.test.ts'], `${pass('a.test.ts')}\n\nRan 1 test across 1 file. [1.00ms]`),
      stopped: false,
    };
    const files = fileOutcomes(
      ['c.test.ts', 'a.test.ts', 'b.test.ts'],
      [done, serial(['b.test.ts'], '\nb.test.ts:')],
    );
    expect(said(files)).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts interrupted',
      'c.test.ts never_started',
    ]);
  });
});
