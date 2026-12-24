// A live query subscribed while the database is away for a moment. The refusal is "not now", and
// nothing asked again on a healthy socket: the window read `failed` until a reload while a tab opened
// a second later was `live`. A real node and a real client, joined by an in-memory wire, on a clock
// the test steps.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { logger, UltimateError } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { formatLsn } from './changefeed';
import { ChannelHub } from './channel';
import { LiveClient } from './client';
import type { ClientSocket } from './client-contract';
import { RETRY_MAX_MS } from './client-retries';
import { makeCursor } from './cursor';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { SocketRegistry } from './socket';
import { type SyncWs, syncNode } from './sync-node';
import { decode, encode, PROTOCOL_VERSION } from './sync-protocol';

const RELOAD_FIX = 'x doctor --json';
const coded = (code: string, meta?: Record<string, unknown>): UltimateError =>
  new UltimateError({ code, cause: `the test raised ${code}`, fix: RELOAD_FIX, meta });

const query = { name: 'liveFeed', live: true } as const;

let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = spyOn(logger, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
});

/** One node over a "database" that throws while `down` is set, and the clock every client shares. */
function fleet(nodeRng: () => number = () => 0) {
  const state: { down: (() => unknown) | null; reads: number } = { down: null, reads: 0 };
  const transport = new InProcessTransport();
  const sockets = new SocketRegistry();
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  registry.register({
    name: 'liveFeed',
    entities: ['posts'],
    snapshot: async () => {
      state.reads += 1;
      if (state.down !== null) throw state.down();
      return { rows: [{ id: 'p1' }], lsn: formatLsn(1) };
    },
    visible: () => true,
    matcher: () => ({ entities: ['posts'], match: () => ({ patches: [], refill: false }) }),
  });
  const node = syncNode({
    hub: new ChannelHub({ transport, sockets }),
    registry,
    transport,
    buildId: 'b1',
    sockets,
    rng: nodeRng,
  });

  let now = 0;
  let timers: { readonly at: number; readonly delay: number; readonly run: () => void }[] = [];
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const advance = async (ms: number): Promise<void> => {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((one) => one.at <= until).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      timers = timers.filter((one) => one !== next);
      now = next.at;
      next.run();
      await settle();
    }
    now = until;
  };

  let opened = 0;
  const page = (rng: () => number = () => 0) => {
    opened += 1;
    const id = `sock-${opened}`;
    let onMessage: (data: string) => void = () => undefined;
    let onOpen: () => void = () => undefined;
    const ws = {
      data: { socketId: id, clientBuildId: 'b1' },
      send: (raw: string) => {
        queueMicrotask(() => onMessage(raw));
        return raw.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    } as unknown as SyncWs;
    const socket = {
      send: (raw: string) => node.websocket.message(ws, raw),
      close: () => undefined,
      onOpen: (run: () => void) => {
        onOpen = run;
      },
      onMessage: (run: (data: string) => void) => {
        onMessage = run;
      },
      onClose: () => undefined,
    } as unknown as ClientSocket;
    const armed: number[] = [];
    const client = new LiveClient({
      connect: () => socket,
      buildId: 'b1',
      catchUp: async () => undefined,
      heartbeatMs: 0,
      rng,
      scheduler: (run, delay) => {
        const timer = { at: now + delay, delay, run };
        timers.push(timer);
        armed.push(delay);
        return () => {
          timers = timers.filter((one) => one !== timer);
        };
      },
      onError: () => undefined,
    });
    client.connect();
    node.websocket.open(ws);
    onOpen();
    return { client, armed, feed: client.subscribeLive(query, null) };
  };
  return { state, page, advance, settle };
}

