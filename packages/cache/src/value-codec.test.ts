// The codec's own edges: what is tagged, what an app's look-alike key becomes, and what a value
// the codec did not write decodes to. The tier-level claim is `tier-value-shape.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { CacheValueUnencodableError } from './errors';
import {
  CACHE_BUILTIN_MARK,
  CACHE_CODEC_MARK,
  decodeCacheValue,
  encodeCacheValue,
  MAX_CACHE_BIGINT_DIGITS,
  MAX_CACHE_VALUE_DEPTH,
  resetLossWarnings,
} from './value-codec';

const AT = { key: 'k', tier: 'lru' };
const roundTrip = (value: unknown): unknown => decodeCacheValue(encodeCacheValue(value, AT));

describe('encodeCacheValue / decodeCacheValue', () => {
  test('a top-level Date and bigint survive, not only nested ones', () => {
    expect(roundTrip(new Date(0))).toEqual(new Date(0));
    expect(roundTrip(-12n)).toBe(-12n);
  });

  test('an Invalid Date stays an Invalid Date rather than throwing in toISOString', () => {
    const back = roundTrip(new Date(Number.NaN));
    expect(back).toBeInstanceOf(Date);
    expect(Number.isNaN((back as Date).getTime())).toBe(true);
  });

  test("an app object that LOOKS like a tag comes back as the app's object", () => {
    const lookalikes = [
      { $x: 'date', v: '2026-10-07T00:00:00.000Z' },
      { $$x: 'bigint', v: '1' },
      { $x: 'set', v: [1], $$$x: 2, other: true },
    ];
    for (const value of lookalikes) expect(roundTrip(value)).toEqual(value);
  });

  test('a Map keyed by non-strings keeps its keys, and nests tagged values', () => {
    const value = new Map<unknown, unknown>([
      [1, new Date(5)],
      [2n, new Set([3n])],
    ]);
    expect(roundTrip(value)).toEqual(value);
  });

  test('plain JSON written before the codec decodes as JSON.parse would', () => {
    for (const text of ['{"v":{"a":[1,"2",null]},"t":[]}', '"plain"', '{"$x":"nope","v":1}']) {
      expect(decodeCacheValue(text)).toEqual(JSON.parse(text));
    }
  });

  test('a malformed tag is left alone, never a throw from BigInt or new Map', () => {
    const text = '[{"$x":"bigint","v":"1.5"},{"$x":"map","v":[1]}]';
    expect(decodeCacheValue(`${CACHE_CODEC_MARK}${text}`)).toEqual(JSON.parse(text));
  });

  test('a top-level undefined encodes as null rather than as no text at all', () => {
    expect(encodeCacheValue(undefined, AT)).toBe(`${CACHE_CODEC_MARK}null`);
  });
});

/** A value nested `depth` arrays deep, built without recursion. */
const nested = (depth: number): unknown => {
  let value: unknown = 'leaf';
  for (let i = 0; i < depth; i += 1) value = [value];
  return value;
};

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof CacheValueUnencodableError ? error.code : 'bare';
  }
  return 'accepted';
};

describe('a value is stored and readable, or refused — never written and then unreadable', () => {
  test('nesting past MAX_CACHE_VALUE_DEPTH is refused at the write', () => {
    expect(codeOf(() => encodeCacheValue(nested(20_000), AT))).toBe('X_CACHE_VALUE_UNENCODABLE');
    expect(codeOf(() => encodeCacheValue(nested(MAX_CACHE_VALUE_DEPTH + 1), AT))).toBe(
      'X_CACHE_VALUE_UNENCODABLE',
    );
  });

  test('nesting at the cap round-trips, including through tagged Maps', () => {
    expect(roundTrip(nested(MAX_CACHE_VALUE_DEPTH - 1))).toEqual(nested(MAX_CACHE_VALUE_DEPTH - 1));
    const map = new Map([['k', nested(10)]]);
    expect(roundTrip(map)).toEqual(map);
  });

  test('a bigint past MAX_CACHE_BIGINT_DIGITS is refused at the write', () => {
    const huge = 10n ** BigInt(MAX_CACHE_BIGINT_DIGITS);
    expect(codeOf(() => encodeCacheValue(huge, AT))).toBe('X_CACHE_VALUE_UNENCODABLE');
    expect(roundTrip(10n ** BigInt(MAX_CACHE_BIGINT_DIGITS - 1))).toBe(
      10n ** BigInt(MAX_CACHE_BIGINT_DIGITS - 1),
    );
  });
});

