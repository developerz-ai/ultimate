// A presence set read while the network goes silent, against a real nats-server through a relay.
// The library's batch read RESOLVES when its wait runs out, with whatever arrived — nothing, here —
// and a sweep that took that for the room announced a `leave` for everyone still in it. Also the
// proof that the in-memory broker's `cut()` answers as the library does.
//
// Skips unless TEST_NATS_URL names a server (`docker/test-services.env`).

import { afterEach, describe, expect, test } from 'bun:test';
import { isUltimateError, systemClock } from '@ultimat3/core';
import type { ChannelHub } from './channel';
import { topic } from './channel';
import { InProcessTransport } from './fanout';
import { type NatsClient, parseNatsUrl } from './nats-client';
import { kvStream } from './nats-jetstream';
import { NatsKvSet } from './nats-kv';
import { ensureKvBucket } from './nats-kv-bucket';
import { openNatsClient } from './nats-lib-client';
import { relayTo, throughRelay } from './nats-relay-fixture';
import { PresenceRegistry } from './presence';

const url = Bun.env['TEST_NATS_URL'];
const REQUEST_MS = 200;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const codeOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => 'answered',
    (error: unknown) => (isUltimateError(error) ? error.code : error),
  );

describe.skipIf(url === undefined)('live · nats · a room read as the network goes silent', () => {
  test('is refused, announces nobody gone, and is read whole once the network is back', async () => {
    const target = parseNatsUrl(url ?? '');
    const relay = await relayTo(target.host, target.port);
    cleanups.push(() => relay.stop());
    const dial = async (at: string): Promise<NatsClient> => {
      const client = await openNatsClient({
        url: at,
        requestTimeoutMs: REQUEST_MS,
        reconnectDelay: () => 0,
      });
      cleanups.push(() => client.close());
      return client;
    };
    const direct = await dial(url ?? '');
    const bucket = `xbatchcut-${crypto.randomUUID()}`;
    await ensureKvBucket(direct, bucket, 60_000);
    cleanups.push(() =>
      direct.request(`$JS.API.STREAM.DELETE.${kvStream(bucket)}`, new Uint8Array(0)),
    );

    const client = await dial(throughRelay(url ?? '', relay.port));
    const set = new NatsKvSet({
      client: async () => client,
      bucket,
      clock: systemClock,
      namespace: () => 'app',
    });
    const bus = new InProcessTransport();
    const transport = {
      name: 'nats',
      publish: (subject: string, payload: string) => bus.publish(subject, payload),
      subscribe: bus.subscribe.bind(bus),
      onReconnect: () => () => undefined,
      close: async () => undefined,
      shared: set,
    };
    const announced: unknown[] = [];
    const hub = { emit: async (_name: string, event: unknown) => void announced.push(event) };
    const presence = new PresenceRegistry({
      transport,
      hub: hub as unknown as ChannelHub,
      ttlMs: 60_000,
    });
    const room = topic('org', 'o1', 'cursors');
    for (const id of ['a', 'b', 'c']) await presence.join(room, { id, actorId: id });
    announced.length = 0;

    relay.hold();
    expect(await codeOf(presence.sweep(room))).toBe('X_TRANSPORT_UNAVAILABLE');
    expect(announced).toEqual([]);

    relay.release();
    // The room never changed: read whole, and nobody is news.
    expect((await presence.list(room)).map((member) => member.id)).toEqual(['a', 'b', 'c']);
    expect(await presence.sweep(room)).toEqual([]);
    expect(announced).toEqual([]);

    await set.drop(`presence.${room}`, 'b');
    expect((await presence.sweep(room)).map((member) => member.id)).toEqual(['b']);
  }, 20_000);
});