describe('a live query subscribed while the database is away', () => {
  for (const code of [
    'X_DB_UNAVAILABLE',
    'X_DB_POOL_EXHAUSTED',
    'X_DB_LOCK_TIMEOUT',
    'X_TIMEOUT',
  ]) {
    test(`${code}: asked again by itself, and live once the database is back`, async () => {
      // As the database package classifies its own; X_DB_UNAVAILABLE is classified by nobody.
      const retry = code === 'X_DB_UNAVAILABLE' ? {} : ({ retry: 'retryable' } as const);
      const { state, page, advance, settle } = fleet();
      state.down = () => new UltimateError({ code, cause: 'away', fix: RELOAD_FIX, ...retry });
      const { feed } = page();
      await settle();
      expect(feed.state()).toBe('failed');
      await advance(60_000);
      expect(feed.state()).toBe('failed');
      state.down = null;
      await advance(RETRY_MAX_MS);
      expect(feed.state()).toBe('live');
      expect(feed.rows()).toEqual([{ id: 'p1' }]);
    });
  }

  test('a decision stays failed: nothing is asked again, however long the page is open', async () => {
    for (const code of ['X_FORBIDDEN', 'X_VALIDATION', 'X_QUERY_UNREGISTERED', 'X_INTERNAL']) {
      const { state, page, advance, settle } = fleet();
      state.down = () => coded(code);
      const { feed, armed } = page();
      await settle();
      const asked = state.reads;
      await advance(60 * 60_000);
      expect([code, feed.state(), state.reads, armed]).toEqual([code, 'failed', asked, []]);
    }
  });

  test('each refusal waits longer than the last, up to the ceiling', async () => {
    const { state, page, advance, settle } = fleet();
    state.down = () => coded('X_DB_UNAVAILABLE');
    const { armed, feed } = page(() => 1);
    await settle();
    await advance(5 * 60_000);
    expect(armed.slice(0, 6)).toEqual([2_000, 4_000, 8_000, 16_000, RETRY_MAX_MS, RETRY_MAX_MS]);
    state.down = null;
    await advance(RETRY_MAX_MS);
    expect(feed.state()).toBe('live');
  });

  test('a fleet refused in one instant does not come back in one', async () => {
    let seed = 0;
    const rng = (): number => {
      seed = (seed + 0.618_034) % 1;
      return seed;
    };
    const { state, page, settle } = fleet(rng);
    state.down = () => coded('X_DB_UNAVAILABLE');
    const pages = Array.from({ length: 20 }, () => page());
    await settle();
    const first = pages.map((one) => one.armed[0] ?? 0);
    expect(new Set(first.map((ms) => Math.round(ms / 100))).size).toBeGreaterThan(15);
    expect(Math.min(...first)).toBeGreaterThanOrEqual(2_000);
    expect(Math.max(...first)).toBeLessThanOrEqual(6_000);
  });

  test('a delay the refusal states is kept: never asked sooner than a rate limit allows', async () => {
    const { state, page, settle, advance } = fleet();
    state.down = () => coded('X_RATE_LIMITED', { retryAfterSeconds: 90 });
    const { armed } = page(() => 1);
    await settle();
    await advance(300_000);
    expect(armed.slice(0, 3)).toEqual([90_000, 90_000, 90_000]);
  });

  test('the node writes one line for the outage, however often a page asks', async () => {
    const { state, page, settle, advance } = fleet();
    state.down = () => coded('X_DB_UNAVAILABLE');
    page();
    await settle();
    await advance(5 * 60_000);
    expect(state.reads).toBeGreaterThan(5);
    expect(
      errors.mock.calls.filter((call: unknown[]) => call[0] === 'sync.frame failed'),
    ).toHaveLength(1);
  });
});

// The count a refusal leaves on a window is cleared by either word of life from the node.
test.each(['patch', 'snapshot'] as const)(
  'a %s starts the wait from its first step again',
  (word) => {
    const armed: number[] = [];
    let onMessage: (data: string) => void = () => undefined;
    let onOpen: () => void = () => undefined;
    const sent: string[] = [];
    const client = new LiveClient({
      connect: () => ({
        send: (raw) => void sent.push(raw),
        close: () => undefined,
        onOpen: (run) => {
          onOpen = run;
        },
        onMessage: (run) => {
          onMessage = run;
        },
        onClose: () => undefined,
      }),
      buildId: 'b1',
      catchUp: async () => undefined,
      heartbeatMs: 0,
      rng: () => 1,
      scheduler: (_run, delay) => {
        armed.push(delay);
        return () => undefined;
      },
    });
    client.connect();
    onOpen();
    client.subscribeLive(query, null);
    const asked = sent.map(decode).find((frame) => frame.type === 'subscribe');
    if (asked?.type !== 'subscribe') return expect.unreachable('the client sent no subscribe');
    const { sid } = asked;
    const refuse = (): void =>
      onMessage(
        encode({
          type: 'ack',
          v: PROTOCOL_VERSION,
          ref: sid,
          lsn: null,
          error: { code: 'X_DB_UNAVAILABLE', cause: 'c', fix: 'f', retryAfterSeconds: 2 },
        }),
      );
    refuse();
    refuse();
    onMessage(
      encode(
        word === 'patch'
          ? { type: 'patch', v: PROTOCOL_VERSION, sid, lsn: '', patches: [] }
          : {
              type: 'snapshot',
              v: PROTOCOL_VERSION,
              sid,
              entity: 'posts',
              rows: [],
              cursor: makeCursor('liveFeed', '0'.repeat(24), [], 0),
            },
      ),
    );
    refuse();
    expect(armed).toEqual([2_000, 4_000, 2_000]);
  },
);
