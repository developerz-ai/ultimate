import { describe, expect, spyOn, test } from 'bun:test';
import { type Clock, isUltimateError, type UltimateError } from '@ultimat3/core';
import { CacheTooLargeError } from './errors';
import { estimateBytes, LruCache } from './lru';
import type { CacheTag } from './tags';
import { tag } from './tags';

/** Manual clock: TTL tests must not depend on wall time. */
function fakeClock(startMs: number): Clock & { advance(ms: number): void } {
  let current = startMs;
  return {
    now: () => new Date(current),
    advance(ms: number) {
      current += ms;
    },
  } as Clock & { advance(ms: number): void };
}

/** Same size, distinct content: a read that answered another key's value would show. */
const filler = (bytes: number, mark = 'x'): string => mark.repeat(bytes);

describe('LruCache byte budget', () => {
  test('evicts least-recently-used entries once the byte budget is exceeded', () => {
    const cache = new LruCache({ maxBytes: 400, defaultTtlMs: 3_600_000 });
    cache.set('a', filler(100, 'a'));
    cache.set('b', filler(100, 'b'));
    cache.set('c', filler(100, 'c'));

    // Touch 'a' so 'b' becomes the eviction victim, not insertion order.
    expect(cache.get('a')?.value).toBe(filler(100, 'a'));
    cache.set('d', filler(100, 'd'));

    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')?.value).toBe(filler(100, 'a'));
    expect(cache.get('c')?.value).toBe(filler(100, 'c'));
    expect(cache.get('d')?.value).toBe(filler(100, 'd'));
    expect(cache.stats().bytes).toBeLessThanOrEqual(400);
    expect(cache.stats().evictions).toBe(1);
  });

  test('bytes accounting returns to zero when every entry is deleted', () => {
    const cache = new LruCache({ maxBytes: 10_000, defaultTtlMs: 3_600_000 });
    cache.set('a', { hello: 'world' });
    cache.set('b', [1, 2, 3]);
    expect(cache.stats().bytes).toBeGreaterThan(0);
    cache.del('a');
    cache.del('b');
    expect(cache.stats().bytes).toBe(0);
    expect(cache.stats().entries).toBe(0);
  });

  test('an entry larger than the whole budget throws X_CACHE_TOO_LARGE', () => {
    const cache = new LruCache({ maxBytes: 64 });
    expect(() => cache.set('big', filler(500))).toThrow(CacheTooLargeError);
    // The failed write must not corrupt accounting.
    expect(cache.stats().bytes).toBe(0);
  });

  // A million `null`s, "no such row", were 64 MiB by their text and over a gigabyte of process.
  test('entries too small to weigh anything are bounded by what holding them costs', () => {
    const cache = new LruCache({ maxBytes: 1024 * 1024, defaultTtlMs: 3_600_000 });
    const fill = (tagsOf: (i: number) => readonly CacheTag[]): number => {
      cache.clear();
      for (let i = 0; i < 20_000; i += 1) cache.set(`k${i}`, null, { tags: tagsOf(i) });
      return cache.stats().entries;
    };
    expect(fill(() => [tag('post')])).toBeLessThan(2_000);
    // A row tag's bucket is a set of its own, so it costs more than one every entry shares.
    expect(fill((i) => [tag('post', `${i}`)])).toBeLessThan(1_000);
    expect(cache.get('k19999')).toBeDefined();
    expect(cache.get('k0')).toBeUndefined();
  });

  test('an entry whose tags alone are over the allowance is refused, and nothing is evicted for it', () => {
    const cache = new LruCache({ maxBytes: 1024 * 1024, defaultTtlMs: 3_600_000 });
    cache.set('older', 1);
    cache.set('list', 'before');
    const rows = Array.from({ length: 2_000 }, (_, id) => tag('post', String(id)));
    const refused = () => cache.set('list', 'after', { tags: rows });
    expect(refused).toThrow('carries 2000 tags');
    expect(cache.keys()).toEqual(['list', 'older']);
    expect(cache.get('list')?.value).toBe('before');
    // The allowance is the budget's, so a larger one takes it.
    const larger = new LruCache({ maxBytes: 4 * 1024 * 1024, defaultTtlMs: 3_600_000 });
    larger.set('list', 'after', { tags: rows });
    expect(larger.get('list')?.value).toBe('after');
  });

  test('a deleted or replaced entry gives its bookkeeping back', () => {
    const cache = new LruCache({ maxBytes: 1024 * 1024, defaultTtlMs: 3_600_000 });
    for (let i = 0; i < 20_000; i += 1) {
      cache.set('same', i, { tags: [tag('post', `${i}`)] });
      cache.set(`gone${i}`, i);
      cache.del(`gone${i}`);
    }
    expect(cache.stats().evictions).toBe(0);
    expect(cache.stats().entries).toBe(1);
  });

  test('a tag list its caller goes on adding to takes out what it put in, and no more', () => {
    const cache = new LruCache({ maxBytes: 1024 * 1024, defaultTtlMs: 3_600_000 });
    const tags: CacheTag[] = [tag('post')];
    cache.set('growing', 1, { tags });
    tags.push(...Array.from({ length: 2_000 }, (_, id) => tag('user', String(id))));
    expect(cache.get('growing')?.tags).toEqual([tag('post')]);
    cache.del('growing');
    // Taken off twice over, the allowance would hold twice as many.
    for (let i = 0; i < 20_000; i += 1) cache.set(`k${i}`, null);
    expect(cache.stats().entries).toBeLessThan(2_500);
  });

  test('a tag record its writer or a reader changes moves no bust off the entry, and none onto the next', () => {
    const cache = new LruCache();
    const given = { entity: 'post', id: '1' };
    cache.set('k', 'tagged', { tags: [given] });
    given.id = '2';
    const held = cache.get('k')?.tags[0];
    expect(held).toEqual(tag('post', '1'));
    // Refused where it is written: the records are one copy for every reader.
    expect(() => Object.assign(held ?? {}, { id: '2' })).toThrow(TypeError);
    cache.del('k');
    cache.set('k', 'untagged');
    expect(cache.invalidateTags([tag('post', '1'), tag('post', '2')])).toEqual([]);
    expect(cache.get('k')?.value).toBe('untagged');
  });

  test('nor does a list a reader goes on adding to, or empties', () => {
    const cache = new LruCache({ maxBytes: 1024 * 1024, defaultTtlMs: 3_600_000 });
    for (let i = 0; i < 1_000; i += 1) {
      cache.set('read', 1, { tags: [tag('post')] });
      // `readonly` is the compiler's word; a caller in JavaScript has never heard it.
      const held = cache.get('read')?.tags as CacheTag[];
      held.length = 0;
      held.push(tag('user', '1'), tag('user', '2'));
      expect(cache.invalidateTags([tag('post')])).toEqual(['read']);
    }
    for (let i = 0; i < 20_000; i += 1) cache.set(`k${i}`, null);
    expect(cache.stats().entries).toBeLessThan(2_500);
  });

  test('a long row id is paid for: it stands in the entry and in the name of its bucket', () => {
    const cache = new LruCache({ maxBytes: 1024 * 1024, defaultTtlMs: 3_600_000 });
    // A search cached under its own query text, as an id.
    const query = (i: number): string => `${i}`.padEnd(5_000, 'x');
    for (let i = 0; i < 1_000; i += 1)
      cache.set(`k${i}`, null, { tags: [tag('search', query(i))] });
    expect(cache.stats().entries).toBeLessThan(110);
    const huge = () => cache.set('huge', null, { tags: [tag('search', 'x'.repeat(2 ** 21))] });
    expect(huge).toThrow('carries 1 tags');
    expect(cache.stats().entries).toBeGreaterThan(50);
  });

  test('entries expire on the injected clock, not wall time', () => {
    const clock = fakeClock(1_000_000);
    const cache = new LruCache({ maxBytes: 10_000, clock, defaultTtlMs: 1_000 });
    cache.set('a', 'v');
    expect(cache.get('a')?.value).toBe('v');
    clock.advance(1_001);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.stats().entries).toBe(0);
  });

  test('clear() resets hit/miss/eviction counters along with entries and bytes', () => {
    const cache = new LruCache({ maxBytes: 400, defaultTtlMs: 3_600_000 });
    cache.set('a', filler(100));
    cache.set('b', filler(100));
    cache.set('c', filler(100));
    expect(cache.get('a')?.value).toBe(filler(100)); // a hit; also re-touches 'a' so 'b' is evicted next
    cache.set('d', filler(100)); // evicts 'b'
    expect(cache.get('b')).toBeUndefined(); // a miss
    const before = cache.stats();
    expect(before.evictions).toBeGreaterThan(0);
    expect(before.hits).toBeGreaterThan(0);
    expect(before.misses).toBeGreaterThan(0);

    cache.clear();

    expect(cache.stats()).toEqual({
      entries: 0,
      bytes: 0,
      maxBytes: 400,
      hits: 0,
      misses: 0,
      evictions: 0,
    });
  });
});

