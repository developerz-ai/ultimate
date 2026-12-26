// The guard's record of the runs that failed before a deadline: bounded however many there were,
// and only a `bun test` run's `(fail)` lines are read as failing tests.

import { describe, expect, test } from 'bun:test';
import {
  FAILED_LINES,
  failedRunsTally,
  OUTPUT_TAIL_CHARS,
  testFailures,
} from './verify-failed-runs';

const BUN_TEST = ['bun', 'test', '--coverage'];

describe('failedRunsTally', () => {
  test('nothing added reads as absent', () => {
    expect(failedRunsTally().read()).toBeUndefined();
  });

  test('a thousand red slices keep a bounded tail, a whole count and every file once', () => {
    const tally = failedRunsTally();
    for (let slice = 0; slice < 1_000; slice += 1) {
      tally.add(BUN_TEST, `s${String(slice % 10)}.test.ts:\n(fail) slice ${String(slice)}`);
    }
    const read = tally.read();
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
      const tally = failedRunsTally();
      const filler = 'word '.repeat((OUTPUT_TAIL_CHARS - 40) / 5);
      tally.add(BUN_TEST, `sent ${secret}${filler}`);
      expect(tally.read()?.output).not.toContain('zzz');
      tally.add(BUN_TEST, `again ${secret}${filler}`);
      expect(tally.read()?.output).not.toContain('zzz');
    } finally {
      if (before === undefined) delete process.env['PROBE_API_TOKEN'];
      else process.env['PROBE_API_TOKEN'] = before;
    }
  });

  test("another program's `(fail)` is kept as output and never counted", () => {
    const tally = failedRunsTally();
    tally.add(['bunx', 'biome', 'check'], 'a.test.ts:\n(fail) check');
    expect(tally.read()).toEqual({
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
    tally.scan('\u001b[1mb.test.ts:\u001b[0m\n(pass) ok\n(fail) two\na.test.ts:\n  (fail) three');
    expect(tally.read()).toEqual({
      count: 3,
      lines: ['(fail) one', '(fail) two', '(fail) three'],
      files: ['a.test.ts', 'b.test.ts'],
    });
  });
});
