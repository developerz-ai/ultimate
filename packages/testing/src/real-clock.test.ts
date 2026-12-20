// `realClock()`: the engine's `Date` for one scope, closed by `using`, by the test's end or by
// the last of several nested scopes — never left running for the next test.

import { describe, expect, test } from 'bun:test';
import { frozenNow } from './determinism';
import { realClock } from './real-clock';

/** The wall clock as the engine keeps it, read without `Date`: the frozen one cannot answer this. */
const wallMs = (): number => performance.timeOrigin + performance.now();

describe('realClock()', () => {
  test('unfreezes Date for its scope, and the frozen instant is back after it', () => {
    const frozen = Date.now();
    expect(frozen).toBe(frozenNow().getTime());
    {
      using _real = realClock();
      expect(Math.abs(Date.now() - wallMs())).toBeLessThan(1_000);
      expect(Math.abs(Date.parse(new Date().toISOString()) - wallMs())).toBeLessThan(1_000);
      // `instanceof Date` is the real constructor's question again, and still true of a Date.
      expect(new Date(0) instanceof Date).toBe(true);
    }
    expect(Date.now()).toBe(frozen);
  });

  test('one left open is closed with its test: the next test starts on the frozen clock', () => {
    realClock();
    expect(Math.abs(Date.now() - wallMs())).toBeLessThan(1_000);
  });

  test('…which this test reads', () => {
    expect(Date.now()).toBe(frozenNow().getTime());
  });

  test('a nested scope closes to the outer one, and a second dispose changes nothing', () => {
    const outer = realClock();
    const inner = realClock();
    inner[Symbol.dispose]();
    expect(Math.abs(Date.now() - wallMs())).toBeLessThan(1_000);
    outer[Symbol.dispose]();
    inner[Symbol.dispose]();
    expect(Date.now()).toBe(frozenNow().getTime());
  });
});
