// `realClock()`: the engine's `Date` for one scope, closed by `using`, by the test's end or by
// the last of several nested scopes — never left running for the next test.

import { describe, expect, test } from 'bun:test';
import { frozenNow, RealDateConstructor } from './determinism';
import { realClock } from './real-clock';

/** Which constructor `Date` is — never the wall clock against a tolerance, which a clock step moves. */
const isReal = (): boolean => globalThis.Date === RealDateConstructor;

describe('realClock()', () => {
  test('unfreezes Date for its scope, and the frozen constructor is back after it', () => {
    const frozen = globalThis.Date;
    expect(frozen).not.toBe(RealDateConstructor);
    expect(Date.now()).toBe(frozenNow().getTime());
    {
      using _real = realClock();
      expect(isReal()).toBe(true);
      // `instanceof Date` is the real constructor's question again, and still true of a Date.
      expect(new Date(0) instanceof Date).toBe(true);
    }
    expect(globalThis.Date).toBe(frozen);
    expect(Date.now()).toBe(frozenNow().getTime());
  });

  test('one left open is closed with its test: the next test starts on the frozen clock', () => {
    realClock();
    expect(isReal()).toBe(true);
  });

  test('…which this test reads', () => {
    expect(isReal()).toBe(false);
    expect(Date.now()).toBe(frozenNow().getTime());
  });

  test('a nested scope closes to the outer one, and a second dispose changes nothing', () => {
    const frozen = globalThis.Date;
    const outer = realClock();
    const inner = realClock();
    inner[Symbol.dispose]();
    expect(isReal()).toBe(true);
    outer[Symbol.dispose]();
    inner[Symbol.dispose]();
    expect(globalThis.Date).toBe(frozen);
    // The count the duplicate would have driven negative: a fresh scope still opens AND closes.
    const again = realClock();
    expect(isReal()).toBe(true);
    again[Symbol.dispose]();
    expect(globalThis.Date).toBe(frozen);
  });
});
