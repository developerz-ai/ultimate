// What `pushToActor` deletes, and what it says it deleted: a 404/410 names its endpoint in the
// report, and the removal is conditioned on the keys the message was encrypted for, so a browser
// that re-subscribed between the sender's read and its removal keeps its new subscription.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import type { PushSubscriptionKeys, PushSubscriptionRecord } from './push';
import { encodeBase64Url } from './push-bytes';
import { installWebPush, resetWebPush } from './push-runtime';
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

  test('a store without removeExact is sent remove(endpoint), as before it existed', async () => {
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
    expect(removed).toEqual([[`${BASE}/gone`, undefined]]);
  });
});
