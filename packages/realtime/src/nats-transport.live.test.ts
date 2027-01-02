// The only proof that the bus client is right: a real nats-server, a real JetStream KV bucket, a
// real TCP socket. Everything else in this package drives an in-memory bus — which cannot catch
// a header the server spells differently, a JetStream reply shape that moved, or a TTL nobody honours.
//
// Skips unless a JetStream-enabled server is configured. Locally:
//
//   docker run -d --name x-nats -p 4222:4222 nats:2.11-alpine -js
//   TEST_NATS_URL=nats://localhost:4222 bun test ./packages/realtime/src/nats-transport.live.test.ts

import { afterAll, describe, expect, test } from 'bun:test';
import type { Clock } from '@ultimat3/core';
import { systemClock } from '@ultimat3/core';
import { subscribed } from './bus-subscribed-fixture';
import { parseNatsUrl } from './nats-client';
import { jsCall, kvGet, kvStream } from './nats-jetstream';
import { encodeToken } from './nats-kv';
import { openNatsClient } from './nats-lib-client';
import { STREAM_ANSWER_MS } from './nats-recent';
import { relayTo, throughRelay } from './nats-relay-fixture';
import { NatsTransport } from './nats-transport';

const url = Bun.env['TEST_NATS_URL'];
const BUCKET = 'xlive';
/** Every presence key starts with the app's namespace (`nats-kv.ts`). */
const APP = 'live';

/** The preload freezes the clock, so waiting is counted in polls rather than in elapsed time. */
const waitFor = async (done: () => boolean, polls = 200): Promise<void> => {
  // real-clock: a real nats-server answers on its own time, not this process's
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(25);
};

const started: NatsTransport[] = [];
const transport = (): NatsTransport => {
  const created = new NatsTransport({ url: url ?? '', bucket: BUCKET, app: APP });
  started.push(created);
  return created;
};

afterAll(async () => {
  for (const created of started) await created.close();
});

