// What is kept of the runs that failed before a stop: bounded however many there were, and only a
// `bun test` run's `(fail)` lines are read as failing tests.

import { describe, expect, test } from 'bun:test';
import { FAILED_LINES, failedRuns, OUTPUT_TAIL_CHARS, testFailures } from './verify-failed-runs';

const red = (stderr: string, command = ['bun', 'test', '--coverage']) => ({
  command,
  dir: '',
  result: { command, code: 1, ok: false, stdout: '', stderr, durationMs: 1 },
});

describe('failedRuns', () => {
  test('of no run reads as absent', () => {
    expect(failedRuns([])).toBeUndefined();
  });

  test('a thousand red slices keep a bounded tail, a whole count and every file once', () => {
    const read = failedRuns(
      Array.from({ length: 1_000 }, (_, slice) =>
        red(`s${String(slice % 10)}.test.ts:\n(fail) slice ${String(slice)}`),
      ),
    );
    expect(read?.count).toBe(1_000);
    expect(read?.lines).toHaveLength(FAILED_LINES);
    expect(read?.lines[0]).toBe('(fail) slice 0');
    expect(read?.files).toEqual(Array.from({ length: 10 }, (_, i) => `s${String(i)}.test.ts`));
    expect(read?.output.length).toBe(OUTPUT_TAIL_CHARS + 1);
    expect(read?.output).toStartWith('…');
    expect(read?.output).toEndWith('(fail) slice 999');
  });

  // Cut first, the tail began inside the value, and what was left of it matched nothing.
  test('a credential the cut goes through is gone from the tail, not halved', () => {
    const secret = `tok_${'z'.repeat(60)}`;
    const before = process.env['PROBE_API_TOKEN'];
    process.env['PROBE_API_TOKEN'] = secret;
    try {
      const filler = 'word '.repeat((OUTPUT_TAIL_CHARS - 40) / 5);
      const runs = [red(`sent ${secret}${filler}`), red(`again ${secret}${filler}`)];
      expect(failedRuns(runs.slice(0, 1))?.output).not.toContain('zzz');
      expect(failedRuns(runs)?.output).not.toContain('zzz');
    } finally {
      if (before === undefined) delete process.env['PROBE_API_TOKEN'];
      else process.env['PROBE_API_TOKEN'] = before;
    }
  });

  test('a `(fail)` that a test logs is none, and one behind text with no newline is', () => {
    const { result, ...run } = red('\na.test.ts:\ndangling(fail) two [5000.00ms]', ['bun', 'test']);
    const stdout = '\nz.test.ts:\n(fail) nested [1.00ms]\n';
    expect(failedRuns([{ ...run, result: { ...result, stdout } }])).toMatchObject({
      count: 1,
      lines: ['dangling(fail) two [5000.00ms]'],
      files: ['a.test.ts'],
    });
  });

  test("another program's `(fail)` is kept as output and never counted", () => {
    expect(failedRuns([red('a.test.ts:\n(fail) check', ['bunx', 'biome', 'check'])])).toEqual({
      count: 0,
      lines: [],
      files: [],
      output: 'a.test.ts:\n(fail) check',
    });
  });
});

describe('testFailures', () => {
  test('continues from a tally, under the file header each failure was printed below', () => {
    const tally = testFailures({ count: 1, lines: ['(fail) one'], files: ['a.test.ts'] });
    tally.scan('\u001b[1mb.test.ts:\u001b[0m\n(pass) ok\n(fail) two\n\na.test.ts:\n  (fail) three');
    expect(tally.read()).toEqual({
      count: 3,
      lines: ['(fail) one', '(fail) two', '(fail) three'],
      files: ['a.test.ts', 'b.test.ts'],
    });
  });
});