describe('LruCache tag invalidation', () => {
  test('invalidating a tag drops only entries carrying that tag', () => {
    const cache = new LruCache({ maxBytes: 10_000, defaultTtlMs: 3_600_000 });
    cache.set('post:list', ['a'], { tags: [tag('post')] });
    cache.set('post:1', { id: '1' }, { tags: [tag('post', '1')] });
    cache.set('post:2', { id: '2' }, { tags: [tag('post', '2')] });
    cache.set('user:list', ['u'], { tags: [tag('user')] });
    cache.set('untagged', 'keep');

    const removed = cache.invalidateTags([tag('post', '1')]);

    expect([...removed].sort()).toEqual(['post:1', 'post:list']);
    expect(cache.get('post:2')?.value).toEqual({ id: '2' });
    expect(cache.get('user:list')?.value).toEqual(['u']);
    expect(cache.get('untagged')?.value).toBe('keep');
  });

  test('invalidating a collection tag sweeps every row of that entity', () => {
    const cache = new LruCache({ maxBytes: 10_000, defaultTtlMs: 3_600_000 });
    cache.set('post:1', 1, { tags: [tag('post', '1')] });
    cache.set('post:2', 2, { tags: [tag('post', '2')] });
    cache.set('user:1', 3, { tags: [tag('user', '1')] });

    const removed = cache.invalidateTags([tag('post')]);

    expect([...removed].sort()).toEqual(['post:1', 'post:2']);
    expect(cache.get('user:1')?.value).toBe(3);
  });

  test('overwriting a key re-indexes its tags so the stale tag no longer matches', () => {
    const cache = new LruCache({ maxBytes: 10_000, defaultTtlMs: 3_600_000 });
    cache.set('k', 1, { tags: [tag('post', '1')] });
    cache.set('k', 2, { tags: [tag('user', '9')] });

    expect(cache.invalidateTags([tag('post')])).toEqual([]);
    expect(cache.get('k')?.value).toBe(2);
    expect(cache.invalidateTags([tag('user')])).toEqual(['k']);
  });
});

