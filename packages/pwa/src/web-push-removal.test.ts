// What `pushToActor` deletes, and what it says it deleted: a 404/410 names its endpoint in the
// report, and the removal is conditioned on the keys the message was encrypted for, so a browser
// that re-subscribed between the sender's read and its removal keeps its new subscription.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import type { PushSubscriptionKeys, PushSubscriptionRecord } from './push';
import { encodeBase64Url } from './push-bytes';
import { installWebPush, resetWebPush, webPushRuntime } from './push-runtime';
import type { PushSubscriptionStore } from './push-store';
import { memoryPushSubscriptionStore } from './push-store';
import { generateVapidKeys } from './vapid';
import { pushToActor } from './web-push';

const NOW = new Date('2026-10-08T12:00:00.000Z');
const BASE = 'https://push.example.test';
const MESSAGE = { titleKey: 'push.title', bodyKey: 'push.body', url: '/' };

afterEach(() => resetWebPush());

/** What `PushSubscription.toJSON()` holds: a P-256 public point and a 16-byte auth secret. */
async function browserKeys(): Promise<PushSubscriptionKeys> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  return {
    p256dh: encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    auth: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

const record = (path: string, keys: PushSubscriptionKeys): PushSubscriptionRecord => ({
  endpoint: `${BASE}/${path}`,
  keys,
  locale: 'en',
  timeZone: 'Europe/Berlin',
  actorId: 'ana',
  createdAt: NOW.getTime(),
  expirationTime: null,
});

/** A push service answering by path; `during` runs while the request is in flight. */
const install = (store: PushSubscriptionStore, during: (path: string) => Promise<void>) =>
  generateVapidKeys().then((keys) =>
    installWebPush({
      pushHosts: ['push.example.test'],
      store,
      keys,
      subject: 'mailto:ops@example.test',
      translate: () => (key) => key,
      clock: frozenClock(NOW),
      fetch: (async (input: string | URL | Request) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname.slice(1);
        await during(path);
        return new Response(null, { status: path.startsWith('gone') ? 410 : 201 });
      }) as typeof fetch,
    }),
  );

