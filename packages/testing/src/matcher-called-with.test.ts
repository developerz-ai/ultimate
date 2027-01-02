// `toHaveBeenCalledWith` on what is no `stub()`: it stays Bun's own, in its verdict and its words, and
// one assertion is one. The stubs are `matcher-doubles.test.ts`'s.

import { describe, expect, mock, spyOn, test } from 'bun:test';
import './matchers';

const bun = (globalThis as unknown as Record<symbol, (this: unknown, ...a: unknown[]) => void>)[
  Symbol.for('ultimate.testing.toHaveBeenCalledWith')
];
const refusal = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return Bun.stripANSI((error as Error).message);
  }
};
const called = (...calls: readonly (readonly unknown[])[]) => {
  const fn = mock((..._args: readonly unknown[]) => undefined);
  for (const call of calls) fn(...call);
  return fn;
};

describe('toHaveBeenCalledWith on a mock', () => {
  test('is one assertion, on a mock, a spy and under `.not`', () => {
    expect.assertions(3);
    const clock = { at: (ms: number) => ms };
    const spy = spyOn(clock, 'at');
    clock.at(1);
    expect(spy).toHaveBeenCalledWith(1);
    expect(called(['a'], ['b'])).toHaveBeenCalledWith('b');
    expect(called(['a'])).not.toHaveBeenCalledWith('b');
  });

  test('says what Bun says, for each pair of these', () => {
    class Money {
      constructor(readonly minor: number) {}
    }
    const values: readonly unknown[] = [
      1,
      '1',
      null,
      undefined,
      Number.NaN,
      0,
      -0,
      1n,
      [],
      [1],
      [1, undefined],
      {},
      { a: 1 },
      { a: 1, b: undefined },
      new Date(0),
      new Date(1),
      /a/,
      /a/g,
      new Set([1]),
      new Set([2]),
      new Map([[1, 1]]),
      new Map([[1, 2]]),
      new Error('a'),
      new TypeError('a'),
      new Money(1),
      new Money(2),
      new Uint8Array([1]),
      new Uint8Array([2]),
      expect.any(Number),
      expect.objectContaining({ a: 1 }),
      expect.stringContaining('1'),
    ];
    const differ: string[] = [];
    const compare = (calls: readonly (readonly unknown[])[], expected: readonly unknown[]) => {
      const fn = called(...calls);
      // Both ways: one that wrongly refuses is put right by asking Bun, and under `not` it passes.
      const theirs = [
        refusal(() => bun?.call(expect(fn), ...expected)),
        refusal(() => bun?.call(expect(fn).not, ...expected)),
      ];
      const ours = [
        refusal(() => expect(fn).toHaveBeenCalledWith(...expected)),
        refusal(() => expect(fn).not.toHaveBeenCalledWith(...expected)),
      ];
      if (!Bun.deepEquals(ours, theirs))
        differ.push(Bun.inspect({ calls, expected, ours, theirs }));
    };
    for (const given of values) {
      for (const wanted of values) {
        compare([[given]], [wanted]);
        compare([[1, { deep: given }]], [1, { deep: wanted }]);
      }
      // As many arguments as were given, and any of the calls.
      compare([[given]], []);
      compare([[given]], [given, undefined]);
      compare([[given, undefined]], [given]);
      compare([[3], [given]], [given]);
    }
    compare([], []);
    compare([[]], []);
    expect(differ).toEqual([]);
  });

  // To fail, and have its message written, is to be read again: what was compared is what counts.
  test('an argument that changes as it is read is judged on the first look', () => {
    const counting = () => {
      let reads = 0;
      return {
        get x() {
          reads += 1;
          return reads;
        },
      };
    };
    for (const said of [
      refusal(() => expect(called([counting()])).toHaveBeenCalledWith({ x: 2 })),
      refusal(() => expect(called([counting()])).not.toHaveBeenCalledWith({ x: 1 })),
    ])
      expect(said ?? 'it held').toContain('one of them changes as it is read');
    expect(refusal(() => expect(called([counting()])).toHaveBeenCalledWith({ x: 1 }))).toBe(
      undefined,
    );
  });

  test('what is no function that was watched is refused in Bun’s words, whatever it says of itself', () => {
    const history = (calls: unknown) => Object.assign(() => 1, { mock: { calls } });
    const heir: unknown = Object.setPrototypeOf(() => 1, Object.getPrototypeOf(called([1])));
    for (const other of [{}, history([[1]]), history([null]), heir, new Proxy(called([1]), {})]) {
      const said = refusal(() => expect(other).toHaveBeenCalledWith(1));
      expect(said).toBe(refusal(() => bun?.call(expect(other), 1)));
      expect(said).toContain('must be a mock function');
    }
  });
});
