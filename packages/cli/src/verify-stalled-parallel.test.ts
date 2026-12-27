// How far each file of a stopped `bun test --parallel` got, read from what bun 1.5.0 printed: every
// fixture here is its output to the line. A doubt is never read as a pass.

import { describe, expect, test } from 'bun:test';
import { fileOutcomes, isParallel, runOutcomes, widthOfRun } from './verify-stalled-files';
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
    expect(said(runOutcomes(parallel(files, text, stops)))).toEqual([
      'a.test.ts interrupted',
      // Held by a worker as it was killed: by a first one, or by its replacement.
      'c.test.ts unknown',
      'd.test.ts unknown',
      'late.test.ts interrupted',
    ]);
  });

  test('of more stops than workers, a file nothing was printed of is not told apart', () => {
    // One of the two was on the other first worker, and the order of the stops does not say which.
    const text = [stop('a.test.ts'), stop('b.test.ts'), stop('c.test.ts')];
    const stops = ['a.test.ts', 'b.test.ts', 'c.test.ts'];
    expect(said(runOutcomes(parallel(ABCD, text.join('\n'), stops)))).toEqual([
      'a.test.ts interrupted',
      'b.test.ts unknown',
      'c.test.ts unknown',
      'd.test.ts unknown',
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

  test('with each first worker named, one that bun says nothing of was a replacement', () => {
    // To the line, but for the names: six were killed, and five files and no more were told.
    const files = [...ABCD, 'e.test.ts'];
    const [a = '', c = '', d = ''] = ['a.test.ts', 'c.test.ts', 'd.test.ts'];
    const text = [pass(a), pass(c), pass(d), stop(c), stop(d), stop('e.test.ts')].join('\n');
    const run = { ...parallel(files, text, [c, d, 'e.test.ts']), unnamedStops: 1 };
    expect(said(runOutcomes(run))).toEqual([
      'a.test.ts finished/passed',
      'b.test.ts unknown',
      'c.test.ts interrupted',
      'd.test.ts interrupted',
      'e.test.ts unknown',
    ]);
    // Of three workers one of the first may be the one, and it may have held `a`.
    const wider = { ...parallel(files, text, [c, d, 'e.test.ts'], 3), unnamedStops: 1 };
    expect(said(runOutcomes(wider))[0]).toBe('a.test.ts unknown');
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
      'e.test.ts unknown',
      'f.test.ts unknown',
      'g.test.ts unknown',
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
        'b.test.ts unknown',
        'c.test.ts interrupted',
        'd.test.ts interrupted',
      ]);
    }
  });

  test('each worker that was stopped named its file, so the others printed had finished', () => {
    // To the line: a worker with no file left to take ends by itself, and one was there to stop.
    const cut = `${pass('a.test.ts')}\n${pass('b.test.ts')}\n${stop('d.test.ts')}`;
    const closed = `${cut}\n\n 2 pass\n 1 fail\nRan 3 tests across 4 files. [3.06s]`;
    for (const text of [cut, closed])
      expect(said(runOutcomes(parallel(ABCD, text, ['d.test.ts'])))).toEqual([
        'a.test.ts finished/passed',
        'b.test.ts finished/passed',
        // No test in it, or never begun: bun prints no name of either, and its count proves nothing.
        'c.test.ts unknown',
        'd.test.ts interrupted',
      ]);
  });

  test('a summary proves nothing, whatever it counts: a test can print a run’s', () => {
    const child = '\n 1 pass\n 0 fail\nRan 1 test across 2 files. [9.00ms]';
    for (const text of [`${pass('a.test.ts')}\n${child}`, child])
      expect(said(runOutcomes(parallel(ABCD.slice(0, 2), text)))).toEqual([
        'a.test.ts unknown',
        'b.test.ts unknown',
      ]);
    // A run that ended by itself says which files had a result, and nothing of the rest.
    const run = parallel(ABCD, `${pass('a.test.ts')}\n${child}`);
    expect(said(runOutcomes({ ...run, stopped: false }))).toEqual([
      'a.test.ts finished/passed',
      ...ABCD.slice(1).map((file) => `${file} unknown`),
    ]);
    // Cut off before it, the file it was in is none of them.
    const died = { ...parallel(ABCD, pass('a.test.ts')), stopped: false };
    expect(said(runOutcomes(died))[0]).toBe('a.test.ts unknown');
  });

  test('a reporter that prints failures alone does not say which files had started', () => {
    // `onlyFailures` in `bunfig.toml`: the first had passed.
    const text = `\nb.test.ts:\n(fail) x [0.14ms]\n${stop('c.test.ts')}\n${stop('d.test.ts')}`;
    expect(said(runOutcomes(parallel(ABCD, text, ['c.test.ts', 'd.test.ts'])))).toEqual([
      'a.test.ts unknown',
      'b.test.ts finished/failed',
      'c.test.ts interrupted',
      'd.test.ts interrupted',
    ]);
    // Of one that wrote a text it prints the name and that text, and no result.
    const wrote = text.replace('(fail) x [0.14ms]', 'text of it');
    expect(said(runOutcomes(parallel(ABCD, wrote, ['c.test.ts', 'd.test.ts'])))[1]).toBe(
      'b.test.ts unknown',
    );
  });

  test('a file bun gave up has no verdict, whatever it had printed', () => {
    // To the line, as bun 1.5.0 answers when the workers it starts again are killed too.
    const text = [
      pass('a.test.ts'),
      pass('e.test.ts'),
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
      'd.test.ts unknown',
      'e.test.ts unknown',
      'f.test.ts unknown',
    ]);
  });

  test('a stop bun had no time to report leaves the printed files in doubt, never passed', () => {
    // Two workers were killed and one is named: the other held a file that may be printed already.
    const text = `${pass('a.test.ts')}\n\nb.test.ts:\n(fail) one [1ms]\n${stop('d.test.ts')}\n\nc.test.ts:\n✗ c.test.ts (worker cra`;
    const named = parallel(ABCD, text, ['d.test.ts']);
    expect(said(runOutcomes({ ...named, unnamedStops: 1 }))).toEqual([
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

  test('with no width stated a stop names a replacement’s file as well as a first worker’s', () => {
    const text = `${pass('a.test.ts')}\n${stop('c.test.ts')}\n${stop('d.test.ts')}`;
    for (const flag of ['--parallel', '--parallel=auto']) {
      const command = ['bun', 'test', flag, ...ABCD];
      expect(isParallel(command)).toBe(true);
      expect(widthOfRun(command)).toBeUndefined();
      const run = { command, text, stopped: true, gateStops: ['c.test.ts', 'd.test.ts'] };
      expect(said(runOutcomes(run))).toEqual([
        'a.test.ts finished/passed',
        'b.test.ts unknown',
        // The first stop is a first worker's, whatever their number.
        'c.test.ts interrupted',
        'd.test.ts unknown',
      ]);
    }
    expect(isParallel(['bun', 'test', '--parallelism', ...ABCD])).toBe(false);
  });

  test('a run handed a filter says which files its workers held, and nothing of the others', () => {
    const text = `${pass('b.live.test.ts')}\n${stop('a.live.test.ts')}\n${pass('c.live.test.ts')}`;
    const run = {
      command: ['bun', 'test', '--parallel=2', '.live.test.'],
      text,
      stopped: true,
      gateStops: ['a.live.test.ts'],
    };
    expect(said(runOutcomes(run))).toEqual(['a.live.test.ts interrupted']);
    expect(said(fileOutcomes(['a.live.test.ts', 'b.live.test.ts'], [run]))).toEqual([
      'a.live.test.ts interrupted',
      'b.live.test.ts unknown',
    ]);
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
