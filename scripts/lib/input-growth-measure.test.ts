// The verdict, on readers whose cost is counted rather than timed: the clock is the reader's own
// step count, so each case is exact and the same on every machine.

import { describe, expect, spyOn, test } from 'bun:test';
import { cpuClockOf, measureGrowth, type Shape, threadCpu } from './input-growth-measure';

const STEPS_PER_MS = 100_000;
const LIMIT = 1_048_576;

const runs: Shape = { label: 'a × n', build: (n) => 'a'.repeat(Math.max(1, Math.ceil(n))) };

/** A reader that costs `cost(length)` steps, and the longest text it was handed. */
function counted(cost: (length: number, text: string) => number) {
  let steps = 0;
  let longest = 0;
  return {
    run: (text: string): void => {
      longest = Math.max(longest, text.length);
      steps += cost(text.length, text);
    },
    clock: () => steps / STEPS_PER_MS,
    longest: () => longest,
  };
}

const found = async (cost: (length: number, text: string) => number, limit = LIMIT) => {
  const { run, clock } = counted(cost);
  return (await measureGrowth(run, [runs], { limit, clock })).found;
};

describe('what is a finding', () => {
  test('a reader that costs the square of its input, with the size and the ratio', async () => {
    const [growth] = await found((n) => n * n);
    expect(growth?.shape).toBe(runs);
    expect(growth?.ratio).toBeWithin(200, 320); // 256, between two lengths rounded to whole characters
    // The least of five readings, each a little over the size it is reported at.
    const whole = (growth?.size ?? 0) ** 2 / STEPS_PER_MS;
    expect((growth?.ms ?? 0) / whole).toBeWithin(1, 1.2);
  });

  test('n^1.5, what a table padded to its widest row costs', async () => {
    expect(await found((n) => 20 * n ** 1.5)).toHaveLength(1);
  });

  test('a square that is a fifth of the linear work at 4,000 characters', async () => {
    // `indexOf` in a loop: nothing at 1,000 characters, all of it at a million.
    expect(await found((n) => 20 * n + (n * n) / 1000)).toHaveLength(1);
  });

  test('a square and n^1.5, at the longest text there is', async () => {
    expect(await found((n) => n * n, 16_384)).toHaveLength(1);
    expect(await found((n) => 20 * n ** 1.5, 16_384)).toHaveLength(1);
  });

  test('a square that a dear reader only starts to show at 32,768 characters', async () => {
    // 5 and 8 times the cost over the last two steps of four, 11 over the next one.
    expect(await found((n) => 400 * n + (n * n) / 50)).toHaveLength(1);
  });

  test('a dear reader that costs n^1.5, with a cache left on the way', async () => {
    expect(await found((n) => 3 * n ** 1.5 * (n > 10_000 ? 1.8 : 1))).toHaveLength(1);
  });

  test('a reader that remembers the texts it has read', async () => {
    const read = new Set<string>();
    const cost = (n: number, text: string): number => {
      if (read.has(text)) return 0;
      read.add(text);
      return n * n;
    };
    expect(await found(cost)).toHaveLength(1);
  });

  test('one found behind a pause that has nothing to do with the input', async () => {
    let call = 0;
    const cost = (n: number): number => {
      call += 1;
      return n * n + (call % 7 === 0 ? 5 * STEPS_PER_MS : 0);
    };
    expect(await found(cost)).toHaveLength(1);
  });
});

