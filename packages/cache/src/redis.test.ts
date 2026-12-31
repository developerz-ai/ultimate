// The tier's own behaviour: what it stores, what it reads back, what lease it spends and which
// namespace it spends it in. The tag -> keys bookkeeping is invisible from the outside — a bucket
// written wrong leaves keys no tag can ever reach again — so a fake Redis records every command
// and the wire traffic is the assertion. Its ORDERING guarantees are `redis-ordering.test.ts`'s
// subject, the bucket bound `redis-tag-bound.test.ts`'s, and what the lease script actually does
// is `redis.live.test.ts`'s.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { lruTier } from './lru';
import type { RedisLike } from './redis';
import { namespaceFor, redisTier, usesDefaultRedisClient } from './redis';
import { bucketsJoined, bucketsRead, fakeRedis, keysOf, tierFor } from './redis-fake-fixture';
import { bumpGenerations } from './redis-fence';
import { tag } from './tags';
import { cacheStack } from './tiers';
import { CACHE_CODEC_MARK } from './value-codec';

describe('redisTier', () => {
  test('is named "redis"', () => {
    const tier = tierFor(fakeRedis());
    expect(tier.name).toBe('redis');
  });

  test('set then get round-trips the value', async () => {
    const tier = tierFor(fakeRedis());
    await tier.set('feed', { a: 1 });
    const entry = await tier.get<{ a: number }>('feed');
    expect(entry?.value).toEqual({ a: 1 });
  });

  test('get on a missing key resolves undefined', async () => {
    const tier = tierFor(fakeRedis());
    expect(await tier.get('missing')).toBeUndefined();
  });

  test('get on unparseable stored JSON resolves undefined, never throws', async () => {
    const client = fakeRedis();
    await client.set('x:c:badkey', 'not json');
    const tier = tierFor(client);
    await expect(tier.get('badkey')).resolves.toBeUndefined();
  });

  test("set with tags joins the tag's own bucket and the entity index", async () => {
    // Two buckets with two different jobs. `x:t2:{post}:1` is the tag, and a bust of exactly that
    // tag reads it; `x:e2:{post}` is `LruCache`'s `entityIndex`, and only a COLLECTION bust reads
    // it. Joining `x:t2:{post}` here instead — one key doing both jobs — is what made a bust of
    // `tag('post','1')` return every post-tagged key in the store. See `tier-parity.test.ts`.
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('post-1', { title: 'hi' }, { tags: [tag('post', '1')] });

    const joins = client.sent.filter((entry) => entry[0] === 'ZADD');
    expect(joins.map((entry) => [entry[1], entry[3]])).toEqual([
      ['x:t2:{post}:1', 'x:c:post-1'],
      ['x:e2:{post}', 'x:c:post-1'],
    ]);
  });

  test('set with an id-less tag joins the collection tag AND the entity index', async () => {
    // The bare collection tag needs both too: `x:t2:{user}` is what a ROW bust of that entity
    // reads (a row bust must still kill the lists), `x:e2:{user}` is what a collection bust reads.
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('users', ['u'], { tags: [tag('user')] });

    expect(bucketsJoined(client.sent)).toEqual(['x:t2:{user}', 'x:e2:{user}']);
  });

  // The lease is spent in MILLISECONDS, exactly as the LRU tier holds it. `EX` with a `Math.ceil`
  // honoured a 1,001ms lease as 2s — favouring staleness, which is the opposite of what the jitter
  // machinery beside it protects, and it made two tiers of one stack disagree about when the same
  // entry dies. The tag buckets keep whole seconds: rounding a bucket's lease UP is correct,
  // because it has to outlive every member it holds.
  test('set spends the ttl in milliseconds, unrounded', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('k', 'v', { ttlMs: 500 });

    const setCall = client.sent.find((entry) => entry[0] === 'SET');
    // The codec's mark, then the JSON: only marked text is revived on the way back.
    expect(setCall).toEqual([
      'SET',
      'x:c:k',
      `${CACHE_CODEC_MARK}${JSON.stringify({ v: 'v', t: [] })}`,
      'PX',
      '500',
    ]);
  });

  test('a sub-second remainder is not rounded up into staleness', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('k', 'v', { ttlMs: 1_001 });

    const setCall = client.sent.find((entry) => entry[0] === 'SET');
    expect(setCall?.[4]).toBe('1001');
  });

  test('set with no ttlMs uses the default TTL (300_000ms -> PX 300000)', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('k', 'v');

    const setCall = client.sent.find((entry) => entry[0] === 'SET');
    expect(setCall?.[3]).toBe('PX');
    expect(setCall?.[4]).toBe('300000');
  });

  test('a custom defaultTtlMs passed to redisTier is honoured', async () => {
    const client = fakeRedis();
    const tier = tierFor(client, { defaultTtlMs: 5_000 });
    await tier.set('k', 'v');

    const setCall = client.sent.find((entry) => entry[0] === 'SET');
    expect(setCall?.[4]).toBe('5000');
  });

  test('del sends DEL for the value key only, not the tag buckets', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('k', 'v', { tags: [tag('post', '1')] });
    client.sent.length = 0;

    await tier.del('k');

    expect(client.sent).toEqual([['DEL', 'x:c:k']]);
  });

  test('invalidateTags([]) short-circuits without a single command', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);

    const result = await tier.invalidateTags([]);

    expect(result).toEqual({ tier: 'redis', keys: [] });
    expect(client.sent).toEqual([]);
  });

  test('invalidateTags removes the value and returns the unprefixed key', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', ['a'], { tags: [tag('post', '1')] });
    // A row bust reads the row's bucket and the collection's; give 'feed' a seat in both so the
    // two reads return it twice.
    await tier.set('feed', ['a'], { tags: [tag('post', '1'), tag('post')] });

    const result = await tier.invalidateTags([tag('post', '1')]);

    expect(result.tier).toBe('redis');
    // Deduped before it is deleted and reported, or the `/_x` panel overstates what cleared.
    expect(result.keys).toEqual(['feed']);
    expect(await tier.get('feed')).toBeUndefined();
  });

  // A tag's wire form splits at its first colon, so read back `shop:post` is the row `post` of `shop`.
  test.each([tag('shop:post'), tag('shop:post', '1')])(
    'an entry whose entity holds a colon is a hit until its tag is busted: %o',
    async (owned) => {
      const client = fakeRedis();
      let loads = 0;
      const read = () =>
        cacheStack([tierFor(client)]).read('feed', async () => ++loads, { tags: [owned] });
      expect([await read(), await read(), await read()]).toEqual([1, 1, 1]);
      await tierFor(client).invalidateTags([owned]);
      expect([await read(), await read()]).toEqual([2, 2]);
    },
  );

  test.each([[[tag('post'), tag('post', '1')]], [[tag('post', '1'), tag('post')]]])(
    'an entry of a collection and one of its rows is overtaken by any other row: %o',
    async (tags) => {
      const client = fakeRedis();
      await tierFor(client).set('feed', 'rows', { tags });
      // The generations alone, as a bust leaves them that died before it deleted anything.
      await bumpGenerations(client, 'x', [tag('post', '2')]);
      expect(await tierFor(client).get('feed')).toBeUndefined();
    },
  );

  test('an entry with a tag its fill never sampled is a miss', async () => {
    const tier = tierFor(fakeRedis());
    const fence = await tier.fence?.({ tags: [tag('post')] });
    await tier.set('sampled', 'rows', { tags: [tag('post')] }, fence);
    await tier.set('wider', 'rows', { tags: [tag('post'), tag('user')] }, fence);
    expect((await tier.get('sampled'))?.value).toBe('rows');
    expect(await tier.get('wider')).toBeUndefined();
  });

  test('every value key leaves as its own single-key UNLINK, never a blocking DEL', async () => {
    // One key per command is slot-local on Redis Cluster and Dragonfly whatever the member's hash
    // slot; `UNLINK` frees the value off the server's main thread.
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', ['a'], { tags: [tag('post', '1')] });
    client.sent.length = 0;

    await tier.invalidateTags([tag('post', '1')]);

    for (const command of client.sent) expect(keysOf(command)).toHaveLength(1);
    expect(client.sent.filter((entry) => entry[0] === 'UNLINK')).toEqual([['UNLINK', 'x:c:feed']]);
    expect(client.sent.some((entry) => entry[0] === 'DEL' || entry[0] === 'EVAL')).toBe(false);
  });

  test('invalidateTags drops a bucket an earlier tag already claimed', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', ['a'], { tags: [tag('post', '1')] });
    client.sent.length = 0;

    await tier.invalidateTags([tag('post', '1'), tag('post', '2')]);

    // Both rows read the collection tag's bucket; the second does not read it again.
    const reads = client.sent.filter((entry) => entry[0] === 'ZSCAN');
    expect(reads.map((entry) => entry[1])).toEqual([
      'x:t2:{post}:1',
      'x:t2:{post}',
      'x:t2:{post}:2',
    ]);
    expect(bucketsRead(client.sent)).toHaveLength(reads.length);
  });

  test('get reports the remaining lease as expiresAt, read from PTTL', async () => {
    const client = fakeRedis();
    const tier = tierFor(client, { clock: frozenClock(10_000) });
    await tier.set('k', 'v', { ttlMs: 5_000 });

    expect((await tier.get('k'))?.expiresAt).toBe(15_000);
    // Asked alongside the GET, on the value key — never on the tag buckets.
    expect(client.sent.filter((entry) => entry[0] === 'PTTL')).toEqual([['PTTL', 'x:c:k']]);
  });

  // Its tag named, the generations are asked beside the value; not named, once it is read.
  test.each([
    ['beside it', [tag('post')]],
    ['after it', []],
  ])('the time its generations take to answer, %s, is off the lease', async (_when, tags) => {
    const client = fakeRedis();
    const clock = frozenClock(10_000);
    await tierFor(client, { clock }).set('k', 'v', { ttlMs: 5_000, tags: [tag('post')] });
    const slow: RedisLike = {
      ...client,
      send: async (command, args) => {
        if (command === 'MGET') {
          // The value and its lease are here by now, and time passes before this answer is.
          await new Promise<void>((resolve) => setImmediate(resolve));
          clock.advance(4_000);
        }
        return client.send(command, args);
      },
    };
    const before = clock.now().getTime();
    const entry = await tierFor(slow, { clock }).get('k', tags);
    expect(clock.now().getTime()).toBeGreaterThan(before);
    expect(entry?.expiresAt).toBe(before + 5_000);
  });

  test('a stored key with no expiry reports no expiresAt', async () => {
    // PTTL answers -1 for a key that exists without a lease (one written outside this tier);
    // `-1` is a sentinel, not one millisecond ago, so the entry must report no expiry at all.
    const client = fakeRedis();
    await client.set('x:c:leaseless', JSON.stringify({ v: 'v', t: [] }));
    const tier = tierFor(client, { clock: frozenClock(10_000) });

    const entry = await tier.get('leaseless');
    expect(entry?.value).toBe('v');
    expect(entry?.expiresAt).toBeUndefined();
  });

  test('promotion out of redis carries the REMAINING lease into the LRU, not the caller ttl', async () => {
    // The cross-tier expiry contract, end to end: without `expiresAt` on the redis hit the stack
    // can only promote on `setOptions.ttlMs`, so a row one second from expiry gets a fresh five
    // minutes in the LRU on every read and the closer tier outlives the entry it copied.
    const client = fakeRedis();
    const clock = frozenClock(10_000);
    const lru = lruTier({ clock, rng: () => 0 });
    const stack = cacheStack([lru, tierFor(client, { clock })], { clock });
    await tierFor(client, { clock }).set('k', 'v', { ttlMs: 5_000 });

    expect(await stack.read('k', () => Promise.resolve('loaded'), { ttlMs: 300_000 })).toBe('v');
    expect(lru.cache.get('k')?.expiresAt).toBe(15_000);
  });
});

