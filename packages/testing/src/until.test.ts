// `until` waits for a condition and not for a guessed number of ticks, with a bound, under a frozen
// clock, and its failure says what it was waiting for and what it last saw.

import { describe, expect, jest, test } from 'bun:test';
import { failureOf } from './failure-of';
import { until } from './until';

/** `count` turns of the event loop: later than `until`'s own when there are more than its twenty. */
const turns = async (count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await new Promise((next) => setImmediate(next));
};

describe('until', () => {
  test('answers what the check answered, on its first look when it already holds', async () => {
    let looks = 0;
    const found = await until(() => {
      looks += 1;
      return { id: 'a' };
    });
    const id: string = found.id;
    expect([id, looks]).toEqual(['a', 1]);
  });

  test('sees work that lands turns later, before any timer of its own', async () => {
    let done = false;
    // No timer fires in here, so an answer is one that needed none.
    jest.useFakeTimers();
    try {
      void turns(5).then(() => {
        done = true;
      });
      expect(await until(() => done)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a throw is "not yet": an assertion may be the check', async () => {
    const rows: { state: string }[] = [];
    void turns(25).then(() => rows.push({ state: 'done' }));
    const row = await until(() => {
      expect(rows).toHaveLength(1);
      return rows[0];
    });
    expect(row.state).toBe('done');
  });

  test('stops at its bound, naming the check and the last answer', async () => {
    let looks = 0;
    const failure = await failureOf(
      until(
        () => {
          looks += 1;
          return looks < 0;
        },
        { timeout: 60 },
      ),
    );
    expect(failure.message).toContain('looks < 0');
    expect(failure.message).toContain('60ms');
    expect(failure.message).toContain('false');
    expect(looks).toBeGreaterThan(1);
  });

  test('a check that only ever threw fails with what it threw', async () => {
    const failure = await failureOf(until(() => JSON.parse('{ no'), { timeout: 20 }));
    expect(failure.message).toContain('JSON');
  });

  test('one look at a check that never answers is bounded too', async () => {
    const failure = await failureOf(until(() => new Promise<boolean>(() => {}), { timeout: 30 }));
    expect(failure.message).toContain('30ms');
  });

  test('a slow check is asked again only once it has answered', async () => {
    let [asking, most, looks] = [0, 0, 0];
    await until(async () => {
      looks += 1;
      asking += 1;
      most = Math.max(most, asking);
      await new Promise((next) => setTimeout(next, 0));
      asking -= 1;
      return looks === 4;
    });
    expect([most, looks]).toEqual([1, 4]);
  });

  test('a bound that is no number of milliseconds is refused, never an endless wait', async () => {
    for (const timeout of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const failure = await failureOf(until(() => true, { timeout }));
      expect(failure.code).toBe('X_INVARIANT');
      expect(failure.fix).toContain('until(');
    }
  });
});