describe('only text the codec wrote is revived', () => {
  test('unmarked plain JSON from a pre-codec pod is never revived or renamed', () => {
    expect(decodeCacheValue('{"$x":"bigint","v":"12"}')).toEqual({ $x: 'bigint', v: '12' });
    expect(decodeCacheValue('{"$$x":1}')).toEqual({ $$x: 1 });
    expect(decodeCacheValue('{"v":{"$x":"date","v":"2026-10-07T00:00:00.000Z"},"t":[]}')).toEqual({
      v: { $x: 'date', v: '2026-10-07T00:00:00.000Z' },
      t: [],
    });
  });

  test('a forged million-digit bigint tag is left alone, never a RangeError or a 1s parse', () => {
    const text = encodeCacheValue({ v: 1n }, AT).replace('"1"', `"${'9'.repeat(1_000_000)}"`);
    const started = performance.now();
    const back = decodeCacheValue(text) as { v: unknown };
    expect(typeof back.v).not.toBe('bigint');
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('a built-in JSON flattens in silence comes back as itself', () => {
  test('bytes, at any depth and through a view into a larger buffer', () => {
    const row = { thumb: new Uint8Array([137, 80, 78, 71]), empty: new Uint8Array() };
    const back = roundTrip({ rows: [row] }) as { rows: (typeof row)[] };
    expect(back.rows[0]?.thumb).toBeInstanceOf(Uint8Array);
    expect(back).toStrictEqual({ rows: [row] });
    const window = new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4);
    expect(roundTrip(window)).toStrictEqual(new Uint8Array([2, 3, 4]));
  });

  test('a Buffer stays a Buffer: toString("hex") answers the same on a hit', () => {
    const back = roundTrip(Buffer.from('hit')) as Buffer;
    expect(Buffer.isBuffer(back)).toBe(true);
    expect(back.toString('hex')).toBe('686974');
  });

  test('every other array view, an ArrayBuffer and a DataView', () => {
    const views = [
      new Int8Array([-1]),
      new Uint8ClampedArray([255]),
      new Int16Array([-2]),
      new Uint16Array([65_535]),
      new Int32Array([-3]),
      new Uint32Array([4_294_967_295]),
      new Float32Array([1.5, Number.NaN, -0]),
      new Float64Array([Math.PI, Number.NEGATIVE_INFINITY]),
      new BigInt64Array([-5n]),
      new BigUint64Array([18_446_744_073_709_551_615n]),
    ];
    for (const view of views) expect(roundTrip(view)).toStrictEqual(view);
    // Bun's, and absent from this lib's types.
    const half = Reflect.construct(Reflect.get(globalThis, 'Float16Array'), [[1.5, -2]]) as object;
    expect(roundTrip(half)).toStrictEqual(half);
    const buffer = new Uint8Array([7, 8]).buffer;
    const backBuffer = roundTrip(buffer) as ArrayBuffer;
    expect(backBuffer).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(backBuffer)]).toEqual([7, 8]);
    const backView = roundTrip(new DataView(buffer)) as DataView;
    expect(backView).toBeInstanceOf(DataView);
    expect(backView.getUint16(0)).toBe(0x0708);
  });

  test('a URL, a number JSON has no text for, and undefined in an array', () => {
    const url = new URL('https://a.example/x?q=1#h');
    const back = roundTrip({ url }) as { url: URL };
    expect(back.url).toBeInstanceOf(URL);
    expect(back.url.href).toBe(url.href);
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0]) {
      expect(roundTrip({ value })).toStrictEqual({ value });
    }
    const list = roundTrip([1, undefined, 3]) as unknown[];
    expect(list).toStrictEqual([1, undefined, 3]);
    // An element, not a hole: `map` and `forEach` visit it as they did on the miss.
    expect(list.map(() => 'seen')).toEqual(['seen', 'seen', 'seen']);
    expect(roundTrip(new Map([['k', undefined]]))).toEqual(new Map([['k', undefined]]));
    expect(roundTrip(new Set([Number.NaN]))).toEqual(new Set([Number.NaN]));
  });

  test("an app object that looks like one of these tags comes back as the app's object", () => {
    for (const value of [
      { $x: 'Uint8Array', v: 'iVBORw==' },
      { $x: 'number', v: 'NaN' },
      { $x: 'undefined', v: null },
    ]) {
      expect(roundTrip(value)).toEqual(value);
      // And beside a value that takes the second mark, where those tags ARE read.
      expect(roundTrip([value, Number.NaN])).toEqual([value, Number.NaN]);
    }
  });

  test('a malformed one is left alone, never a throw from a constructor', () => {
    const text =
      '[{"$x":"Float64Array","v":"AAAA"},{"$x":"Uint8Array","v":"%%%%"},{"$x":"Uint8Array","v":7},' +
      '{"$x":"url","v":"nope"},{"$x":"number","v":"12"},{"$x":"constructor","v":"AAAA"}]';
    expect(decodeCacheValue(`${CACHE_BUILTIN_MARK}${text}`)).toEqual(JSON.parse(text));
  });
});

