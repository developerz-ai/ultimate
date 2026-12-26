// How far each file of a stopped `bun test` got, read from what bun 1.5.0 printed: every fixture here
// is its output to the line. A doubt is never read as a pass. `--parallel`: `verify-stalled-parallel.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { TestRunOutput } from './verify-stalled-files';
import { fileOutcomes, runOutcomes } from './verify-stalled-files';
import { ABCD, parallel, pass, said, serial } from './verify-stalled-files-fixture';
import { countFiles } from './verify-stalled-progress';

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
    // Right under a line of the test, and out of turn: the file before it has printed no header.
    const own = '\na.test.ts:\n(pass) one [1ms]\nc.test.ts:\n';
    expect(said(runOutcomes(serial(ABCD, own)))).toEqual([
      'a.test.ts interrupted',
      'b.test.ts never_started',
      'c.test.ts never_started',
      'd.test.ts never_started',
    ]);
    // Nor does it take the lines of the file it names, once that one runs.
    const later = '\na.test.ts:\nb.test.ts:\n(fail) one [1ms]\n\nb.test.ts:\n(pass) one [1ms]\n';
    expect(said(runOutcomes(serial(ABCD, `${later}\nc.test.ts:`))).slice(0, 3)).toEqual([
      'a.test.ts finished/failed',
      'b.test.ts finished/passed',
      'c.test.ts interrupted',
    ]);
  });

  test('the next file’s name with no empty line above: which of the two was running is not said', () => {
    // A test's own text, or the header of `b` behind a line that `a` had not ended: the same bytes.
    const a = '\na.test.ts:\n(pass) one [1ms]\nbye';
    const rest = ['c.test.ts never_started', 'd.test.ts never_started'];
    expect(said(runOutcomes(serial(ABCD, `${a}\nb.test.ts:\n`)))).toEqual([
      'a.test.ts unknown',
      'b.test.ts unknown',
      ...rest,
    ]);
    // A failure above that name is `a`'s own, and one below it is one of the two's.
    const red = '(fail) two [2ms]';
    expect(said(runOutcomes(serial(ABCD, `${a}\n${red}\nb.test.ts:\n`)))[0]).toBe(
      'a.test.ts unknown/failed',
    );
    expect(said(runOutcomes(serial(ABCD, `${a}\nb.test.ts:\n${red}`))).slice(0, 2)).toEqual([
      'a.test.ts unknown',
      'b.test.ts unknown',
    ]);
    // In a shuffled run it is no less of a doubt.
    const shuffled = `${['d.test.ts', 'c.test.ts'].map(pass).join('\n')}\nbye\na.test.ts:\n`;
    expect(said(runOutcomes(serial(ABCD, shuffled)))).toEqual([
      'a.test.ts unknown',
      'b.test.ts never_started',
      'c.test.ts unknown',
      'd.test.ts finished/passed',
    ]);
    // Bun's own closing line counts it: it was the header.
    const whole = `${a}\nb.test.ts:\n${red}\n\n 1 pass\n 1 fail\nRan 2 tests across 2 files. [9.00ms]`;
    for (const stopped of [true, false])
      expect(said(runOutcomes(serial(ABCD.slice(0, 2), whole, stopped)))).toEqual([
        'a.test.ts finished/passed',
        'b.test.ts finished/failed',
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

test('reading a stopped run takes time by its length alone', () => {
  // Each took minutes: a line was read again from every mark in it, a list of crashes for every file,
  // and every batch's argv for every file of the suite.
  const line = 'text (fail) example '.repeat(100_000);
  expect(said(runOutcomes(serial(ABCD, `\na.test.ts:\n${line}`)))[0]).toBe('a.test.ts interrupted');
  const files = Array.from({ length: 20_000 }, (_, at) => `f${String(at)}.test.ts`);
  const crashes = files.map((file) => `\n${file}:\n✗ ${file} (worker crashed: SIGSEGV)`).join('\n');
  expect(countFiles(runOutcomes(parallel(files, crashes, files.slice(0, 2)))).total).toBe(20_000);
  const batches = Array.from({ length: 2_000 }, (_, at) =>
    serial(files.slice(at * 10, at * 10 + 10), '', false),
  );
  expect(countFiles(fileOutcomes(files, batches)).neverStarted).toBe(20_000);
}, 20_000);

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

  test('a failure that a stop cut short stays one, whatever a later run says of that file', () => {
    const cut = serial(['b.test.ts'], '\nb.test.ts:\n(fail) loads [5000.12ms]');
    const green = serial(
      ['b.test.ts'],
      `${pass('b.test.ts')}\n\n 1 pass\nRan 1 test across 1 file. [2ms]`,
      false,
    );
    for (const runs of [
      [cut, green],
      [green, cut],
    ])
      expect(said(fileOutcomes([], runs))).toEqual(['b.test.ts interrupted/failed']);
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
