// `toMatchObject` against the values Bun's own passes over: each place, each kind, and what stays Bun's.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no second realm of its own.
import { runInNewContext } from 'node:vm';
import './matchers';
import { ConfigInvalidError } from '@ultimat3/core';

const at = (ms: number): Date => new Date(ms);
class Money {
  constructor(
    readonly minor: number,
    readonly currency: string,
    readonly readOn: Date = at(0),
  ) {}
}
const same = (): number => 1;
const bufferOf = (byte: number): ArrayBuffer => new Uint8Array([byte]).buffer;
const invalid = (cause: string) => new ConfigInvalidError({ cause, fix: 'x doctor' });

/** What is there, another that differs, and one that is equal and not the same object. */
const VALUES: readonly (readonly [string, object, object, object])[] = [
  ['a Date', at(0), at(1), at(0)],
  ['a Set', new Set([1]), new Set([2]), new Set([1])],
  ['a Set that holds more', new Set([1, 2]), new Set([1]), new Set([2, 1])],
  ['a Map', new Map([['a', 1]]), new Map([['a', 2]]), new Map([['a', 1]])],
  ['a RegExp', /a/, /b/, /a/],
  ['the flags of a RegExp', /a/g, /a/, /a/g],
  ['an Error', invalid('a'), invalid('b'), invalid('a')],
  ['Headers', new Headers({ a: '1' }), new Headers({ a: '2' }), new Headers({ a: '1' })],
  ['bytes', new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([1])],
  ['an ArrayBuffer', bufferOf(1), bufferOf(2), bufferOf(1)],
  ['a URL', new URL('http://a/'), new URL('http://b/'), new URL('http://a/')],
  ['a function', same, () => 1, same],
  ['a Date against {}', {}, at(0), {}],
  ['a Date in an instance', new Money(1, 'EUR'), new Money(1, 'EUR', at(1)), new Money(1, 'EUR')],
];

/** Whether it throws. Outside `expect`, which is what is on trial here. */
const refuses = (run: () => unknown): boolean => {
  try {
    run();
    return false;
  } catch {
    return true;
  }
};

/** What a test file adds for itself. */
expect.extend({
  toBeOdd: (received: unknown) => ({
    pass: Number(received) % 2 === 1,
    message: () => 'expected an odd number',
  }),
});

