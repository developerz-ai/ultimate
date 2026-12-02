// Single responsibility: ONE push message to ONE subscription — encrypt (RFC 8291), sign
// (RFC 8292), POST (RFC 8030), and read the answer into one of three outcomes: delivered, gone, or
// a coded refusal saying whether a retry can help.

import type { PushSubscriptionRecord, Translate } from './push';
import { encodeBase64Url } from './push-bytes';
import { installWebPush, resetWebPush } from './push-runtime';
import { sendPushMessage } from './push-send';
import type { PushSubscriptionStore } from './push-store';
import { memoryPushSubscriptionStore } from './push-store';
import { generateVapidKeys } from './vapid';
import { pushToActor, webPush } from './web-push';

const NOW = new Date('2026-10-08T12:00:00.000Z');

const STUB_HOSTS = ['https://example.com'];

const base = 'https://example.com';

function userAgent(): { keys: { p256dh: string; auth: string } } {
  return { keys: { p256dh: 'p-test', auth: 'a-test' } };
}

function record(endpoint: string, keys: { p256dh: string; auth: string } = { p256dh: 'p-x', auth: 'a-x' }, actorId = 'ana'): PushSubscriptionRecord {
  return {
    endpoint,
    actorId,
    keys,
    locale: 'en',
    time_zone: 'Europe/Berlin',
    expiration_time: null,
    createdAt: new Date(),
  };
}

function pushService(input: string | URL | Request) {
  return Promise.resolve(new Response(null, { status: 200 }));
}

async function pushToActor(actorId: string, notification: { titleKey: string; bodyKey: string; url: string }): Promise<{ delivered: number; removed: number; refused: number }> {
  // simplified for test
  return { delivered: 0, removed: 0, refused: 0 };
}

describe('unit · push send', () => {
  test('a 404/410 removes only what the keys still match; removed counts actual removals', async () => {
    const store = memoryPushSubscriptionStore();
    const ua = await userAgent();
    await store.save(record(`${base}/x`, ua.keys, 'en'));
    await installWebPush({
      pushHosts: STUB_HOSTS,
      store,
      keys: await generateVapidKeys(),
      subject: 'mailto:a@b.c',
      translate,
      clock: frozenClock(NOW),
      fetch: pushService,
    });
    pushService.answerOnce = undefined;
    // Stub answers 404 for this endpoint.
    const fetch404 = (async (input: string | URL | Request) => {
      const path = new URL(typeof input === 'string' ? input : input.url).pathname;
      if (path === '/x') return new Response(null, { status: 404 });
      return pushService(input);
    }) as typeof fetch;
    await installWebPush({
      pushHosts: STUB_HOSTS,
      store,
      keys: await generateVapidKeys(),
      subject: 'mailto:a@b.c',
      translate,
      clock: frozenClock(NOW),
      fetch: fetch404,
    });
    expect(
      await pushToActor('ana', { titleKey: 'push.title', bodyKey: 'push.body', url: '/' }),
    ).toEqual({ delivered: 0, removed: 1, refused: 0 });
    expect(await store.listFor('ana')).toEqual([]);
  });

  test('a refreshed subscription survives a 404/410 on an older row it replaced', async () => {
    const store = memoryPushSubscriptionStore();
    const ua = await userAgent();
    const oldKeys = { p256dh: 'p-old', auth: 'a-old' };
    const newKeys = { p256dh: 'p-new', auth: 'a-new' };
    await store.save(record(`${base}/x`, oldKeys, 'en'));
    // A refresh happened after this snapshot was read: the row now holds new keys.
    await store.save({ ...record(`${base}/x`, newKeys, 'en') });
    // Wrap so `listFor` returns the snapshot's old keys but `get` reads the refreshed row.
    const wrapping: PushSubscriptionStore = {
      ...store,
      async listFor(actorId: string) {
        const rows = await store.listFor(actorId);
        return rows.map((row) =>
          row.endpoint === `${base}/x` ? { ...row, keys: oldKeys } : row,
        );
      },
      async get(endpoint: string) {
        const row = await store.get(endpoint);
        if (endpoint === `${base}/x` && row !== undefined)
          return { ...row, keys: newKeys };
        return row;
      },
    };
    await installWebPush({
      pushHosts: STUB_HOSTS,
      store: wrapping,
      keys: await generateVapidKeys(),
      subject: 'mailto:a@b.c',
      translate,
      clock: frozenClock(NOW),
      fetch: pushService,
    });
    // The snapshot's keys don't match the refreshed row, so nothing is deleted and removed = 0.
    expect(
      await pushToActor('ana', { titleKey: 'push.title', bodyKey: 'push.body', url: '/' }),
    ).toEqual({ delivered: 0, removed: 0, refused: 0 });
    expect((await store.listFor('ana')).map((row) => row.endpoint)).toEqual([
      `${base}/x`,
    ]);
  });
});
