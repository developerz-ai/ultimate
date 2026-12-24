// `stack.write()` is several awaits long, and a bust or a second write that lands between two of
// them was undone by the rung still in the air: the value came back out of the far tier for its
// whole lease, under a report saying `errors: []`. Deferred promises order every race here; the
// fleet half needs no gate, because another replica's bust reaches this process through Redis alone.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { invalidateTags, isolateTiers, registerTier, resetTiers } from './invalidate';
import { lruTier } from './lru';
import { fakeRedis, tierFor } from './redis-fake-fixture';
import { declareTags, isolateDeclaredTags, tag } from './tags';
import type { CacheEntry, CacheSetOptions, CacheTier, TierInvalidation } from './tiers';
import { cacheStack } from './tiers';

const restoreTiers = isolateTiers();
const restoreTags = isolateDeclaredTags();
declareTags(['post']);
afterAll(() => {
  restoreTiers();
  restoreTags();
});
beforeEach(() => resetTiers());

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A shared tier whose FIRST `set` is held on the wire: it lands when the test releases it. */
function slowFirstSet(): CacheTier & {
  readonly store: Map<string, CacheEntry<unknown>>;
  readonly sending: Promise<void>;
  land(): void;
} {
  const store = new Map<string, CacheEntry<unknown>>();
  const sending = deferred();
  const gate = deferred();
  let sets = 0;
  return {
    name: 'redis',
    store,
    sending: sending.promise,
    land: gate.resolve,
    get: <T>(key: string) => Promise.resolve(store.get(key) as CacheEntry<T> | undefined),
    async set<T>(key: string, value: T, options?: CacheSetOptions) {
      sets += 1;
      if (sets === 1) {
        sending.resolve();
        await gate.promise;
      }
      store.set(key, { value, tags: options?.tags ?? [] });
    },
    del(key: string) {
      store.delete(key);
      return Promise.resolve();
    },
    invalidateTags(): Promise<TierInvalidation> {
      const keys = [...store.keys()];
      store.clear();
      return Promise.resolve({ tier: 'redis', keys });
    },
  };
}

const OWNED = { ttlMs: 60_000, tags: [tag('post', '1')] };

describe('a write another invalidation overtook', () => {
  test('a tag bust during the far set wins: no tier keeps the pre-bust value', async () => {
    const lru = lruTier({ rng: () => 0 });
    const far = slowFirstSet();
    registerTier(lru);
    registerTier(far);
    const stack = cacheStack([lru, far]);

    const write = stack.write('post:1', 'STALE', OWNED);
    await far.sending;
    expect((await invalidateTags([tag('post', '1')])).errors).toEqual([]);
    far.land();
    await write;

    expect(far.store.has('post:1')).toBe(false);
    expect(lru.cache.get('post:1')).toBeUndefined();
    expect(await stack.read('post:1', () => Promise.resolve('FRESH'), OWNED)).toBe('FRESH');
  });

  test('a second write of the key is never replaced by the first one landing late', async () => {
    const lru = lruTier({ rng: () => 0 });
    const far = slowFirstSet();
    const stack = cacheStack([lru, far]);

    const first = stack.write('post:1', 'v1', OWNED);
    await far.sending;
    await stack.write('post:1', 'v2', OWNED);
    far.land();
    await first;

    // A miss is an answer the origin corrects; `v1` in the tier every replica reads is not.
    expect(await stack.read('post:1', () => Promise.resolve('v2'), OWNED)).toBe('v2');
    expect(far.store.get('post:1')?.value).toBe('v2');
  });

  test('a drop during the far set wins too', async () => {
    const lru = lruTier({ rng: () => 0 });
    const far = slowFirstSet();
    const stack = cacheStack([lru, far]);

    const write = stack.write('post:1', 'STALE', OWNED);
    await far.sending;
    await stack.drop('post:1');
    far.land();
    await write;

    expect(far.store.has('post:1')).toBe(false);
  });

  test('a bust on ANOTHER replica, which this process never hears of, wins', async () => {
    const client = fakeRedis();
    const lru = lruTier({ rng: () => 0 });
    const shared = tierFor(client);
    const landed: CacheTier = {
      ...shared,
      // The other replica busts after this write began and before its `SET` is on the server.
      async set<T>(key: string, value: T, options?: CacheSetOptions) {
        await tierFor(client).invalidateTags([tag('post', '1')]);
        await shared.set(key, value, options);
      },
    };
    await cacheStack([lru, landed]).write('post:1', 'STALE', OWNED);

    expect(await client.get('x:c:post:1')).toBeNull();
    expect(lru.cache.get('post:1')).toBeUndefined();
  });
});

describe('a write nothing overtook', () => {
  test('lands in every tier, the shared one included', async () => {
    const client = fakeRedis();
    const lru = lruTier({ rng: () => 0 });
    await cacheStack([lru, tierFor(client)]).write('post:1', 'v1', OWNED);

    expect(lru.cache.get<string>('post:1')?.value).toBe('v1');
    expect(await client.get('x:c:post:1')).not.toBeNull();
  });

  test('a bust of another row leaves it alone', async () => {
    const lru = lruTier({ rng: () => 0 });
    const far = slowFirstSet();
    const stack = cacheStack([lru, far]);

    const write = stack.write('post:1', 'v1', OWNED);
    await far.sending;
    await invalidateTags([tag('post', '2')]);
    far.land();
    await write;

    expect(far.store.get('post:1')?.value).toBe('v1');
    expect(lru.cache.get<string>('post:1')?.value).toBe('v1');
  });

  test('the near tier holds it before the shared tier is asked anything', async () => {
    const lru = lruTier({ rng: () => 0 });
    const far = slowFirstSet();
    const write = cacheStack([lru, { ...far, fence: () => new Promise(() => undefined) }]).write(
      'post:1',
      'v1',
      OWNED,
    );
    await Promise.resolve();

    // A Redis that hangs must not hold this process's own copy back.
    expect(lru.cache.get<string>('post:1')?.value).toBe('v1');
    void write;
  });
});
