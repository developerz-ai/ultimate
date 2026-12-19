// The one rule for which bus carries cache invalidations, and the boot line that says it. Rung 1
// (Redis, no NATS) used to fall through to the in-process bus, so a second web replica never heard
// a bust; `runtime-cache-redis.live.test.ts` proves the Redis hop end to end.

import { afterEach, describe, expect, test } from 'bun:test';
import type { InvalidationBus } from '@ultimat3/cache';
import { isolateTiers, noopPurgeDriver } from '@ultimat3/cache';
import { logger } from '@ultimat3/core';
import type { Transport } from '@ultimat3/realtime/server';
import { InProcessTransport } from '@ultimat3/realtime/server';
import { startCacheTiers } from './runtime-cache';
import { logCacheBus, selectCacheBus } from './runtime-cache-bus';

/** One Redis server's pub/sub: exact channel names, as `SUBSCRIBE` (not `PSUBSCRIBE`) matches. */
function sharedRedis() {
  const channels = new Map<string, Set<(payload: string) => void>>();
  const published: string[] = [];
  const bus = (): InvalidationBus => ({
    name: 'redis',
    publish: async (channel, payload) => {
      published.push(channel);
      for (const handler of channels.get(channel) ?? []) handler(payload);
    },
    subscribe: async (channel, handler) => {
      const held = channels.get(channel) ?? new Set();
      held.add(handler);
      channels.set(channel, held);
      return { unsubscribe: () => held.delete(handler) };
    },
    onReconnect: () => () => undefined,
    close: async () => undefined,
  });
  return { bus, published };
}

const SUBJECT = 'x.cache.invalidate';
const REDIS = { REDIS_URL: 'redis://shared.internal:6379' };

const dialled: string[] = [];
let closed = 0;
const fakeRedisBus = (url: string): InvalidationBus => {
  dialled.push(url);
  return {
    name: 'redis',
    publish: async () => undefined,
    subscribe: async () => ({ unsubscribe: () => undefined }),
    onReconnect: () => () => undefined,
    close: async () => {
      closed += 1;
    },
  };
};

/** A transport that crosses processes, as NATS does — anything but the in-process bus. */
const crossProcess = (): Transport => {
  const local = new InProcessTransport();
  return {
    name: 'nats',
    shared: local.shared,
    publish: (subject, payload) => local.publish(subject, payload),
    subscribe: (subject, handler) => local.subscribe(subject, handler),
    // The in-process bus has no connection to lose: it never calls a listener.
    onReconnect: () => local.onReconnect(),
    close: () => local.close(),
  };
};

/**
 * A read-only Redis replica's publish: the bare legacy copy is refused (`refusing()`), every other
 * channel passes through. The thrown value is the input under test, never a verdict.
 */
const refusingReplica =
  (base: InvalidationBus, refusing: () => boolean) =>
  async (channel: string, payload: string): Promise<void> => {
    if (channel === SUBJECT && refusing()) throw new TypeError('READONLY replica');
    await base.publish(channel, payload);
  };

const printInfo = logger.info;
const printWarn = logger.warn;
afterEach(() => {
  dialled.length = 0;
  closed = 0;
  logger.info = printInfo;
  logger.warn = printWarn;
});

describe('selectCacheBus', () => {
  test('in-process bus and REDIS_URL: the hop rides Redis pub/sub', async () => {
    const selected = selectCacheBus({
      env: { REDIS_URL: 'redis://cache.internal:6379' },
      transport: new InProcessTransport(),
      redisPubSub: fakeRedisBus,
    });
    expect([selected.label, selected.source]).toEqual(['redis', 'REDIS_URL']);
    expect(dialled).toEqual(['redis://cache.internal:6379']);
    await selected.release();
    expect(closed).toBe(1);
  });

  test("VALKEY_URL alone selects it too, under core's precedence", () => {
    const selected = selectCacheBus({
      env: { VALKEY_URL: 'redis://valkey.internal:6379' },
      transport: new InProcessTransport(),
      redisPubSub: fakeRedisBus,
    });
    expect([selected.label, selected.source]).toEqual(['redis', 'VALKEY_URL']);
  });

  test('a transport that crosses processes wins over REDIS_URL: one hop, never two', async () => {
    const transport = crossProcess();
    const selected = selectCacheBus({
      env: { REDIS_URL: 'redis://cache.internal:6379' },
      transport,
      redisPubSub: fakeRedisBus,
    });
    expect(selected.bus).toBe(transport);
    expect([selected.label, selected.source]).toEqual(['nats', 'transport']);
    expect(dialled).toEqual([]);
    // The fanout transport is the boot's to close.
    await selected.release();
    expect(closed).toBe(0);
  });

  test('no Redis and no NATS: the in-process bus, said as such', () => {
    const transport = new InProcessTransport();
    const selected = selectCacheBus({ env: {}, transport, redisPubSub: fakeRedisBus });
    expect(selected.bus).toBe(transport);
    expect(selected.label).toBe('in-process');
  });

  test('the boot line names the bus and the key that chose it, never the URL', () => {
    const lines: { line: string; meta: unknown }[] = [];
    logger.info = (line: string, meta?: Record<string, unknown>): void => {
      lines.push({ line, meta });
    };
    logCacheBus(
      selectCacheBus({
        env: { REDIS_URL: 'redis://:secret@cache.internal:6379' },
        transport: new InProcessTransport(),
        redisPubSub: fakeRedisBus,
      }),
    );
    expect(lines).toEqual([
      { line: 'cache.broadcast', meta: { bus: 'redis', source: 'REDIS_URL' } },
    ]);
  });
});

