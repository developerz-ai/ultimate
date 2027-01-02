// Two servers over one REAL Redis, and a bust held between moving its generation and deleting the
// values. The order is forced, never timed: `redis-fence.test.ts` proves the same on the fake, and
// this proves the server and Bun's client answer the pipelined reads the way the fake does.
//
// Skips unless `TEST_REDIS_URL` is set (`docker/test-services.env`).

import { afterAll, describe, expect, test } from 'bun:test';
import { lruTier } from './lru';
import type { RedisLike } from './redis';
import { redisTier } from './redis';
import { REDIS_BEGIN_SCRIPT } from './redis-fence';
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
      send: (command, args) =>
        refusing && command === 'MGET'
          ? Promise.reject(new TypeError('a blip'))
          : held.send(command, args),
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

  // Its process is gone: swept out of the buckets, so no later bust finds it, and not deleted.
  test('nor is one whose bust died on its way ever an answer again, though its generation is lost', async () => {
    const reader = connect();
    await cacheStack([tierOn(reader)]).read('orphan', async () => 'old rows', FEED);
    const { held, reached, release } = heldAt('UNLINK');
    // Held where it died. Its own deadline may end it first on a slow machine.
    const died = tierOn(held)
      .invalidateTags(FEED.tags)
      .catch(() => undefined);
    await reached;
    const bucket = `${PREFIX}:t2:{post}`;
    expect(await reader.send('ZSCORE', [bucket, `${PREFIX}:c:orphan`])).toBeNull();

    await reader.send('DEL', [`${PREFIX}:g:{post}:a`]);
    await cacheStack([tierOn(reader)]).read('beside', async () => 'rows', FEED);
    expect(await stored('orphan')).toBe('old rows');
    const read = await cacheStack([tierOn(connect())]).read('orphan', async () => 'new rows', FEED);
    expect(read).toBe('new rows');
    release();
    await died;
  });

  test('its generation outlives it on the server, and two fills at once begin one', async () => {
    const [one, two] = [connect(), connect()];
    const only = { ttlMs: 300_000, tags: [tag('lease')] };
    await Promise.all([
      cacheStack([tierOn(one)]).read('l1', async () => 'rows', only),
      cacheStack([tierOn(two)]).read('l2', async () => 'rows', only),
    ]);
    const left = async (key: string) => Number(await one.send('PTTL', [`${PREFIX}:${key}`]));
    expect(await left('g:{lease}:a')).toBeGreaterThan((await left('c:l1')) + 60_000);
    for (const key of ['l1', 'l2']) {
      expect((await tierOn(two).get(key, only.tags))?.value).toBe('rows');
    }
  });

  test('a fill begins what is missing in one script, and takes the rest as they stand', async () => {
    const client = connect();
    const key = (which: string): string => `${PREFIX}:g:{begin}:${which}`;
    await client.send('SET', [key('r:1'), 'theirs', 'PX', '60000']);
    const watched = [key('r:1'), key('r:2'), key('c')];
    const args = [String(watched.length), ...watched, 'ours', '120000'];
    expect(await client.send('EVAL', [REDIS_BEGIN_SCRIPT, ...args])).toEqual([
      ...['theirs', 'ours', 'ours'],
    ]);
    const left = await Promise.all(watched.map((each) => client.send('PTTL', [each])));
    expect(Number(left[0])).toBeLessThanOrEqual(60_000);
    expect(Number(left[1])).toBeGreaterThan(100_000);
    // Held by nobody, one of a thousand rows is begun, kept and answered for as one of one is.
    const rows = Array.from({ length: 1_000 }, (_, id) => tag('wide', String(id)));
    const wide = { ttlMs: 60_000, tags: rows };
    await cacheStack([tierOn(client)]).read('wide', async () => 'rows', wide);
    expect((await tierOn(connect()).get('wide', rows))?.value).toBe('rows');
  });

  test('built after the bust, it is a hit on every server while the generation lives', async () => {
    const [one, two] = [connect(), connect()];
    await tierOn(one).invalidateTags(FEED.tags);
    await cacheStack([tierOn(one)]).read('after', async () => 'new rows', FEED);
    const read = await cacheStack([tierOn(two)]).read('after', async () => 'read again', FEED);
    expect(read).toBe('new rows');
  });
});
