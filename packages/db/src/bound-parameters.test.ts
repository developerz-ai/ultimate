// The one encoder `sendOn` runs over a statement's values before `Bun.SQL` sees them.

import { describe, expect, test } from 'bun:test';
import { encodeBoundParameters, refuseUnsendable } from './bound-parameters';

describe('unit · encodeBoundParameters', () => {
  test('a statement with nothing to encode is handed through by identity', () => {
    const values = ['ada', 3, null, true, 7n, new Uint8Array([1])];
    expect(encodeBoundParameters(values)).toBe(values);
  });

  // On an UNNAMED statement (`prepare: false`) `Bun.SQL` has no described type to go by, and sent
  // a `Date` as `Date.prototype.toString()` — a local-zone string Postgres refuses.
  test('a Date becomes its ISO-8601 instant', () => {
    expect(encodeBoundParameters(['a', new Date(Date.UTC(2026, 0, 1))])).toEqual([
      'a',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  test('an array is still the Postgres array literal', () => {
    expect(encodeBoundParameters([['a', 'b'], 1])).toEqual(['{a,b}', 1]);
  });

  // `toISOString()` on one is a bare `RangeError`, which the funnel then reported as a database
  // nobody could reach.
  test('an Invalid Date is refused with a code, never thrown as a RangeError', () => {
    let thrown: { code?: string; cause?: string } | undefined;
    try {
      encodeBoundParameters(['a', new Date(Number.NaN)]);
      expect.unreachable('an Invalid Date was encoded');
    } catch (error) {
      thrown = error as typeof thrown;
    }
    expect(thrown?.code).toBe('X_INVARIANT');
    expect(thrown?.cause).toContain('parameter $2');
  });

  // Two lists that each fit are counted together here alone. The driver's own refusal has no
  // SQLSTATE, so it was read as a database nobody could reach.
  test.each([['the pool', encodeBoundParameters] as const, ['PGlite', refuseUnsendable] as const])(
    'more values than one statement takes are refused with a code: %s',
    (_, send) => {
      const most = Array.from({ length: 65_535 }, (_, at) => at);
      send(most);
      expect(() => send([...most, 1])).toThrow(expect.objectContaining({ code: 'X_INVARIANT' }));
    },
  );
});