describe('estimateBytes', () => {
  test('measures utf-8 length, not code units', () => {
    expect(estimateBytes('abc')).toBe(3);
    expect(estimateBytes('€')).toBe(3);
    expect(estimateBytes(new Uint8Array(16))).toBe(16);
  });
});

describe('the one TTL rule', () => {
  // `0` used to be "never expires" here and `EX 1` — one second — in the Redis tier, so a stack
  // holding both answered differently depending on which one hit. Neither is what a caller
  // writing `0` means, so no tier resolves it.
  test('a ttlMs that is not positive and finite is refused, not reinterpreted', () => {
    const cache = new LruCache({ maxBytes: 10_000 });
    for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(codeOf(() => cache.set('k', 1, { ttlMs }))).toBe('X_CACHE_TTL_INVALID');
    }
    expect(cache.get('k')).toBeUndefined();
  });

  /**
   * Moved from the first WRITE to the construction: a default nobody can spend is a defect in the
   * config line that set it, and refusing it on the write reported it one caller too late — as
   * `X_CACHE_TTL_INVALID` on a `set` whose own `ttlMs` was fine.
   */
  test('a tier default that is not a usable duration is refused where it is declared', () => {
    for (const defaultTtlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(codeOf(() => new LruCache({ maxBytes: 10_000, defaultTtlMs }))).toBe(
        'X_CACHE_LIMIT_INVALID',
      );
    }
    expect(new LruCache({ maxBytes: 10_000, defaultTtlMs: 1_000 }).stats().entries).toBe(0);
  });

  test('a refused overwrite leaves the entry it would have replaced', () => {
    // The reject used to land after the unlink, so `set(k, v, { ttlMs: 0 })` on a live key both
    // threw AND dropped the good value — a validation error that mutates is a second bug.
    const cache = new LruCache({ maxBytes: 10_000, clock: fakeClock(1_000) });
    cache.set('k', 'kept', { ttlMs: 5_000 });
    expect(codeOf(() => cache.set('k', 'rejected', { ttlMs: 0 }))).toBe('X_CACHE_TTL_INVALID');
    expect(cache.get<string>('k')?.value).toBe('kept');
    expect(cache.stats().entries).toBe(1);
  });

  test('every entry therefore carries a finite expiry the stack can read', () => {
    const clock = fakeClock(1_000);
    // `rng: () => 0` is the full lease: the TTL spread is on by default, so an exact expiry is
    // only assertable with the roll pinned — see `assertTtl` in `tiers.ts`.
    const cache = new LruCache({ maxBytes: 10_000, clock, rng: () => 0 });
    cache.set('k', 1, { ttlMs: 5_000 });
    expect(cache.get('k')?.expiresAt).toBe(6_000);
    clock.advance(5_000);
    expect(cache.get('k')).toBeUndefined();
  });
});