// Which build a value belongs to, and who a bust reaches: `redis-builds.test.ts`.
describe('namespaceFor', () => {
  test('names no build, so every build is under it; null and empty are the bare prefix', () => {
    expect(namespaceFor('x', undefined)).toBe('x:dev');
    expect(namespaceFor('app', 'abc123')).toBe('app:abc123');
    expect(namespaceFor('x', null)).toBe('x');
    expect(namespaceFor('x', '')).toBe('x');
  });
});

describe('the redis lease is spread', () => {
  test('the default jitter shortens PX, and rng() === 0 is the full lease', async () => {
    const full = fakeRedis();
    const shaved = fakeRedis();
    await redisTier({ client: full, buildId: null, rng: () => 0 }).set('k', 'v');
    await redisTier({ client: shaved, buildId: null, rng: () => 1 }).set('k', 'v');

    expect(full.sent.find((entry) => entry[0] === 'SET')?.[4]).toBe('300000');
    // 5% of 300s, in the milliseconds the spread was computed in — a whole-second `EX` could not
    // have carried a shave finer than a second, which is the other half of the rounding defect.
    expect(shaved.sent.find((entry) => entry[0] === 'SET')?.[4]).toBe('285000');
  });

  test('jitterFraction: 0 turns it off', async () => {
    const client = fakeRedis();
    await redisTier({ client, buildId: null, jitterFraction: 0, rng: () => 1 }).set('k', 'v');
    expect(client.sent.find((entry) => entry[0] === 'SET')?.[4]).toBe('300000');
  });
});

// The boot cannot read a tier's options, and it owes an operator one line when a rung it was handed
// will dial the local default because no Redis URL is set.
describe('usesDefaultRedisClient', () => {
  test('true for a tier built with no client, false for one handed its own', () => {
    expect(usesDefaultRedisClient(redisTier({ maxValueBytes: 2_048 }))).toBe(true);
    expect(usesDefaultRedisClient(redisTier({ client: fakeRedis() }))).toBe(false);
  });

  test('false for a tier that is not this factory, whatever its name', () => {
    expect(usesDefaultRedisClient(lruTier())).toBe(false);
    expect(usesDefaultRedisClient({ ...redisTier(), name: 'redis' })).toBe(false);
  });
});
