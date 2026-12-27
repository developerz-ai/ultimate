// The text an operand on a `json()` column is sent as, held to `JSON.stringify`'s own for every value
// that is not refused: overrides, iterators, getters and a `toJSON` that changes what comes after it.

import { describe, expect, test } from 'bun:test';
import { judgedJson } from './json-operand';

/** `JSON.rawJSON`: how a number past 2^53 is written with all its digits. No type declares it yet. */
const { rawJSON } = JSON as unknown as { readonly rawJSON: (text: string) => object };

const jsonText = (asked: unknown) => judgedJson(asked, { unset: false })?.text;

describe('an operand is the JSON that `JSON.stringify` writes', () => {
  class Listed extends Array<number> {
    override *[Symbol.iterator](): ArrayIterator<number> {
      yield 9;
    }
  }
  class Tag {
    readonly name = 'n';
    get upper(): string {
      return this.name.toUpperCase();
    }
  }
  // Each is made anew for either side: one of them counts how often it is asked.
  test.each<readonly [string, () => unknown]>([
    [
      'a boxed boolean whose valueOf lies',
      () => Object.assign(new Boolean(false), { valueOf: () => true }),
    ],
    [
      'a boxed number, by its valueOf',
      () => ({ a: Object.assign(new Number(1), { valueOf: () => 2 }) }),
    ],
    [
      'a boxed number, by its toPrimitive',
      () => [Object.assign(new Number(1), { [Symbol.toPrimitive]: () => '3' })],
    ],
    [
      'a boxed string, by its toString',
      () => Object.assign(new String('a'), { toString: () => 'b' }),
    ],
    [
      'a boxed string, never by its valueOf',
      () => Object.assign(new String('a'), { valueOf: () => 'c' }),
    ],
    [
      'a list with an iterator of its own',
      () => Object.assign([1], { [Symbol.iterator]: () => [2][Symbol.iterator]() }),
    ],
    ['a class of lists', () => ({ a: Listed.from({ length: 2 }, (_, at) => at) })],
    ['a list with a property', () => Object.assign([1], { b: 2 })],
    ['a list with a toJSON', () => Object.assign([1], { toJSON: () => [3] })],
    ['a toJSON that reads its key', () => ({ a: { toJSON: (key: string) => key } })],
    ['a class, by its own properties', () => new Tag()],
    ['a key named __proto__', () => JSON.parse('{"__proto__":{"a":1}}')],
    [
      'a hidden and a symbol key',
      () => Object.defineProperty({ a: 1, [Symbol('s')]: 2 }, 'b', { value: 3 }),
    ],
    ['bytes', () => new Uint8Array([1, 2])],
    ['a proxy', () => new Proxy([{ a: 1 }], {})],
    ['raw JSON that JS holds', () => ({ a: rawJSON('9007199254740992'), b: [rawJSON('"x"')] })],
    [
      'a list whose first item changes the second as it is written',
      () => {
        const list: unknown[] = [];
        const first = {
          toJSON: () => {
            list[1] = 2;
            return 0;
          },
        };
        list.push(first, 1);
        return list;
      },
    ],
    [
      'a getter that answers null, and is not asked again',
      () => {
        let asked = 0;
        return {
          get a() {
            asked += 1;
            return asked === 1 ? null : expect.unreachable('asked again');
          },
        };
      },
    ],
    [
      // What it held cannot be told without asking again, and `null` is what is written.
      'a getter that answers a date that is none',
      () => ({
        get at() {
          return new Date(Number.NaN);
        },
      }),
    ],
  ])('%s', (_case, made) => {
    expect(jsonText(made())).toBe(JSON.stringify(made()));
  });

  test.each<readonly [string, unknown]>([
    ['a boxed bigint with a property', Object.assign(Object(5n), { a: 1 })],
  ])('%s is no operand', (_case, value) => {
    expect(jsonText(value)).toBeUndefined();
  });
});
