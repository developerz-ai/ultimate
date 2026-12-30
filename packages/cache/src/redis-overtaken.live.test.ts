// Two servers over one REAL Redis, and a bust held between moving its generation and deleting the
// values. The order is forced, never timed: `redis-fence.test.ts` proves the same on the fake, and
// this proves the server and Bun's client answer the pipelined reads the way the fake does.
//
// Skips unless `TEST_REDIS_URL` is set (`docker/test-services.env`).

import { afterAll, describe, expect, test } from 'bun:test';
import { lruTier } from './lru';
import type { RedisLike } from './redis';
import { redisTier } from './redis';
import { tag } from './tags';
import { cacheStack } from './tiers';
import { decodeCacheValue } from './value-codec';

const url = Bun.env['TEST_REDIS_URL'];
const hasRedis = typeof url === 'string' && url.length > 0;
const PREFIX = `xovertaken-${crypto.randomUUID()}`;
const FEED = { ttlMs: 60_000, tags: [tag('post')] };

describe.skipIf(!hasRedis)('live · redis · an entry a bust has overtaken', () => {
  const opened: Bun.RedisClient[] = [];
  const connect = (): Bun.RedisClient => {
    const client = new Bun.RedisClient(url ?? '');
    opened.push(client);
    return client;
  };
  const tierOn = (client: RedisLike) =>
    redisTier({ client, prefix: PREFIX, buildId: null, rng: () => 0, commandTimeoutMs: 5_000 });

  /** A server whose `command` waits for `release()`; everything before it has really run. */
  const heldAt = (command: string) => {
    const client = connect();
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const held: RedisLike = {
      get: (key) => client.get(key),
      set: (key, value) => client.set(key, value),
      send: async (sent, args) => {
        if (sent === command) {
          reached.resolve();
          await gate.promise;
        }
        return (await client.send(sent, args)) as unknown;
      },
    };
    return { held, reached: reached.promise, release: () => gate.resolve() };
  };

  /** What the server holds under `key`, whoever would be answered with it. */
  const stored = async (key: string): Promise<unknown> => {
    const raw = await connect().get(`${PREFIX}:c:${key}`);
    return raw === null ? undefined : (decodeCacheValue(raw) as { readonly v: unknown }).v;
  };

  afterAll(async () => {
    const client = opened[0] ?? connect();
    const found = (await client.send('KEYS', [`${PREFIX}:*`])) as unknown;
    for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
    for (const each of opened) each.close();
  });

  test('goes into no other entry, on this server or the next, and the bust still clears it', async () => {
    const reader = connect();
    await cacheStack([tierOn(reader)]).read('inner', async () => 'old rows', FEED);

    const { held, reached, release } = heldAt('UNLINK');
    const bust = tierOn(held).invalidateTags(FEED.tags);
    await reached;
    // Still there, and no answer to anybody, whatever tags they name.
    expect(await stored('inner')).toBe('old rows');
    expect(await tierOn(reader).get('inner')).toBeUndefined();

    const lru = lruTier({ rng: () => 0 });
    const card = await cacheStack([lru, tierOn(reader)]).read(
      'card',
      () => cacheStack([tierOn(reader)]).read('inner', async () => 'new rows', FEED),
      FEED,
    );
    release();
    await bust;

    expect(card).toBe('new rows');
    expect((await tierOn(connect()).get('card', FEED.tags))?.value).toBe('new rows');
    expect(lru.cache.get('card')?.value).toBe('new rows');
  });

  // The sample before the load was refused and the write after it was not: what the entry was built
  // under is then unknown, and the generation read at the write is the bust the load never saw.
  test('nor is it kept where its fill could not say what it was built under', async () => {
    const { held, reached, release } = heldAt('DEL');
    let refusing = true;
    const blipped: RedisLike = {
      ...held,
      get: (key) =>
        refusing && key.includes(':g:') ? Promise.reject(new TypeError('a blip')) : held.get(key),
    };
    let row = 'old rows';
    const fill = cacheStack([tierOn(blipped)]).read(
      'unsampled',
      async () => {
        const read = row;
        row = 'new rows';
        await tierOn(connect()).invalidateTags(FEED.tags);
        refusing = false;
        return read;
      },
      FEED,
    );
    // Written, and the fill is about to withdraw it.
    await reached;
    const reader = connect();
    expect(await stored('unsampled')).toBe('old rows');

    const lru = lruTier({ rng: () => 0 });
    const read = await cacheStack([lru, tierOn(reader)]).read('unsampled', async () => row, FEED);
    release();
    await fill;

    expect(read).toBe('new rows');
    expect(lru.cache.get('unsampled')?.value).toBe('new rows');
  });

  test('built after the bust, it is a hit on every server while the generation lives', async () => {
    const [one, two] = [connect(), connect()];
    await tierOn(one).invalidateTags(FEED.tags);
    await cacheStack([tierOn(one)]).read('after', async () => 'new rows', FEED);
    const read = await cacheStack([tierOn(two)]).read('after', async () => 'read again', FEED);
    expect(read).toBe('new rows');
  });
});
