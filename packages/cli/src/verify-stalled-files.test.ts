// How far each file of a stopped `bun test` got, read from what bun 1.5.0 printed: every fixture here
// is its output to the line. A doubt is never read as a pass. `--parallel`: `verify-stalled-parallel.test.ts`.

import { describe, expect, test } from 'bun:test';
import { stalledRun } from './verify-stalled';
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

  test('the next file’s name with no empty line above: nothing behind it is anybody’s', () => {
    // A test's own text, or the header of `b` behind a line that `a` had not ended: the same bytes.
    const a = '\na.test.ts:\n(pass) one [1ms]\nbye';
    const rest = ['c.test.ts unknown', 'd.test.ts unknown'];
    expect(said(runOutcomes(serial(ABCD, `${a}\nb.test.ts:\n`)))).toEqual([
      'a.test.ts unknown',
      'b.test.ts unknown',
      ...rest,
    ]);
    // A failure above that name is `a`'s own, and one below it is one of the two's.
    const red = '(fail) two [2ms]';
    expect(said(runOutcomes(serial(ABCD, `${a}\n${red}\nbye\nb.test.ts:\n`)))[0]).toBe(
      'a.test.ts unknown/failed',
    );
    // Right below a line of bun's own, which has its end, it is no header.
    expect(said(runOutcomes(serial(ABCD, `${a}\n${red}\nb.test.ts:\n`)))[0]).toBe(
      'a.test.ts interrupted/failed',
    );
    expect(said(runOutcomes(serial(ABCD, `${a}\nb.test.ts:\n${red}`))).slice(0, 2)).toEqual([
      'a.test.ts unknown',
      'b.test.ts unknown',
    ]);
    // The next header in turn settles it, and no count of a summary does: that may be a child's.
    const settled = `${a}\nb.test.ts:\n${red}\n\nc.test.ts:\n`;
    expect(said(runOutcomes(serial(ABCD, settled)))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts finished/failed',
      'c.test.ts interrupted',
      'd.test.ts never_started',
    ]);
    const whole = `${a}\nb.test.ts:\n${red}\n\n 1 pass\n 1 fail\nRan 2 tests across 2 files. [9.00ms]`;
    for (const stopped of [true, false])
      expect(said(runOutcomes(serial(ABCD.slice(0, 2), whole, stopped)))).toEqual([
        'a.test.ts unknown',
        'b.test.ts unknown',
      ]);
  });

  test('a file’s name out of turn: from there on the run says nothing of any file', () => {
    // A test's own text, or a shuffled run that hangs in its second file: the output is the same.
    for (const own of ['\nd.test.ts:\n(fail) nested [1ms]', '\nd.test.ts:', 'bye\nd.test.ts:']) {
      const text = `${pass('a.test.ts')}\n\nb.test.ts:\n(pass) one [1ms]\n${own}\n`;
      expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
        // Its own result, and the next file in turn behind it: that holds in either reading.
        'a.test.ts finished/passed',
        'b.test.ts unknown',
        'c.test.ts unknown',
        'd.test.ts unknown',
      ]);
    }
    const shuffled = `${['c.test.ts', 'a.test.ts'].map(pass).join('\n')}\n\nd.test.ts:\n`;
    expect(said(runOutcomes(serial(ABCD, shuffled)))).toEqual(
      ABCD.map((file) => `${file} unknown`),
    );
  });

  test('a summary proves nothing: neither the end of the last file, nor that it still ran', () => {
    const child = 'Ran 4 tests across 4 files. [9.00ms]';
    // Not the run's own while a file is left that it printed no header of.
    expect(said(runOutcomes(serial(ABCD, `${pass('a.test.ts')}\n${child}`)))).toEqual([
      'a.test.ts interrupted',
      'b.test.ts never_started',
      'c.test.ts never_started',
      'd.test.ts never_started',
    ]);
    // Of the last file it is one or the other: the run's own, or one a test in it printed.
    const last = `${ABCD.map(pass).join('\n')}\n\n 4 pass\n 0 fail\n${child}`;
    expect(said(runOutcomes(serial(ABCD, last)))).toEqual([
      ...ABCD.slice(0, 3).map((file) => `${file} finished/passed`),
      'd.test.ts unknown',
    ]);
    // A process that ended by itself printed its own at the end.
    expect(said(runOutcomes(serial(ABCD, last, false)))[3]).toBe('d.test.ts finished/passed');
  });

  test('a reporter that prints failures alone does not say where the run was, or what had begun', () => {
    // `onlyFailures` in `bunfig.toml`, or an agent's shell. To the line: it prints a file's name when
    // a test in it fails, or writes a text, and none of a file that had passed before the hang.
    expect(said(runOutcomes(serial(ABCD, 'bun test v1.5.0 (9749a871a)\n')))).toEqual(
      ABCD.map((file) => `${file} unknown`),
    );
    const red = '\na.test.ts:\n(fail) one [1ms]\n';
    expect(said(runOutcomes(serial(ABCD, red)))).toEqual([
      'a.test.ts unknown/failed',
      ...ABCD.slice(1).map((file) => `${file} unknown`),
    ]);
    const text = `${red}\nb.test.ts:\ntext of it\n\nc.test.ts:\ntext of it\n`;
    expect(said(runOutcomes(serial(ABCD, text)))).toEqual([
      'a.test.ts finished/failed',
      ...ABCD.slice(1).map((file) => `${file} unknown`),
    ]);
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

  test('a process that ended by itself with no summary does not say how its last file ended', () => {
    const text = `${pass('a.test.ts')}\n\nb.test.ts:\n(pass) one [1ms]`;
    expect(said(runOutcomes(serial(ABCD, text, false))).slice(0, 3)).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts unknown',
      'c.test.ts never_started',
    ]);
  });

  test('a run started in a folder of the step has its files there', () => {
    const run = {
      ...serial(['a.test.ts', '../b.test.ts'], `${pass('a.test.ts')}\n\n../b.test.ts:`),
    };
    expect(
      said(fileOutcomes(['a.test.ts', 'b.test.ts', 'sub/a.test.ts'], [{ ...run, dir: 'sub' }])),
    ).toEqual([
      'a.test.ts never_started',
      'b.test.ts interrupted',
      'sub/a.test.ts finished/passed',
    ]);
  });
});