describe('two apps on one Redis', () => {
  const app = (
    redis: ReturnType<typeof sharedRedis>,
    name: string,
    env: Record<string, string> = {},
  ) =>
    selectCacheBus({
      env: { ...REDIS, ...env },
      transport: new InProcessTransport(),
      redisPubSub: redis.bus,
      app: name,
    }).bus;

  test("neither busts the other's cache: the channel names the app", async () => {
    const redis = sharedRedis();
    const heardByShop: string[] = [];
    const heardByBlog: string[] = [];
    await app(redis, 'shop').subscribe(SUBJECT, (payload) => heardByShop.push(payload));
    await app(redis, 'blog').subscribe(SUBJECT, (payload) => heardByBlog.push(payload));

    await app(redis, 'shop').publish(SUBJECT, '["post:1"]');

    expect(heardByShop).toEqual(['["post:1"]']);
    expect(heardByBlog).toEqual([]);
    expect(redis.published).toEqual(['x.app.shop.x.cache.invalidate', SUBJECT]);
  });

  test('an old replica of the same app hears the bare copy, and reads its tags as before', async () => {
    const redis = sharedRedis();
    const old: string[] = [];
    await redis.bus().subscribe(SUBJECT, (payload) => old.push(payload));

    await app(redis, 'shop').publish(SUBJECT, '["post:1",{"scopes":{"redis":"org-1"}}]');
    await app(redis, 'shop').publish(SUBJECT, '{"flush":"all"}');

    // The app marker is one more element an old receiver skips: it keeps the strings and the
    // `scopes` object, and a flush-all is still `flush: "all"`.
    expect(old.map((payload) => JSON.parse(payload))).toEqual([
      ['post:1', { scopes: { redis: 'org-1' } }, { app: 'shop' }],
      { flush: 'all', app: 'shop' },
    ]);
  });

  test("a new replica hears an old one's bare bust, once — and never another new app's", async () => {
    const redis = sharedRedis();
    const heard: string[] = [];
    await app(redis, 'shop').subscribe(SUBJECT, (payload) => heard.push(payload));

    await redis.bus().publish(SUBJECT, '["from-old"]');
    await app(redis, 'shop').publish(SUBJECT, '["from-new"]');
    await app(redis, 'blog').publish(SUBJECT, '["from-blog"]');

    expect(heard).toEqual(['["from-old"]', '["from-new"]']);
  });

  test('NATS_LEGACY_SUBJECTS=0: no bare copy, no bare subscription', async () => {
    const redis = sharedRedis();
    const heard: string[] = [];
    const strict = app(redis, 'shop', { NATS_LEGACY_SUBJECTS: '0' });
    await strict.subscribe(SUBJECT, (payload) => heard.push(payload));

    await redis.bus().publish(SUBJECT, '["from-another-old-app"]');
    await strict.publish(SUBJECT, '["mine"]');

    expect(heard).toEqual(['["mine"]']);
    expect(redis.published).toEqual([SUBJECT, 'x.app.shop.x.cache.invalidate']);
  });

  test('a bare copy Redis refuses is logged, never a rejected publish: the scoped one landed', async () => {
    const redis = sharedRedis();
    const heard: string[] = [];
    await app(redis, 'shop').subscribe(SUBJECT, (payload) => heard.push(payload));
    const base = redis.bus();
    const refusing = selectCacheBus({
      env: REDIS,
      transport: new InProcessTransport(),
      app: 'shop',
      redisPubSub: () => ({
        ...base,
        publish: refusingReplica(base, () => true),
      }),
    }).bus;
    const warned: { line: string; meta: unknown }[] = [];
    logger.warn = (line: string, meta?: Record<string, unknown>): void => {
      warned.push({ line, meta });
    };

    expect(await refusing.publish(SUBJECT, '["post:1"]')).toBeUndefined();
    expect(heard).toEqual(['["post:1"]']);
    expect(warned).toEqual([
      {
        line: 'cache.broadcast.legacy-publish-failed',
        meta: expect.objectContaining({ channel: SUBJECT }),
      },
    ]);
  });

  test('a refused bare copy is owed alone: the next publish or a reconnect sends it, once', async () => {
    const redis = sharedRedis();
    const old: string[] = [];
    await redis.bus().subscribe(SUBJECT, (payload) => old.push(payload));
    const base = redis.bus();
    let refuse = true;
    const reconnected: (() => void)[] = [];
    const flaky = selectCacheBus({
      env: REDIS,
      transport: new InProcessTransport(),
      app: 'shop',
      redisPubSub: () => ({
        ...base,
        publish: refusingReplica(base, () => refuse),
        onReconnect: (listener) => {
          reconnected.push(listener);
          return () => undefined;
        },
      }),
    }).bus;
    logger.warn = (): void => undefined;

    await flaky.publish(SUBJECT, '["post:1"]');
    refuse = false;
    await flaky.publish(SUBJECT, '["post:2"]');
    refuse = true;
    await flaky.publish(SUBJECT, '["post:3"]');
    refuse = false;
    for (const listener of reconnected) listener();
    await Bun.sleep(0);

    // Each refused bare copy reaches the old replicas once; the scoped ones were never replayed.
    expect(old.map((payload) => JSON.parse(payload)[0])).toEqual(['post:1', 'post:2', 'post:3']);
    expect(redis.published.filter((channel) => channel !== SUBJECT)).toHaveLength(3);
  });

  test('past the bound, one marked flush-all is owed for every refused bare copy', async () => {
    const redis = sharedRedis();
    const old: string[] = [];
    await redis.bus().subscribe(SUBJECT, (payload) => old.push(payload));
    const base = redis.bus();
    let refuse = true;
    const flaky = selectCacheBus({
      env: REDIS,
      transport: new InProcessTransport(),
      app: 'shop',
      redisPubSub: () => ({
        ...base,
        publish: refusingReplica(base, () => refuse),
      }),
    }).bus;
    logger.warn = (): void => undefined;

    for (let n = 0; n <= 1_024; n += 1) await flaky.publish(SUBJECT, `["post:${n}"]`);
    refuse = false;
    await flaky.publish(SUBJECT, '["last"]');

    expect(old.map((payload) => JSON.parse(payload))).toEqual([
      { flush: 'all', app: 'shop' },
      ['last', { app: 'shop' }],
    ]);
  });

  test('a payload the mark cannot ride is never bridged', async () => {
    const redis = sharedRedis();
    const heardByBlog: string[] = [];
    await app(redis, 'blog').subscribe(SUBJECT, (payload) => heardByBlog.push(payload));

    await app(redis, 'shop').publish(SUBJECT, 'opaque');

    expect(heardByBlog).toEqual([]);
    expect(redis.published).toEqual(['x.app.shop.x.cache.invalidate']);
  });

  test('a NATS transport is handed over as it is: it scopes its own subjects', () => {
    const transport = crossProcess();
    expect(
      selectCacheBus({ env: REDIS, transport, redisPubSub: fakeRedisBus, app: 'shop' }).bus,
    ).toBe(transport);
  });
});

test("startCacheTiers subscribes on the app's channel: the boot's `app` reaches the bus", async () => {
  const restore = isolateTiers();
  const subscribed: string[] = [];
  const release = startCacheTiers({
    env: REDIS,
    purge: noopPurgeDriver(),
    transport: new InProcessTransport(),
    tiers: ['lru'],
    app: 'shop',
    redisPubSub: () => ({
      ...fakeRedisBus('redis://shared.internal:6379'),
      subscribe: async (channel) => {
        subscribed.push(channel);
        return { unsubscribe: () => undefined };
      },
    }),
  });
  try {
    for (let turn = 0; turn < 10 && subscribed.length < 2; turn += 1) await Promise.resolve();
    expect(subscribed).toEqual(['x.app.shop.x.cache.invalidate', SUBJECT]);
  } finally {
    await release();
    restore();
  }
});
