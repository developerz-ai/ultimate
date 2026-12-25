// `pageTimeout` is read with the framework's one duration grammar, the one `timeout`, `wait` and
// `retry` are read with. It had a grammar of its own that took one number and one unit, and
// answered 30 s for everything else without a word.

import { beforeEach, describe, expect, test } from 'bun:test';
import { MAX_TIMER_MS, structuredLogger } from '@ultimat3/core';
import { pageTimeoutMs, resetPageTimeoutWarnings } from './page-timeout';

const DEFAULT = 30_000;

const read = (pageTimeout: string | number | undefined, name = 'orders') => {
  const lines: Record<string, unknown>[] = [];
  const logger = structuredLogger({
    level: 'debug',
    writer: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  });
  return { ms: pageTimeoutMs({ name, pageTimeout }, DEFAULT, logger), lines };
};

beforeEach(() => resetPageTimeoutWarnings());

describe('unit · pageTimeout', () => {
  test.each([
    ['1m30s', 90_000],
    ['2 min', 120_000],
    ['1d', 86_400_000],
    ['PT45S', 45_000],
    // Read before this, and unchanged.
    ['15s', 15_000],
    ['2m', 120_000],
    ['1.5h', 5_400_000],
    ['250ms', 250],
    ['45', 45],
    [' 30s ', 30_000],
    [5_000, 5_000],
    [undefined, DEFAULT],
  ])('%p is %p ms, and nothing is said', (written, ms) => {
    expect(read(written)).toEqual({ ms, lines: [] });
  });

  test.each(['52w', '3000000000', 3_000_000_000, Number.MAX_SAFE_INTEGER])(
    '%p is longer than a timer holds: the longest one, never a timer that fires at once',
    (written) => {
      expect(read(written)).toEqual({ ms: MAX_TIMER_MS, lines: [] });
      expect(read(MAX_TIMER_MS).ms).toBe(MAX_TIMER_MS);
    },
  );

  test.each(['soon', '', '-5s', '10 parsecs', '1m30'])(
    '%p keeps the default on this major, and is said once',
    (written) => {
      const { ms, lines } = read(written);
      expect(ms).toBe(DEFAULT);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: 'warn', msg: 'scrape.page_timeout.unreadable' });
      expect(String(lines[0]?.['cause'])).toContain(`pageTimeout: ${JSON.stringify(written)}`);
      expect(String(lines[0]?.['cause'])).toContain('the next major');
      expect(String(lines[0]?.['fix'])).toContain("pageTimeout: '30s'");
      expect(read(written).lines).toEqual([]);
      expect(read(written, 'invoices').lines).toHaveLength(1);
    },
  );

  test('zero and a number that counts nothing are refused, as before', () => {
    for (const written of ['0s', '0', 0, Number.NaN]) {
      expect(() => read(written)).toThrow('pageTimeout');
    }
  });
});