test('reading a stopped run takes time by its length alone', () => {
  // Each took minutes: a line was read again from every mark in it, a list of crashes for every file,
  // and every batch's argv for every file of the suite.
  const line = 'text (fail) example '.repeat(100_000);
  expect(said(runOutcomes(serial(ABCD, `${pass('a.test.ts')}\n${line}`)))[0]).toBe(
    'a.test.ts interrupted',
  );
  const files = Array.from({ length: 20_000 }, (_, at) => `f${String(at)}.test.ts`);
  const crashes = files.map((file) => `\n${file}:\n✗ ${file} (worker crashed: SIGSEGV)`).join('\n');
  expect(countFiles(runOutcomes(parallel(files, crashes, files.slice(0, 2)))).total).toBe(20_000);
  const batches = Array.from({ length: 2_000 }, (_, at) =>
    serial(files.slice(at * 10, at * 10 + 10), '', false),
  );
  expect(countFiles(fileOutcomes(files, batches)).unknown).toBe(20_000);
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
      expect(said(fileOutcomes([], runs))).toEqual(['b.test.ts unknown/failed']);
  });

  test('nor does one that was handed a path and a filter: the filter may have picked any file', () => {
    const text = `${pass('a.test.ts')}\n\nb.live.test.ts:\n(pass) one [1ms]\n`;
    const command = ['bun', 'test', './a.test.ts', '.live.test.'];
    const suite = ['a.test.ts', 'b.live.test.ts', 'c.live.test.ts'];
    expect(said(fileOutcomes(suite, [{ command, text, stopped: true }]))).toEqual(
      suite.map((file) => `${file} unknown`),
    );
    expect(stalledRun({ command, output: text })?.stuck).toEqual(['b.live.test.ts']);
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
