// The bare (legacy) copies a scoped Redis bus owes the replicas from before the namespace: ONE
// background drain per bus, bounded with the frame in flight counted, never on a publish's path.
// Redis here is a fake whose bare channel can refuse, or hold a publish until the test settles it.

import { afterEach, describe, expect, test } from 'bun:test';
import type { InvalidationBus } from '@ultimat3/cache';
import { logger } from '@ultimat3/core';
import { InProcessTransport } from '@ultimat3/realtime/server';
import { selectCacheBus } from './runtime-cache-bus';

const SUBJECT = 'x.cache.invalidate';
const REDIS = { REDIS_URL: 'redis://shared.internal:6379' };

/** One event-loop turn: every pending promise job runs first. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i += 1) await turn();
};

interface Held {
  readonly payload: string;
  settle(refuse: boolean): void;
}

/**
 * An old replica on the bare channel, and the shop app's bus over a Redis whose bare channel is
 * `ok`, `refuse`s, or `hold`s each publish until the test settles it.
 */
function harness() {
  const old: string[] = [];
  const scoped: string[] = [];
  const held: Held[] = [];
  const reconnects: (() => void)[] = [];
  const state = { mode: 'ok' as 'ok' | 'refuse' | 'hold', inFlight: 0, peak: 0 };
  const raw: InvalidationBus = {
    name: 'redis',
    publish: async (channel, payload) => {
      if (channel !== SUBJECT) {
        scoped.push(payload);
        return;
      }
      if (state.mode === 'refuse') throw new TypeError('READONLY replica');
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      try {
        if (state.mode === 'hold') {
          await new Promise<void>((resolve, reject) =>
            held.push({
              payload,
              settle: (refuse) => (refuse ? reject(new TypeError('READONLY replica')) : resolve()),
            }),
          );
        }
        old.push(payload);
      } finally {
        state.inFlight -= 1;
      }
    },
    subscribe: async () => ({ unsubscribe: () => undefined }),
    onReconnect: (listener) => {
      reconnects.push(listener);
      return () => undefined;
    },
    close: async () => undefined,
  };
  const bus = selectCacheBus({
    env: REDIS,
    transport: new InProcessTransport(),
    app: 'shop',
    redisPubSub: () => raw,
  }).bus;
  const reconnect = () => {
    for (const listener of reconnects) listener();
  };
  const first = (frames: readonly string[]) => frames.map((frame) => JSON.parse(frame)[0]);
  return { bus, old, scoped, held, state, reconnect, first };
}

const printWarn = logger.warn;
afterEach(() => {
  logger.warn = printWarn;
});

describe('the bare copies a scoped bus owes', () => {
  test('a refused one is sent alone on the next publish, and on a reconnect: each once', async () => {
    logger.warn = (): void => undefined;
    const { bus, old, scoped, state, reconnect, first } = harness();
    state.mode = 'refuse';
    await bus.publish(SUBJECT, '["post:1"]');
    await turns(2);
    state.mode = 'ok';
    await bus.publish(SUBJECT, '["post:2"]');
    await turns(2);
    state.mode = 'refuse';
    await bus.publish(SUBJECT, '["post:3"]');
    await turns(2);
    state.mode = 'ok';
    reconnect();
    await turns(2);

    expect(first(old)).toEqual(['post:1', 'post:2', 'post:3']);
    // The scoped copies were never replayed.
    expect(first(scoped)).toEqual(['post:1', 'post:2', 'post:3']);
  });

  test("a publish returns once its scoped copy landed: the debt is never on the caller's path", async () => {
    const { bus, scoped, held, state } = harness();
    state.mode = 'hold';
    // Every bare publish hangs; each scoped one still resolves at once.
    for (let n = 0; n < 5; n += 1) {
      const outcome = await Promise.race([
        bus.publish(SUBJECT, `["post:${n}"]`).then(() => 'returned'),
        turns(5).then(() => 'waited on the debt'),
      ]);
      expect(outcome).toBe('returned');
    }
    expect(scoped).toHaveLength(5);
    // One drain per bus: one bare publish in flight, whatever the number of publishers.
    expect(held).toHaveLength(1);
  });

  test('concurrent publishers stay under the bound, the frame in flight counted', async () => {
    const { bus, old, held, state } = harness();
    state.mode = 'hold';
    // The first frame in flight plus 1,024 owed behind it: one past the bound only if the frame in
    // flight counts.
    await Promise.all(
      Array.from({ length: 1_025 }, (_, n) => bus.publish(SUBJECT, `["post:${n}"]`)),
    );
    expect(state.peak).toBe(1);
    state.mode = 'ok';
    held[0]?.settle(false);
    await turns(20);

    expect(old.map((frame) => JSON.parse(frame))).toEqual([
      ['post:0', { app: 'shop' }],
      { flush: 'all', app: 'shop' },
    ]);
    expect(state.peak).toBe(1);
  });

  test('a reconnect while the last bare publish is pending still delivers it when that one fails', async () => {
    logger.warn = (): void => undefined;
    const { bus, old, held, state, reconnect, first } = harness();
    state.mode = 'hold';
    await bus.publish(SUBJECT, '["post:1"]');
    expect(held).toHaveLength(1);
    // Redis comes back while the publish is still pending, which then fails: the drain that was
    // running heard the reconnect, so it runs again rather than leaving the frame owed to no one.
    reconnect();
    state.mode = 'ok';
    held[0]?.settle(true);
    await turns(5);

    expect(first(old)).toEqual(['post:1']);
  });
});