describe('what is not', () => {
  test.each([
    ['linear work', (n: number) => 20 * n],
    ['n log n, a sort', (n: number) => 20 * n * Math.log2(n + 1)],
    ['a fixed cost per call', () => 3 * STEPS_PER_MS],
  ])('%s', async (_name, cost) => {
    expect(await found(cost)).toEqual([]);
  });

  test.each([50, 100])('a step: a buffer outgrown costs once, however large: %d ms', async (ms) => {
    expect(await found((n) => 20 * n + (n > 20_000 ? ms * STEPS_PER_MS : 0))).toEqual([]);
  });

  test('a table that pads its rows until it stops at a cap', async () => {
    // Steep and a millisecond at 231 characters, linear from 400 on: nobody waits for it.
    expect(await found((n) => 700 * Math.min(n, 400) ** 1.5 + 20 * n)).toEqual([]);
  });

  test('a cache left at the longest text there is, which no longer one can settle', async () => {
    expect(await found((n) => 20 * n + (n > 20_000 ? 4 * STEPS_PER_MS : 0), 32_768)).toEqual([]);
  });

  // 2026-12-24, CI: a header read in a straight line, 2.17 ms at the longest there is and 32 times a
  // shorter one, because the machine was slow for just the readings both questions divide.
  test('a slow spell over every first reading of the longest text there is', async () => {
    let long = 0;
    const cost = (n: number): number => {
      long += n > 15_000 ? 1 : 0;
      return 20 * n * (n > 15_000 && long <= 6 ? 3 : 1);
    };
    expect(await found(cost, 16_384)).toEqual([]);
    expect(long).toBeGreaterThan(6);
  });

  // 2026-12-25, CI: a page of nested `<div>`, linear to 64 KB, read as 34 times at 4,096 characters
  // and as growing over the four times longer text too.
  test('a slow spell over both questions of one round', async () => {
    let long = 0;
    const cost = (n: number): number => {
      long += n > 4_000 ? 1 : 0;
      const dear = long <= 12 ? (n > 16_000 ? 5 : n > 4_000 ? 2.2 : 1) : 1;
      return 60 * n * dear;
    };
    expect(await found(cost)).toEqual([]);
    expect(long).toBeGreaterThan(12);
  });

  // 2026-12-25, CI: a page read back from another site, linear to 131,072 characters, read as 225 ms
  // at 32,768 and 32 times a shorter one. That much was believed at once, so nobody asked again.
  test('a slow spell over one round of a reader that is dear and linear', async () => {
    let long = 0;
    const cost = (n: number): number => {
      long += n > 15_000 ? 1 : 0;
      return 400 * n * (n > 15_000 && long <= 7 ? 2.2 : 1);
    };
    expect(await found(cost)).toEqual([]);
    expect(long).toBeGreaterThan(7);
  });

  test('a slow spell over two rounds of it', async () => {
    let far = 0;
    const cost = (n: number): number => {
      const slow = far < 2;
      far += n >= 131_072 ? 1 : 0;
      return 400 * n * (slow && n > 15_000 ? 2.2 : 1) * (slow && n >= 131_072 ? 2 : 1);
    };
    expect(await found(cost)).toEqual([]);
    expect(far).toBe(2);
  });

  // 2026-12-25, CI: the same page, 143 ms at 32,768 characters and 37 times a shorter one, in both
  // rounds. No spell: its text leaves a cache on the way there, 7 times the cost over that step and
  // 4 over every other, and beside busy neighbours the step is higher still, for as long as they run.
  test.each([
    ['one cache left', (n: number) => (n > 10_000 ? 2.45 : 1)],
    ['two, one after the other', (n: number) => (n > 10_000 ? 2.45 : 1) * (n > 100_000 ? 1.5 : 1)],
  ])('a step in a linear reader that does not go away, dear or not: %s', async (_name, step) => {
    expect(await found((n) => 190 * n * step(n))).toEqual([]);
    expect(await found((n) => 40 * n * step(n))).toEqual([]);
  });

  test.each([3, 7, 9, 11, 42, 99, 1234, 5555])(
    'a linear reader on a machine that makes one reading in eight 200 times dearer, seed %d',
    async (from) => {
      let seed = from;
      const cost = (n: number): number => {
        seed = (seed * 48_271) % 2_147_483_647; // Lehmer's: exact in a double.
        return 20 * n * (seed > 1_879_048_192 ? 200 : 1);
      };
      const { run, clock } = counted(cost);
      const shapes = Array.from({ length: 40 }, (_, at) => ({ ...runs, label: String(at) }));
      expect((await measureGrowth(run, shapes, { limit: LIMIT, clock })).found).toEqual([]);
    },
  );
});