describe('the TTL spread', () => {
  // 40,000 keys warmed by one rolling restart share one lease and therefore one expiry instant.
  // Five minutes later they all miss inside the same 30-second window.
  test('a lease is shortened by up to jitterFraction, never lengthened', () => {
    const clock = fakeClock(0);
    const highest = new LruCache({ maxBytes: 10_000, clock, rng: () => 0 });
    const lowest = new LruCache({ maxBytes: 10_000, clock, rng: () => 1 });
    highest.set('k', 1, { ttlMs: 60_000 });
    lowest.set('k', 1, { ttlMs: 60_000 });

    expect(highest.get('k')?.expiresAt).toBe(60_000);
    expect(lowest.get('k')?.expiresAt).toBe(57_000);
  });

  test('two keys written in the same millisecond do not expire in the same one', () => {
    const clock = fakeClock(0);
    const rolls = [0.1, 0.9];
    let next = 0;
    const cache = new LruCache({
      maxBytes: 10_000,
      clock,
      rng: () => rolls[next++ % rolls.length] ?? 0,
    });
    cache.set('a', 1, { ttlMs: 60_000 });
    cache.set('b', 1, { ttlMs: 60_000 });

    expect(cache.get('a')?.expiresAt).not.toBe(cache.get('b')?.expiresAt);
  });

  test('jitterFraction: 0 turns the spread off for a test that needs an exact lease', () => {
    const clock = fakeClock(0);
    const cache = new LruCache({ maxBytes: 10_000, clock, jitterFraction: 0, rng: () => 1 });
    cache.set('k', 1, { ttlMs: 60_000 });
    expect(cache.get('k')?.expiresAt).toBe(60_000);
  });
});

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'no-code';
  }
  return 'no-throw';
}

/**
 * `maxBytes` is an `lruTier({ maxBytes })` option — `CacheTooLargeError`'s own `fix:` says so —
 * which makes it a value that can arrive as `Number(process.env.CACHE_MAX_BYTES)`. `NaN` is not nullish, so `??`
 * passes it through, and every comparison it then reaches answers FALSE: the too-large refusal
 * never fires and, worse, `while (bytes > maxBytes)` never evicts. A cache that never evicts is
 * an unbounded `Map` keyed by whatever the app caches, which is the one failure this class exists
 * to prevent. `assertTtl` in `tiers.ts` has screened the sibling knob from the start.
 */
