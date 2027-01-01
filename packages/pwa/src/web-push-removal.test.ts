// What `pushToActor` deletes, and what it says it deleted: a 404/410 names its endpoint in the
// report, and the removal is conditioned on the keys the message was encrypted for, so a browser
// that re-subscribed between the sender's read and its removal keeps its new subscription.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, installLogSink, UltimateError } from '@ultimat3/core';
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
const install = (
  store: PushSubscriptionStore,
  during: (path: string, signal: AbortSignal) => Promise<void>,
) =>
  generateVapidKeys().then((keys) =>
    installWebPush({
      pushHosts: ['push.example.test'],
      store,
      keys,
      subject: 'mailto:ops@example.test',
      translate: () => (key) => key,
      clock: frozenClock(NOW),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname.slice(1);
        if (!init?.signal) return expect.unreachable('push POST has no deadline signal');
        await during(path, init.signal);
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
    const finishedLaterEndpoint = Promise.withResolvers<void>();
    let deleting = false;
    const store: PushSubscriptionStore = {
      save: (row) => inner.save(row),
      listFor: (actorId) => inner.listFor(actorId),
      remove: (endpoint, actorId) => inner.remove(endpoint, actorId),
      removeExact: async (row) => {
        expect(deleting).toBe(false);
        deleting = true;
        log.push(row.endpoint);
        const removed =
          (await inner.removeExact?.(row)) ?? expect.unreachable('memory implements removeExact');
        deleting = false;
        return removed;
      },
    };
    for (const path of ['gone-a', 'gone-b']) {
      await store.save(record(path, await browserKeys()));
    }
    const unlisted = 'https://other.example.test/unsendable';
    await store.save({ ...record('unused', await browserKeys()), endpoint: unlisted });
    await install(store, async (path) => {
      if (path === 'gone-a') {
        await finishedLaterEndpoint.promise;
        expect(log).toEqual([]);
      } else {
        finishedLaterEndpoint.resolve();
      }
    });
    expect(await pushToActor('ana', MESSAGE)).toEqual({
      delivered: 0,
      removed: 2,
      refused: 1,
      removedEndpoints: [unlisted, `${BASE}/gone-a`, `${BASE}/gone-b`],
    });
    expect(log).toEqual([unlisted, `${BASE}/gone-a`, `${BASE}/gone-b`]);
  });

  test('a translator throw still deletes a sibling that answered 410 and rethrows the original error', async () => {
    const store = memoryPushSubscriptionStore();
    await store.save(record('gone-a', await browserKeys()));
    await store.save({ ...record('next-b', await browserKeys()), locale: 'de' });
    await install(store, async () => undefined);
    const broken = new RangeError('the catalog for de failed to load');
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
    const pending: (readonly string[])[] = [];
    expect(
      await pushToActor('ana', MESSAGE, undefined, {
        onRetryEndpoints: (endpoints) => {
          pending.push(endpoints);
        },
      }).catch((error: unknown) => error),
    ).toBe(broken);
    expect(pending).toEqual([[`${BASE}/next-b`]]);
    expect((await store.listFor('ana')).map((row) => row.endpoint)).toEqual([`${BASE}/next-b`]);
  });

  test('an unexpected sender throw keeps the unsent endpoint in the retry selection', async () => {
    const inner = memoryPushSubscriptionStore();
    const row = record('unsent', await browserKeys());
    const broken = new RangeError('subscription keys unavailable');
    const store: PushSubscriptionStore = {
      ...inner,
      listFor: async () => [
        {
          ...row,
          get keys(): PushSubscriptionKeys {
            throw broken;
          },
        },
      ],
    };
    await install(store, async () => expect.unreachable('unsent POST'));
    const pending: (readonly string[])[] = [];
    await expect(
      pushToActor('ana', MESSAGE, undefined, {
        onRetryEndpoints: (endpoints) => {
          pending.push(endpoints);
        },
      }),
    ).rejects.toBe(broken);
    expect(pending).toEqual([[row.endpoint]]);
  });

  test('cancellation during cleanup does not retry confirmed deliveries', async () => {
    const inner = memoryPushSubscriptionStore();
    const caller = new AbortController();
    const store: PushSubscriptionStore = {
      ...inner,
      removeExact: async (row) => {
        caller.abort(new DOMException('caller stopped', 'AbortError'));
        return (await inner.removeExact?.(row)) ?? false;
      },
    };
    await store.save(record('live', await browserKeys()));
    await store.save({ ...record('expired', await browserKeys()), expirationTime: 0 });
    await install(store, async () => undefined);
    const pending: (readonly string[])[] = [];
    expect(
      await pushToActor('ana', MESSAGE, caller.signal, {
        onRetryEndpoints: (endpoints) => {
          pending.push(endpoints);
        },
      }),
    ).toMatchObject({ delivered: 1, removed: 1 });
    expect(pending).toEqual([[]]);
  });

  test('cancellation drains a running send before cleanup, and a cleanup throw cannot mask it', async () => {
    const inner = memoryPushSubscriptionStore();
    const deleteFailure = new RangeError('delete failed');
    const store: PushSubscriptionStore = {
      ...inner,
      removeExact: () => {
        checked = true;
        expect(drained).toBe(true);
        throw deleteFailure;
      },
    };
    let drained = false;
    let checked = false;
    const caller = new AbortController();
    const reason = new DOMException('caller stopped', 'AbortError');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await store.save({ ...record('expired', await browserKeys()), expirationTime: 0 });
    await store.save(record('live', await browserKeys()));
    await install(store, async (_path, signal) => {
      started.resolve();
      await release.promise;
      drained = true;
      signal.throwIfAborted();
    });
    const sending = pushToActor('ana', MESSAGE, caller.signal).catch((error: unknown) => error);
    try {
      expect(await Promise.race([started.promise.then(() => 'started'), sending])).toBe('started');
      caller.abort(reason);
      await Bun.sleep(0);
      expect(checked).toBe(false);
    } finally {
      release.resolve();
      await sending;
    }
    expect(await sending).toBe(reason);
    expect(checked).toBe(true);
  });

  test('secondary cleanup and observer failures log codes without capability text', async () => {
    const inner = memoryPushSubscriptionStore();
    const marker = 'synthetic-capability';
    const failure = new UltimateError({
      code: 'X_DRAINING',
      cause: marker,
      fix: 'x jobs list --json',
    });
    const store: PushSubscriptionStore = {
      ...inner,
      removeExact: async () => {
        throw failure;
      },
      listFor: async (actorId) =>
        (await inner.listFor(actorId)).map((row) =>
          row.endpoint.endsWith('/unattempted')
            ? {
                ...row,
                get keys(): PushSubscriptionKeys {
                  throw failure;
                },
              }
            : row,
        ),
    };
    await store.save({ ...record('expired', await browserKeys()), expirationTime: 0 });
    await store.save(record('unattempted', await browserKeys()));
    await install(store, async () => expect.unreachable('unattempted POST'));
    const lines: string[] = [];
    const release = installLogSink((line) => {
      lines.push(line);
    });
    try {
      await expect(
        pushToActor('ana', MESSAGE, undefined, {
          onRetryEndpoints: () => {
            throw failure;
          },
        }),
      ).rejects.toBe(failure);
      for (const msg of ['pwa.push.cleanup', 'pwa.push.retry-observer']) {
        expect(lines.map((line) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ msg, code: 'X_DRAINING' }),
        );
      }
      expect(lines.join('')).not.toContain(marker);
    } finally {
      release();
    }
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