describe('unit · the sender reports and conditions what it removes', () => {
  test('a 410 answer names its endpoint in the result, and only the dead ones', async () => {
    const store = memoryPushSubscriptionStore();
    await store.save(record('gone-a', await browserKeys()));
    await store.save(record('live', await browserKeys()));
    await store.save(record('gone-b', await browserKeys()));
    await install(store, async () => undefined);
    expect(await pushToActor('ana', MESSAGE)).toEqual({
      delivered: 1,
      removed: 2,
      refused: 0,
      removedEndpoints: [`${BASE}/gone-a`, `${BASE}/gone-b`],
    });
    expect((await store.listFor('ana')).map((row) => row.endpoint)).toEqual([`${BASE}/live`]);
  });

  test('a subscription re-saved with new keys between the read and the removal survives', async () => {
    const store = memoryPushSubscriptionStore();
    await store.save(record('gone', await browserKeys()));
    const renewed = record('gone', await browserKeys());
    // The browser re-subscribes while the sender's POST to the old keys is in flight.
    await install(store, (path) => (path === 'gone' ? store.save(renewed) : Promise.resolve()));
    expect(await pushToActor('ana', MESSAGE)).toEqual({
      delivered: 0,
      removed: 0,
      refused: 0,
      removedEndpoints: [],
    });
    expect(await store.listFor('ana')).toEqual([renewed]);
  });

  test('a store without removeExact is sent remove(endpoint, actorId)', async () => {
    const inner = memoryPushSubscriptionStore();
    const removed: unknown[][] = [];
    const store: PushSubscriptionStore = {
      save: (record) => inner.save(record),
      listFor: (actorId) => inner.listFor(actorId),
      remove: (endpoint, actorId) => {
        removed.push([endpoint, actorId]);
        return inner.remove(endpoint, actorId);
      },
    };
    await store.save(record('gone', await browserKeys()));
    await install(store, async () => undefined);
    expect(await pushToActor('ana', MESSAGE)).toMatchObject({
      removed: 1,
      removedEndpoints: [`${BASE}/gone`],
    });
    expect(removed).toEqual([[`${BASE}/gone`, 'ana']]);
  });

  test('without removeExact, a 410 for ana never deletes the row ben saved meanwhile', async () => {
    const inner = memoryPushSubscriptionStore();
    const store: PushSubscriptionStore = {
      save: (row) => inner.save(row),
      listFor: (actorId) => inner.listFor(actorId),
      remove: (endpoint, actorId) => inner.remove(endpoint, actorId),
    };
    const anas = record('gone', await browserKeys());
    await store.save(anas);
    const bens = { ...record('gone', await browserKeys()), actorId: 'ben' };
    // While ana's send is in flight her row goes (she unsubscribed) and ben saves the endpoint.
    await install(store, async () => {
      await store.remove(anas.endpoint, 'ana');
      await store.save(bens);
    });
    expect(await pushToActor('ana', MESSAGE)).toMatchObject({ removed: 0, removedEndpoints: [] });
    expect(await store.listFor('ben')).toEqual([bens]);
  });

  test('an expired row refreshed (same keys, new expiry) while another send is in flight stays', async () => {
    const store = memoryPushSubscriptionStore();
    const live = record('a-live', await browserKeys());
    const stale = {
      ...record('b-expired', await browserKeys()),
      expirationTime: NOW.getTime() - 1,
    };
    await store.save(live);
    await store.save(stale);
    const refreshed = { ...stale, expirationTime: NOW.getTime() + 86_400_000 };
    await install(store, (path) => (path === 'a-live' ? store.save(refreshed) : Promise.resolve()));
    expect(await pushToActor('ana', MESSAGE)).toEqual({
      delivered: 1,
      removed: 0,
      refused: 0,
      removedEndpoints: [],
    });
    expect(await store.listFor('ana')).toEqual([live, refreshed]);
  });

  test('nothing is deleted until every send is done, then in endpoint order', async () => {
    const inner = memoryPushSubscriptionStore();
    const log: string[] = [];
    const store: PushSubscriptionStore = {
      save: (row) => inner.save(row),
      listFor: (actorId) => inner.listFor(actorId),
      remove: (endpoint, actorId) => inner.remove(endpoint, actorId),
      removeExact: (row) => {
        log.push(`delete ${row.endpoint.slice(BASE.length + 1)}`);
        return inner.removeExact?.(row) ?? expect.unreachable('memory implements removeExact');
      },
    };
    for (const path of ['gone-a', 'live', 'gone-b']) {
      await store.save(record(path, await browserKeys()));
    }
    await install(store, async (path) => void log.push(`send ${path}`));
    await pushToActor('ana', MESSAGE);
    expect(log).toEqual([
      'send gone-a',
      'send gone-b',
      'send live',
      'delete gone-a',
      'delete gone-b',
    ]);
  });

  test('a throw after a 410 still deletes the dead row, and rethrows the original error', async () => {
    const store = memoryPushSubscriptionStore();
    await store.save(record('gone-a', await browserKeys()));
    await store.save({ ...record('next-b', await browserKeys()), locale: 'de' });
    await install(store, async () => undefined);
    const broken = new RangeError('the catalog for de failed to load');
    // The translator for the second device throws, after the first device answered 410.
    const runtime = webPushRuntime('test');
    await installWebPush({
      pushHosts: ['push.example.test'],
      store,
      keys: await generateVapidKeys(),
      subject: 'mailto:ops@example.test',
      clock: frozenClock(NOW),
      fetch: runtime.fetch,
      translate: (locale) => {
        if (locale === 'de') throw broken;
        return (key) => key;
      },
    });
    expect(await pushToActor('ana', MESSAGE).catch((error: unknown) => error)).toBe(broken);
    expect((await store.listFor('ana')).map((row) => row.endpoint)).toEqual([`${BASE}/next-b`]);
  });

  test('removedEndpoints comes from what was deleted, even from a store that mutates its listing', async () => {
    const inner = memoryPushSubscriptionStore();
    let listing: PushSubscriptionRecord[] = [];
    const store: PushSubscriptionStore = {
      save: (row) => inner.save(row),
      listFor: async (actorId) => {
        listing = [...(await inner.listFor(actorId))];
        return listing;
      },
      remove: (endpoint, actorId) => inner.remove(endpoint, actorId),
      removeExact: async (row) => {
        listing.splice(
          listing.findIndex((each) => each.endpoint === row.endpoint),
          1,
        );
        return (await inner.removeExact?.(row)) ?? false;
      },
    };
    await store.save(record('gone', await browserKeys()));
    await install(store, async () => undefined);
    expect(await pushToActor('ana', MESSAGE)).toMatchObject({
      removed: 1,
      removedEndpoints: [`${BASE}/gone`],
    });
  });
});