describe('LruCache refuses a byte budget that is not a budget', () => {
  test('NaN is refused at construction, not silently turned into "never evict"', () => {
    expect(() => new LruCache({ maxBytes: Number.NaN })).toThrow(/X_CACHE_LIMIT_INVALID/);
  });

  test('zero, negative and Infinity are refused too', () => {
    expect(() => new LruCache({ maxBytes: 0 })).toThrow(/X_CACHE_LIMIT_INVALID/);
    expect(() => new LruCache({ maxBytes: -1 })).toThrow(/X_CACHE_LIMIT_INVALID/);
    expect(() => new LruCache({ maxBytes: Number.POSITIVE_INFINITY })).toThrow(
      /X_CACHE_LIMIT_INVALID/,
    );
  });

  test('the refusal names the value and pastes the corrected constructor option', () => {
    let caught: unknown;
    try {
      new LruCache({ maxBytes: Number.NaN });
    } catch (thrown) {
      caught = thrown;
    }
    expect(isUltimateError(caught)).toBe(true);
    expect((caught as UltimateError).code).toBe('X_CACHE_LIMIT_INVALID');
    expect((caught as UltimateError).cause).toContain('NaN');
    expect((caught as UltimateError).fix).toStartWith('{ maxBytes: 10_000 }');
    expect((caught as UltimateError).fix).toContain('lruTier(...)');
    // The rung a boot builds has no call of the app's to edit: the fix names where one goes.
    expect((caught as UltimateError).fix).toContain(
      'cacheTiers: [lruTier({ maxBytes: 10_000 })] in apps/web/runtime.ts',
    );
    expect((caught as UltimateError).fix).not.toContain('lru.maxBytes in app.config.ts');
  });

  // `defaultTtlMs` is the one limit with a second home: the boot passes `config.cache.defaultTtlMs`
  // into the rungs it builds, so a fix calling it "never an app.config.ts key" sent the operator
  // away from the line that set it.
  test('a refused defaultTtlMs names app.config.ts too, where the boot read it from', () => {
    let caught: unknown;
    try {
      new LruCache({ defaultTtlMs: Number.NaN });
    } catch (thrown) {
      caught = thrown;
    }
    const fix = (caught as UltimateError).fix;
    expect((caught as UltimateError).code).toBe('X_CACHE_LIMIT_INVALID');
    expect(fix).toContain('cache.defaultTtlMs in app.config.ts');
    expect(fix).not.toContain('never an app.config.ts key');
  });

  test('the default and an ordinary budget still construct', () => {
    expect(() => new LruCache()).not.toThrow();
    expect(new LruCache({ maxBytes: 1 }).stats().maxBytes).toBe(1);
  });
});

describe('estimateBytes walks a Map and a Set', () => {
  // `JSON.stringify(new Map(...))` is `{}`: two bytes for a collection of any size, so a tier
  // budgeted in bytes held as many of them as memory allowed and never evicted one.
  test('a Map costs its entries, not two bytes', () => {
    const map = new Map([['key', 'x'.repeat(1000)]]);
    expect(estimateBytes(map)).toBeGreaterThan(1000);
  });

  test('a Set costs its members', () => {
    expect(estimateBytes(new Set(['x'.repeat(1000)]))).toBeGreaterThan(1000);
  });

  test('one nested inside an object, an array or another collection is walked too', () => {
    const big = 'x'.repeat(1000);
    expect(estimateBytes({ rows: new Map([['a', big]]) })).toBeGreaterThan(1000);
    expect(estimateBytes([new Set([big])])).toBeGreaterThan(1000);
    const nested = new Map([['outer', new Map([['inner', new Set([big])]])]]);
    expect(estimateBytes(nested)).toBeGreaterThan(1000);
  });

  test('a Map over the budget is refused by the cache that used to take it', () => {
    const cache = new LruCache({ maxBytes: 100 });
    expect(() => cache.set('k', new Map([['a', 'x'.repeat(500)]]))).toThrow(CacheTooLargeError);
  });

  test('a plain value still measures what it always did', () => {
    expect(estimateBytes({ a: 1 })).toBe(7);
    expect(estimateBytes(undefined)).toBe(0);
  });
});

describe('estimateBytes counts without encoding', () => {
  // Every `set` used to copy its whole payload through `TextEncoder.encode` only to read the
  // length off the copy. The count is the code units; the copy is waste.
  test('a string, a JSON value and an LRU write allocate no encoded copy', () => {
    const encode = spyOn(TextEncoder.prototype, 'encode');
    try {
      expect(estimateBytes('héllo 😀')).toBe(11);
      expect(estimateBytes({ a: 'é' })).toBe(10);
      new LruCache().set('ké', 'x'.repeat(100));
      expect(encode).toHaveBeenCalledTimes(0);
    } finally {
      encode.mockRestore();
    }
  });
});