describe('how far it reads', () => {
  test('a cost that doubles per character is found before it is unpayable', async () => {
    const { run, clock, longest } = counted((n) => 2 ** n);
    const { found: slow } = await measureGrowth(run, [runs], { limit: LIMIT, clock });
    expect(slow).toHaveLength(1);
    expect(longest()).toBeLessThan(35);
  });

  // How long its patience is depends on the machine: a second here, under 380 ms on a CI runner.
  test.each([1200, 370, 60])(
    'and one the engine gives up after %d ms, then answers at once',
    async (patience) => {
      let gaveUp = false;
      // Nothing at 16 characters and past all patience at 22.
      const cost = (n: number): number => {
        if (gaveUp || n < 20) return n;
        gaveUp = true;
        return patience * STEPS_PER_MS;
      };
      const { run, clock } = counted(cost);
      const forget = async (): Promise<void> => {
        gaveUp = false;
      };
      const { found: slow } = await measureGrowth(run, [runs], { limit: LIMIT, clock, forget });
      expect(slow).toHaveLength(1);
    },
  );

  // Exercise the actual engine reset under collector pressure, not the injected reset above.
  test('a real pattern it gives up while collection is pending, on the real clock', async () => {
    const hopeless = /^(?:a+)+$/;
    // Cheap up to one rung and past all patience at the next: one half as steep is proven sooner.
    const build = (n: number): string => (n < 40 ? 'b' : `${'a'.repeat(n)}b`);
    const shape: Shape = { label: 'a × n, b', build };
    const live = Array.from({ length: 500_000 }, (_, i) => ({ i }));
    const calls: string[] = [];
    const gc = Bun.gc;
    const shrink = Bun.shrink;
    const collect = spyOn(Bun, 'gc').mockImplementation((sync) => {
      calls.push(sync ? 'drain' : 'request');
      return gc(sync);
    });
    const clear = spyOn(Bun, 'shrink').mockImplementation(() => {
      calls.push('shrink');
      shrink();
    });
    try {
      let requested = false;
      const { found: slow } = await measureGrowth(
        (text) => {
          const answer = hopeless.test(text);
          if (!requested && text.length >= 40) {
            requested = true;
            Bun.gc(false);
          }
          return answer;
        },
        [shape],
        { limit: 640 },
      );
      expect(slow).toHaveLength(1);
      // A fast collector can finish early. The required call order still holds.
      expect(calls).toEqual(['request', 'drain', 'shrink']);
      expect(live.at(-1)?.i).toBe(499_999);
    } finally {
      clear.mockRestore();
      collect.mockRestore();
    }
  }, 60_000);

  // 2027-01-01, in the gate: 39.5 ms on 84 characters of a mail's headers, twice. What is forgotten is
  // compiled again by the next reading, whatever it reads: 4 to 10 ms in a process that had done nothing
  // else, where the one behind it took 0.3 to 0.6.
  test.each([60, 200])('nor is what forgetting costs by itself, %d ms of it', async (compiles) => {
    let call = 0;
    let isCompiled = false;
    const cost = (n: number): number => {
      call += 1;
      const pause = call === 4 ? 60 * STEPS_PER_MS : 0;
      const compiling = isCompiled ? 0 : compiles * STEPS_PER_MS;
      isCompiled = true;
      return 20 * n + pause + compiling;
    };
    const { run, clock } = counted(cost);
    const forget = async (): Promise<void> => {
      isCompiled = false;
    };
    const { found: slow } = await measureGrowth(run, [runs], { limit: LIMIT, clock, forget });
    expect(slow).toEqual([]);
  });

  // 2027-01-01, in the gate: 1.56 ms on 16 characters of a page, the least of five readings, and 20
  // times less for each of the five after them, which were of a shorter text.
  test.each([6, 10])(
    'nor is a reader still being compiled for its first %d readings',
    async (cold) => {
      let call = 0;
      const cost = (n: number): number => {
        call += 1;
        return 20 * n + (call <= cold ? 1.5 * STEPS_PER_MS : 0);
      };
      expect(await found(cost)).toEqual([]);
      expect(call).toBeGreaterThan(cold);
    },
  );

  test.each([1, 5, 9])('one pause as long as that is none of it, at reading %d', async (at) => {
    let call = 0;
    const cost = (n: number): number => {
      call += 1;
      return 20 * n + (call === at ? 410 * STEPS_PER_MS : 0);
    };
    expect(await found(cost)).toEqual([]);
  });

  test('and so is one that doubles per twelve', async () => {
    const { run, clock, longest } = counted((n) => 2 ** (n / 12));
    const { found: slow } = await measureGrowth(run, [runs], { limit: LIMIT, clock });
    expect(slow).toHaveLength(1);
    expect(longest() / 12).toBeLessThan(35);
  });

  test('never past the longest text the reader is handed', async () => {
    const { run, clock, longest } = counted((n) => n * n);
    const { found: slow } = await measureGrowth(run, [runs], { limit: 200, clock });
    expect(slow).toEqual([]);
    expect(longest()).toBe(200);
  });

  test('a reader proven slow on three shapes is not read on the other thousand', async () => {
    let calls = 0;
    const { run, clock } = counted((n) => {
      calls += 1;
      return n * n * n;
    });
    const shapes = Array.from({ length: 1000 }, (_, at) => ({ ...runs, label: String(at) }));
    const { found: slow } = await measureGrowth(run, shapes, { limit: LIMIT, clock });
    expect(slow).toHaveLength(3);
    expect(calls).toBeLessThan(1000);
  });

  test('a refusal is timed like an answer', async () => {
    const { run, clock } = counted((n) => n * n);
    const refuses = (text: string): unknown => {
      run(text);
      return JSON.parse('no'); // Throws, as a reader does on a text it cannot take.
    };
    expect((await measureGrowth(refuses, [runs], { limit: LIMIT, clock })).found).toHaveLength(1);
  });

  test('a promise is timed to its end', async () => {
    const { run, clock } = counted((n) => n * n);
    const later = async (text: string): Promise<void> => {
      await Promise.resolve();
      run(text);
    };
    expect((await measureGrowth(later, [runs], { limit: LIMIT, clock })).found).toHaveLength(1);
  });
});

// Each platform's clock where it runs, and the one Windows gets everywhere: its own counter moves
// 15.6 ms at a time, so every reading of a short text was 0 there and no ratio could be taken.
test.each([
  ['this platform’s', threadCpu],
  ['Windows’', cpuClockOf('win32')],
])(
  '%s real clock never reads work as nothing, though a kernel adds it up in ticks',
  (_name, clock) => {
    const readings = Array.from({ length: 50 }, () => {
      const from = clock();
      let sum = 0;
      for (let at = 0; at < 50_000; at += 1) sum = (sum * 31 + at) | 0;
      return sum === 1 ? 0 : clock() - from;
    });
    expect(Math.min(...readings)).toBeGreaterThan(0);
  },
);
