// `until` waits for a condition and not for a guessed number of ticks, with a bound, under a frozen
// clock, and its failure says what it was waiting for and what it last saw.

import { afterEach, describe, expect, jest, test } from 'bun:test';
import { failureOf } from './failure-of';
import { until } from './until';

/** `count` turns of the event loop: later than `until`'s own when there are more than its twenty. */
const turns = async (count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await new Promise((next) => setImmediate(next));
};

/** How many milliseconds of fake timers `work` took to settle. */
const spent = async (work: Promise<unknown>, most = 5_000): Promise<number> => {
  let settled = false;
  const over = (): void => {
    settled = true;
  };
  work.then(over, over);
  for (let ms = 0; ms <= most; ms += 1) {
    await turns(1);
    if (settled) return ms;
    jest.advanceTimersByTime(1);
  }
  return expect.unreachable(`not settled after ${most} ms`);
};

describe('until', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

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

  test('a timeout of 0 is one look, and one that is asynchronous gets its answer in', async () => {
    let looks = 0;
    const secondTime = () => {
      looks += 1;
      return looks > 1;
    };
    const failure = await failureOf(until(secondTime, { timeout: 0 }));
    expect(failure.message).toContain('(1 look)');
    expect(looks).toBe(1);
    const later = async () => {
      await turns(5);
      return 'landed';
    };
    expect(await until(later, { timeout: 0 })).toBe('landed');
  });

  test('one bound over every look: a check that hangs late gets what is left of it', async () => {
    jest.useFakeTimers();
    let hangs = false;
    const work = failureOf(
      until(() => (hangs ? new Promise<boolean>(() => {}) : false), { timeout: 400 }),
    );
    // False for 300 of the 400, and then no answer at all.
    for (let ms = 0; ms < 300; ms += 1) {
      await turns(1);
      jest.advanceTimersByTime(1);
    }
    hangs = true;
    expect(await spent(work)).toBeLessThanOrEqual(120);
    expect((await work).message).toContain('never answered');
  });

  test('a loop that stood still past the bound still gets a last look', async () => {
    jest.useFakeTimers();
    let done = false;
    const work = until(() => done, { timeout: 30 });
    await turns(25);
    // Every timer of the wait comes due in one go, and what it waits for is there only then.
    jest.advanceTimersByTime(1_000);
    done = true;
    await spent(work);
    expect(await work).toBe(true);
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