describe('two versions sharing one store during a rolling deploy', () => {
  /** `decodeCacheValue` as every release up to 33.2.0 shipped it: the mark it knows, else JSON. */
  const olderReader = (text: string): unknown =>
    text.startsWith('x1:') ? JSON.parse(text.slice(3)) : JSON.parse(text);

  test('a value the older codec carried is written byte for byte as it was', () => {
    const value = {
      at: new Date(0),
      n: 1n,
      m: new Map([['a', 1]]),
      s: new Set([1]),
      $x: 1,
      z: 0.5,
    };
    expect(encodeCacheValue(value, AT)).toBe(
      'x1:{"at":{"$x":"date","v":"1970-01-01T00:00:00.000Z"},"n":{"$x":"bigint","v":"1"},' +
        '"m":{"$x":"map","v":[["a",1]]},"s":{"$x":"set","v":[1]},"$$x":1,"z":0.5}',
    );
  });

  test('what an older pod wrote is read as it always was', () => {
    expect(decodeCacheValue('x1:{"v":{"0":137,"1":80},"t":["post"]}')).toEqual({
      v: { '0': 137, '1': 80 },
      t: ['post'],
    });
    expect(decodeCacheValue('x1:{"v":[null,1]}')).toEqual({ v: [null, 1] });
  });

  // The Redis tier reads a text that does not parse as a miss, so the older pod loads the real
  // value. Under the mark it knows it would have answered `{ $x, v }` to the app.
  test('what an older pod could not read as itself is no text to it: a miss, never a wrong shape', () => {
    for (const value of [
      new Uint8Array([1]),
      Number.NaN,
      [undefined],
      new URL('https://a.example'),
    ]) {
      expect(() => olderReader(encodeCacheValue({ v: value }, AT))).toThrow(SyntaxError);
    }
  });
});

describe('a built-in no text can carry is named, once per kind', () => {
  afterEach(resetLossWarnings);

  const warningsOf = (value: unknown): Record<string, unknown>[] => {
    const lines: Record<string, unknown>[] = [];
    const release = installLogSink((line) => lines.push(JSON.parse(line)));
    try {
      encodeCacheValue({ v: value }, AT);
      encodeCacheValue({ v: value }, AT);
    } finally {
      release();
    }
    return lines;
  };

  test('an Error, a RegExp and a Promise are still stored as they were, and said once', () => {
    const lost: readonly [string, unknown][] = [
      ['Error', Object.assign(new TypeError('hidden text'), { status: 500 })],
      ['RegExp', /a+/g],
      ['Promise', Promise.resolve(1)],
      ['Blob', new Blob(['x'])],
    ];
    for (const [kind, value] of lost) {
      const lines = warningsOf(value);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        level: 'warn',
        msg: 'cache.value.lossy',
        code: 'X_CACHE_VALUE_UNENCODABLE',
        kind,
        key: 'k',
        tier: 'lru',
      });
      expect(JSON.stringify(lines)).not.toContain('hidden text');
    }
    expect(roundTrip({ re: /a/ })).toEqual({ re: {} });
  });

  test('nothing is said of a value that survives, a class instance or one with a toJSON', () => {
    class Row {
      id = 'a';
    }
    for (const value of [
      new Uint8Array(2),
      new Date(0),
      new Map(),
      new Row(),
      {},
      Object.create(null),
      [],
      { toJSON: () => 'x' },
      new URL('https://a.example'),
    ]) {
      expect(warningsOf(value)).toEqual([]);
    }
  });
});