describe.skipIf(url === undefined)('NatsTransport against a real nats-server', () => {
  test('connects, and creates the KV bucket when the cluster has none', async () => {
    const bus = transport();
    await bus.connect();

    expect(bus.connected).toBe(true);
  });

  test('a change published on one connection reaches a wildcard subscriber on another', async () => {
    const publisher = transport();
    const subscriber = transport();
    const seen: string[] = [];
    await subscriber.subscribe('x.change.posts.*', (payload, subject) => {
      seen.push(`${subject}=${payload}`);
    });
    await publisher.publish('x.change.posts.org-1', '{"op":"insert","id":"p1"}');

    await waitFor(() => seen.length > 0);

    expect(seen).toEqual(['x.change.posts.org-1={"op":"insert","id":"p1"}']);
  });

  test('a subscriber only gets the subjects it asked for', async () => {
    const publisher = transport();
    const subscriber = transport();
    const seen: string[] = [];
    await subscriber.subscribe('x.change.comments.*', (payload) => seen.push(payload));
    await publisher.publish('x.change.posts.org-1', 'wrong-entity');
    await publisher.publish('x.change.comments.org-1', 'right-entity');

    await waitFor(() => seen.length > 0);

    expect(seen).toEqual(['right-entity']);
  });

  test('presence written on one node is listed on another; touch and drop agree across both', async () => {
    const first = transport();
    const second = transport();
    const key = 'presence.live.room';
    for (const member of ['m1', 'm2']) await first.shared.drop(key, member);

    await first.shared.put(key, 'm1', '{"actorId":"alice"}', 30_000);
    await first.shared.put(key, 'm2', '{"actorId":"bob"}', 30_000);
    const listed = await second.shared.entries(key);

    expect(listed.map((entry) => entry.member).sort()).toEqual(['m1', 'm2']);
    expect(listed.find((entry) => entry.member === 'm1')?.value).toBe('{"actorId":"alice"}');
    expect(await second.shared.touch(key, 'm1', 30_000)).toBe(true);
    expect(await second.shared.touch(key, 'ghost', 30_000)).toBe(false);

    await first.shared.drop(key, 'm1');
    expect((await second.shared.entries(key)).map((entry) => entry.member)).toEqual(['m2']);
    await first.shared.drop(key, 'm2');
  });

  test('a same-connection stream age reduction refuses oversized writes and refreshes', async () => {
    const bucket = `ttl-${crypto.randomUUID()}`;
    const stream = kvStream(bucket);
    let later = 0;
    const clock: Clock = {
      now: () => systemClock.now(),
      monotonic: () => systemClock.monotonic() + later,
    };
    const options = { url: url ?? '', bucket, app: APP, clock };
    const bus = new NatsTransport({ ...options, presenceTtlMs: 90_000 });
    const admin = await openNatsClient({ url: url ?? '' });
    const key = 'presence.live.ceiling';
    const read = (member: string) =>
      kvGet(admin, bucket, `${APP}.${encodeToken(key)}.${encodeToken(member)}`);
    let created = false;
    try {
      await bus.connect();
      created = true;
      let reconnects = 0;
      const unsubscribe = bus.onReconnect(() => {
        reconnects += 1;
      });
      try {
        await bus.shared.put(key, 'existing', 'old', 90_000);
        const before = await read('existing');
        expect(before?.value).toBe(JSON.stringify({ v: 'old', t: 90_000 }));
        const { config } = await jsCall(admin, `$JS.API.STREAM.INFO.${stream}`, {});
        expect(config).toMatchObject({ max_age: 90_000_000_000 });
        const updated = await jsCall(admin, `$JS.API.STREAM.UPDATE.${stream}`, {
          ...(config as Record<string, unknown>),
          max_age: 60_000_000_000,
          // NATS defaults this to the original age when it is shorter than the default window.
          duplicate_window: 60_000_000_000,
        });
        expect(updated['config']).toMatchObject({ max_age: 60_000_000_000 });
        later += STREAM_ANSWER_MS;
        const refusal = { code: 'X_TRANSPORT_PROTOCOL' };
        await expect(bus.shared.put(key, 'new', 'no', 90_000)).rejects.toMatchObject(refusal);
        expect(await read('new')).toBeUndefined();
        await expect(bus.shared.touch(key, 'existing', 90_000)).rejects.toMatchObject(refusal);
        expect(await read('existing')).toEqual(before);
        await bus.shared.put(key, 'new', 'yes', 60_000);
        expect(await bus.shared.touch(key, 'existing', 60_000)).toBe(true);
        expect((await read('new'))?.value).toBe(JSON.stringify({ v: 'yes', t: 60_000 }));
        expect(reconnects).toBe(0);
      } finally {
        unsubscribe();
      }
    } finally {
      await Promise.allSettled([bus.close()]);
      try {
        if (created) await jsCall(admin, `$JS.API.STREAM.DELETE.${stream}`, {});
      } finally {
        await admin.close();
      }
    }
  });

  test('a member id carrying a dot survives the subject encoding', async () => {
    const bus = transport();
    const key = 'presence.live.dotted';
    await bus.shared.put(key, 'socket.7', 'value', 30_000);

    expect((await bus.shared.entries(key)).map((entry) => entry.member)).toEqual(['socket.7']);
    await bus.shared.drop(key, 'socket.7');
  });

  test('the server expires a member on its own: no client sweep, no heartbeat', async () => {
    const bus = transport();
    const key = 'presence.live.ttl';
    await bus.shared.put(key, 'brief', 'x', 1_000);
    // Read straight off the bucket rather than through `shared`: the claim is that the *server*
    // expired the member, which a client-side filter over a live entry would answer identically.
    const client = await openNatsClient({ url: url ?? '' });
    const kvKey = `${APP}.${encodeToken(key)}.${encodeToken('brief')}`;

    expect(await kvGet(client, BUCKET, kvKey)).toBeDefined();
    // Polled on the server's own fact, the key gone from the bucket, never a fixed wait: the
    // per-message TTL is the server's clock, and that is the point. Bounded well past the 1 s TTL.
    let held = true;
    for (let poll = 0; poll < 100 && held; poll += 1) {
      held = (await kvGet(client, BUCKET, kvKey)) !== undefined;
      // real-clock: the nats-server expires the key on its own per-message TTL
      if (held) await Bun.sleep(100);
    }

    expect(await kvGet(client, BUCKET, kvKey)).toBeUndefined();
    await client.close();
  }, 20_000);

  // Nothing in a unit test proves the LIBRARY tells the port it reconnected: the fake bus calls the
  // option by hand. Here the connection is really cut and really re-established.
  test('a connection the library re-establishes is announced, and its subscriptions survive', async () => {
    const target = parseNatsUrl(url ?? '');
    const relay = await relayTo(target.host, target.port);
    const bus = new NatsTransport({
      url: throughRelay(url ?? '', relay.port),
      bucket: BUCKET,
      app: APP,
      // Zero, and it has to be: the library redials a server once `lastConnect + wait <= Date.now()`,
      // and the test preload freezes `Date.now()` — any positive wait is never reached. The
      // PRODUCTION backoff is proved under `realClock()` in `@ultimat3/testing`'s
      // `nats-reconnect-real-clock.live.test.ts` (#1780): a tier-3 test cannot import that package.
      backoff: { base: 0, max: 0, factor: 1, jitter: 'none' },
      onError: () => undefined,
    });
    started.push(bus);
    let reconnects = 0;
    bus.onReconnect(() => {
      reconnects += 1;
    });
    const seen: string[] = [];
    const subject = `x.change.reconnect.${Bun.randomUUIDv7()}`;
    try {
      const held = await subscribed({
        subscriber: bus,
        publisher: bus,
        subject,
        handler: (payload) => seen.push(payload),
      });
      await bus.publish(subject, 'before');
      await waitFor(() => seen.length === 1);
      expect(reconnects).toBe(0);

      relay.cut();
      await waitFor(() => reconnects > 0);
      expect(reconnects).toBeGreaterThanOrEqual(1);

      // The subscription came back with the connection: nobody re-subscribed. A probe through it
      // is heard before the next publish, which then cannot beat the re-sent SUB to the server.
      await waitFor(() => bus.connected);
      await held.subscribed();
      await bus.publish(subject, 'after');
      await waitFor(() => seen.length === 2);
      expect(seen).toEqual(['before', 'after']);
    } finally {
      await bus.close();
      relay.stop();
    }
  }, 30_000);

  // The failure the library does NOT recover: its reconnect budget spent, the client closed for
  // good. Until 2026-10 the transport handed that dead client out until the pod was restarted.
  test('a connection the library gave up on is re-dialled, and its subscriptions come back', async () => {
    const target = parseNatsUrl(url ?? '');
    const relay = await relayTo(target.host, target.port);
    const reported: string[] = [];
    const bus = new NatsTransport({
      url: throughRelay(url ?? '', relay.port),
      bucket: BUCKET,
      app: APP,
      // One attempt, so the budget is spent in milliseconds; zero wait for the frozen `Date.now()`
      // (the production backoff: `nats-reconnect-real-clock.live.test.ts`, `@ultimat3/testing`).
      maxReconnectAttempts: 1,
      backoff: { base: 0, max: 0, factor: 1, jitter: 'none' },
      onError: (error) => reported.push(String(error)),
    });
    started.push(bus);
    const publisher = transport();
    const seen: string[] = [];
    const subject = `x.change.redial.${Bun.randomUUIDv7()}`;
    let restarted: { stop(): void } | undefined;
    try {
      const held = await subscribed({
        subscriber: bus,
        publisher,
        subject,
        handler: (payload) => seen.push(payload),
      });
      await publisher.publish(subject, 'before');
      await waitFor(() => seen.length === 1);

      relay.stop();
      await waitFor(() => reported.some((line) => line.includes('reconnect budget was spent')));
      expect(reported.some((line) => line.includes('reconnect budget was spent'))).toBe(true);
      expect(bus.connected).toBe(false);

      restarted = await relayTo(target.host, target.port, relay.port);
      await waitFor(() => bus.connected);
      expect(bus.connected).toBe(true);
      // `connected` is the new client, not the server holding its re-bound SUB: the re-dial writes
      // it unflushed, and a publish from ANOTHER connection could beat it there and be lost.
      await held.subscribed();
      await publisher.publish(subject, 'after');
      await waitFor(() => seen.length === 2);
      expect(seen).toEqual(['before', 'after']);
    } finally {
      await bus.close();
      restarted?.stop();
    }
  }, 30_000);
});