describe('toMatchObject', () => {
  test.each(VALUES)(
    '%s: one that differs does not match, an equal one does',
    (_what, value, other, equal) => {
      const places: readonly ((of: object) => object)[] = [
        (of) => ({ id: 1, row: { value: of } }),
        (of) => ({ rows: [{ value: of }] }),
      ];
      for (const place of places) {
        expect(refuses(() => expect(place(value)).toMatchObject(place(other)))).toBe(true);
        expect(refuses(() => expect(place(value)).not.toMatchObject(place(other)))).toBe(false);
        expect(refuses(() => expect(place(value)).toMatchObject(place(equal)))).toBe(false);
        expect(refuses(() => expect(place(value)).not.toMatchObject(place(equal)))).toBe(true);
      }
    },
  );

  test('a Date, a Set or a matcher of Bun’s alone at the top is compared too', () => {
    expect(refuses(() => expect(at(0)).toMatchObject(at(1)))).toBe(true);
    expect(refuses(() => expect(new Set([1])).toMatchObject(new Set([2])))).toBe(true);
    expect(refuses(() => expect(at(0)).toMatchObject(expect.any(String)))).toBe(true);
    expect(at(0)).toMatchObject(at(0));
    expect(at(0)).toMatchObject(expect.any(Date));
    expect(same).toMatchObject(same);
    expect(refuses(() => expect(same).toMatchObject(() => 1))).toBe(true);
  });

  test('values of another realm are read as those of this one', () => {
    const there = runInNewContext(
      '({ at: new Date(0), tags: new Set([1]), by: new Map([[1, 2]]), like: /a/g, none: {} })',
    ) as Record<string, object>;
    const here = { at: at(0), tags: new Set([1]), by: new Map([[1, 2]]), like: /a/g, none: {} };
    expect(here).toMatchObject(there);
    expect(there).toMatchObject(here);
    for (const other of [
      { at: at(1) },
      { tags: new Set([2]) },
      { by: new Map([[1, 3]]) },
      { like: /a/ },
    ]) {
      expect(refuses(() => expect(there).toMatchObject(other))).toBe(true);
    }
  });

  test('an object that says its own tag is matched in part, and a Map that does is not', () => {
    const tagged = (more: object) => ({ id: 1, [Symbol.toStringTag]: 'Row', ...more });
    class Row {
      constructor(
        readonly id: number,
        readonly note = '',
      ) {}
      get [Symbol.toStringTag](): string {
        return 'Row';
      }
    }
    class Named extends Map<string, number> {
      override get [Symbol.toStringTag](): string {
        return 'Object';
      }
    }
    expect(tagged({ extra: true })).toMatchObject(tagged({}));
    expect({ row: tagged({ extra: true }) }).toMatchObject({ row: tagged({}) });
    expect({ row: new Row(1, 'a') }).toMatchObject({ row: { id: 1 } });
    expect(
      refuses(() => expect({ row: tagged({}) }).toMatchObject({ row: tagged({ id: 2 }) })),
    ).toBe(true);
    // The second tag is one that Bun's own matchers begin with.
    for (const tag of ['Row', 'ExpectRow']) {
      const dated = (ms: number) => ({ row: { [Symbol.toStringTag]: tag, at: at(ms) } });
      expect(refuses(() => expect(dated(0)).toMatchObject(dated(1)))).toBe(true);
    }
    const by = (count: number) => ({ by: new Named([['a', count]]) });
    expect(by(1)).toMatchObject(by(1));
    expect(refuses(() => expect(by(1)).toMatchObject(by(2)))).toBe(true);
  });

  test('each matcher of Bun’s is asked where it stands, and one that `expect.extend` made', () => {
    const matchers: readonly (readonly [unknown, unknown, unknown])[] = [
      [expect.any(Date), at(0), 'no date'],
      [expect.anything(), 1, null],
      [expect.stringContaining('a'), 'ba', 'bc'],
      [expect.stringMatching(/^a/), 'ab', 'ba'],
      [expect.objectContaining({ a: 1 }), { a: 1, b: 2 }, { a: 2 }],
      [expect.arrayContaining([1]), [2, 1], [2]],
      [expect.closeTo(1, 1), 1.01, 2],
      [expect.not.stringContaining('a'), 'bc', 'ba'],
      [(expect as unknown as { toBeOdd(): unknown }).toBeOdd(), 3, 4],
    ];
    for (const [matcher, held, other] of matchers) {
      expect({ row: { at: held, more: 1 } }).toMatchObject({ row: { at: matcher } });
      expect(
        refuses(() => expect({ row: { at: other } }).toMatchObject({ row: { at: matcher } })),
      ).toBe(true);
    }
  });

  test('an invalid Date is compared as `toEqual` compares it: with no other', () => {
    const invalidDate = at(Number.NaN);
    expect({ at: invalidDate }).toMatchObject({ at: invalidDate });
    expect(refuses(() => expect({ at: invalidDate }).toMatchObject({ at: at(0) }))).toBe(true);
    const apart = { at: at(Number.NaN) };
    expect(refuses(() => expect({ at: invalidDate }).toMatchObject(apart))).toBe(
      refuses(() => expect({ at: invalidDate }).toEqual(apart)),
    );
  });

  test('it stays a partial match: what is not named is not asked', () => {
    const row = { id: 1, at: at(0), tags: new Set(['a']), price: new Money(5, 'EUR') };
    expect(row).toMatchObject({ at: at(0), price: { minor: 5 } });
    expect(row).toMatchObject({ at: expect.any(Date), tags: new Set([expect.any(String)]) });
    expect(row).toMatchObject({});
    expect(refuses(() => expect(row).toMatchObject({ at: expect.any(String) }))).toBe(true);
    // And neither side is changed by being compared.
    expect(row.at).toEqual(at(0));
  });

  test('it counts once, and keeps a promise', async () => {
    expect.assertions(3);
    expect({ at: at(0) }).toMatchObject({ at: at(0) });
    await expect(Promise.resolve({ at: at(0) })).resolves.toMatchObject({ at: at(0) });
    await expect(Promise.reject(invalid('a'))).rejects.toMatchObject({ cause: 'a' });
  });

  test('a refusal counts once too, on a promise as well, but for the one that is asked again', async () => {
    expect.assertions(6);
    const [row, late] = [{ n: 1, at: at(0) }, { at: at(1) }];
    refuses(() => expect(row).toMatchObject(late));
    refuses(() => expect(row).toMatchObject({ n: 2 }));
    for (const wanted of [late, { n: 2 }]) {
      const asked = async () => expect(Promise.resolve(row)).resolves.toMatchObject(wanted);
      await asked().catch(() => undefined);
    }
    // The Date is equal and a key differs: asked once more, for a diff with the Date as it was written.
    refuses(() => expect(row).toMatchObject({ n: 2, at: at(0) }));
  });

  /** What a red test prints. */
  const printed = async (run: () => unknown): Promise<string> => {
    try {
      await run();
      return 'it passed';
    } catch (error) {
      return Bun.stripANSI((error as Error).message);
    }
  };

  test('a red one names the value that differs, and its place', async () => {
    const row = { n: 1, at: at(0), tags: new Set(['a']) };
    const wanted = { at: at(1), tags: new Set(['a']) };
    const said = [
      await printed(() => expect({ rows: [row] }).toMatchObject({ rows: [wanted] })),
      await printed(() =>
        expect(Promise.resolve({ rows: [row] })).resolves.toMatchObject({ rows: [wanted] }),
      ),
      await printed(() =>
        expect(Promise.reject({ rows: [row] })).rejects.toMatchObject({ rows: [wanted] }),
      ),
    ];
    for (const message of said) {
      expect(message).toContain('At .rows[0].at\nExpected: 1970-01-01T00:00:00.001Z');
      expect(message).toContain('Received: 1970-01-01T00:00:00.000Z');
      expect(message).not.toContain('tags');
    }
    // The same expectation in two places: which of them it was is not known, so only the key is said.
    const shared = { at: at(1) };
    const twice = await printed(() =>
      expect({ old: { at: at(1) }, now: { at: at(0) } }).toMatchObject({
        old: shared,
        now: shared,
      }),
    );
    expect(twice).toContain('At .at\n');
  });

  test('where a key differs, it is Bun’s own diff, with the values as they were written', async () => {
    const message = await printed(() =>
      expect({ n: 1, at: at(0) }).toMatchObject({ n: 2, at: at(0) }),
    );
    expect(message).toMatch(/-\s+"n": 2/);
    expect(message).not.toContain('sameValue');
    const not = await printed(() => expect({ at: at(0) }).not.toMatchObject({ at: at(0) }));
    expect(not).toContain('1970-01-01');
    expect(not).not.toContain('sameValue');
  });

  test('a value that reaches itself, or is shared many times over, is read once', () => {
    interface Node {
      at: Date;
      next?: Node;
    }
    const ring = (ms: number): Node => {
      const node: Node = { at: at(ms) };
      node.next = node;
      return node;
    };
    expect(ring(0)).toMatchObject({ at: at(0), next: { at: at(0) } });
    expect(ring(0)).toMatchObject(ring(0));
    expect(refuses(() => expect(ring(0)).toMatchObject(ring(1)))).toBe(true);
    expect(refuses(() => expect(ring(0)).toMatchObject({ next: { next: { at: at(1) } } }))).toBe(
      true,
    );
    let shared: object = { at: at(0) };
    for (let level = 0; level < 16; level += 1) shared = { left: shared, right: shared };
    expect(shared).toMatchObject(shared);
  });
});
