// The cache tier conformance suite over the request memo and the LRU, and the proof it can fail: a
// tier whose row bust reads the whole entity, and one that hands every reader one live object.

import { describe, expect, test } from 'bun:test';
import type { CacheTier } from '@ultimat3/cache';
import { lruTier, memoTier } from '@ultimat3/cache';
import { ctxOf, frozenClock, runWithContext } from '@ultimat3/core';
import { CACHE_TIER_CHECKS, cacheTierConformance } from './cache-tier-conformance';
import { behavesLike } from './shared-examples';
import { testName } from './test-types';

describe(testName('unit', 'the request memo tier'), () => {
  behavesLike(cacheTierConformance, () => memoTier());
});

describe(testName('unit', 'the lru tier'), () => {
  behavesLike(cacheTierConformance, () => lruTier({ rng: () => 0 }));
});

const check = (name: string) => {
  const found = CACHE_TIER_CHECKS.find((each) => each.name.startsWith(name));
  if (found === undefined) return expect.unreachable(`no conformance check named ${name}`);
  return found;
};

const inRequest = (run: () => Promise<void>): Promise<void> => runWithContext(ctxOf(), run);

describe(testName('unit', 'a tier that breaks the contract fails conformance'), () => {
  test('a row bust that reads "everything of the entity"', async () => {
    const inner = lruTier({ rng: () => 0 });
    const coarse: CacheTier = {
      ...inner,
      invalidateTags: (tags) => inner.invalidateTags(tags.map((each) => ({ entity: each.entity }))),
    };
    const row = check('a ROW bust');
    await inRequest(async () => {
      await expect(row.run(coarse)).rejects.toThrow();
      await row.run(lruTier({ rng: () => 0 }));
    });
  });

  test('a tier that never lets an entry go', async () => {
    const forever = lruTier({ rng: () => 0, clock: frozenClock(0) });
    const expiry = check('an entry is a hit until its ttl');
    await inRequest(async () => {
      await expect(expiry.run(forever)).rejects.toThrow();
      const inner = lruTier({ rng: () => 0 });
      const keepsLong: CacheTier = {
        ...inner,
        get: (key) => inner.get(key),
        invalidateTags: (tags) => inner.invalidateTags(tags),
        set: (key, value, options) =>
          inner.set(key, value, {
            ...options,
            ...((options?.ttlMs ?? 0) > 1_000 ? { ttlMs: 1e12 } : {}),
          }),
      };
      await expect(expiry.run(keepsLong)).rejects.toThrow();
      // Nor one that keeps no long entry at all, which a miss at the end cannot tell from an expiry.
      const dropsLong: CacheTier = {
        ...inner,
        set: async (key, value, options) => {
          if ((options?.ttlMs ?? 0) <= 1_000) await inner.set(key, value, options);
        },
      };
      await expect(expiry.run(dropsLong)).rejects.toThrow();
      // Nor one that lets a long entry go with the short one, behind a memo that hides it here.
      const memo = memoTier();
      const memoized: CacheTier = {
        ...inner,
        get: async <T>(key: string) => (await memo.get<T>(key)) ?? (await inner.get<T>(key)),
        set: async (key, value, options) => {
          await memo.set(key, value, options);
          await inner.set(key, value, { ...options, ttlMs: Math.min(options?.ttlMs ?? 500, 500) });
        },
      };
      await expect(expiry.run(memoized)).rejects.toThrow();
      await expiry.run(lruTier({ rng: () => 0 }));
      await expiry.run(memoTier());
    });
  }, 20_000);

  test('a tier that keeps the caller’s object by reference', async () => {
    const held = new Map<string, unknown>();
    const inner = lruTier({ rng: () => 0 });
    const byReference: CacheTier = {
      ...inner,
      async get<T>(key: string) {
        return held.has(key) ? { value: held.get(key) as T, tags: [] } : undefined;
      },
      async set(key, value) {
        held.set(key, value);
      },
    };
    const shared = check('mutating the written object');
    await inRequest(async () => {
      await expect(shared.run(byReference)).rejects.toThrow();
      await shared.run(memoTier());
    });
  });

  test('every check has a name of its own', () => {
    const names = CACHE_TIER_CHECKS.map((each) => each.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
