// Direct Web Push retries keep only the subscriptions still owed a delivery.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, runWithContext, UltimateError } from '@ultimat3/core';
import { encodeBase64Url } from './push-bytes';
import { installWebPush, resetWebPush } from './push-runtime';
import { memoryPushSubscriptionStore } from './push-store';
import { generateVapidKeys } from './vapid';
import { pushToActor } from './web-push';

const BASE = 'https://push.example.test';
const MESSAGE = { titleKey: 'push.title', bodyKey: 'push.body', url: '/' };

afterEach(() => resetWebPush());

async function install(
  paths: readonly string[],
  respond: (path: string, signal: AbortSignal) => Response | Promise<Response>,
  translate = () => (key: string) => key,
) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const keys = {
    p256dh: encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    auth: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
  };
  const store = memoryPushSubscriptionStore();
  for (const path of [...paths, '/other-actor']) {
    await store.save({
      endpoint: `${BASE}${path}`,
      actorId: path === '/other-actor' ? 'ben' : 'ana',
      keys,
      locale: 'en',
      timeZone: 'Europe/Berlin',
      createdAt: 0,
      expirationTime: null,
    });
  }
  await installWebPush({
    store,
    keys: await generateVapidKeys(),
    subject: 'mailto:ops@example.test',
    pushHosts: ['push.example.test'],
    translate,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (!init?.signal) return expect.unreachable('push POST has no deadline signal');
      const url = input instanceof Request ? input.url : input;
      return respond(new URL(url).pathname, init.signal);
    }) as typeof fetch,
  });
}

function waitForAbort(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(new DOMException('transport stopped', 'AbortError'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

test('a healthy sibling answers while the first endpoint is stalled', async () => {
  const stalled = Promise.withResolvers<void>();
  const healthy = Promise.withResolvers<void>();
  const caller = new AbortController();
  const reason = new DOMException('caller stopped', 'AbortError');
  const pending: (readonly string[])[] = [];
  await install(['/a-stalled', '/b-healthy'], async (path, transportSignal) => {
    if (path === '/a-stalled') {
      stalled.resolve();
      return waitForAbort(transportSignal);
    }
    await stalled.promise;
    if (!signal.aborted) healthy.resolve();
    return new Response(null, { status: 201 });
  });

  // Bound a broken serial sender without waiting on a timer in the success path.
  const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(1000)]);
  const sending = pushToActor('ana', MESSAGE, signal, {
    onRetryEndpoints: (endpoints) => {
      pending.push(endpoints);
    },
  }).catch((error: unknown) => error);
  try {
    expect(await Promise.race([healthy.promise.then(() => 'healthy'), sending])).toBe('healthy');
    // Run the response-consumption microtasks before cancelling the still-stalled transport.
    await Bun.sleep(0);
  } finally {
    caller.abort(reason);
    await sending;
  }
  expect(await sending).toBe(reason);
  expect(pending).toEqual([[`${BASE}/a-stalled`]]);
});

test('only eight workers start, and cancellation leaves queued rows pending without posting', async () => {
  const paths = '/a /b /c /d /e /f /g /h /i /j'.split(' ');
  const caller = new AbortController();
  const reason = new DOMException('deadline', 'TimeoutError');
  const posted: string[] = [];
  const pending: (readonly string[])[] = [];
  let rendered = 0;
  await install(
    paths,
    (path, transportSignal) => {
      posted.push(path);
      if (posted.length === 8) caller.abort(reason);
      return waitForAbort(transportSignal);
    },
    () => {
      rendered += 1;
      return (key) => key;
    },
  );
  const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(1000)]);
  await expect(
    pushToActor('ana', MESSAGE, signal, {
      onRetryEndpoints: (endpoints) => {
        pending.push(endpoints);
      },
    }),
  ).rejects.toBe(reason);
  expect(rendered).toBe(8);
  expect(posted.sort()).toEqual(paths.slice(0, 8));
  expect(pending).toEqual([paths.map((path) => `${BASE}${path}`)]);
});

test('three attempts post only to pending endpoints from the current actor snapshot', async () => {
  const posted: string[] = [];
  const statuses = new Map([
    ['/a-down', 503],
    ['/c-refused', 403],
    ['/d-dead', 410],
  ]);
  await install(['/a-down', '/b-healthy', '/c-refused', '/d-dead'], (path) => {
    posted.push(path);
    return new Response(null, { status: statuses.get(path) ?? 201 });
  });
  let onlyEndpoints: readonly string[] | undefined;
  const onRetryEndpoints = (endpoints: readonly string[]) => {
    onlyEndpoints = endpoints;
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const selected =
      attempt === 1
        ? undefined
        : [...(onlyEndpoints ?? []), `${BASE}/other-actor`, `${BASE}/missing`];
    await expect(
      pushToActor('ana', MESSAGE, undefined, { onlyEndpoints: selected, onRetryEndpoints }),
    ).rejects.toMatchObject({ code: 'X_PWA_PUSH_FAILED' });
    expect(onlyEndpoints).toEqual([`${BASE}/a-down`]);
  }
  expect(posted.sort()).toEqual([
    '/a-down',
    '/a-down',
    '/a-down',
    '/b-healthy',
    '/c-refused',
    '/d-dead',
  ]);
  expect(
    await pushToActor('ana', MESSAGE, undefined, { onlyEndpoints: [], onRetryEndpoints }),
  ).toEqual({
    delivered: 0,
    removed: 0,
    refused: 0,
    removedEndpoints: [],
  });
  expect(onlyEndpoints).toEqual([]);
  expect(posted).toHaveLength(6);
});

test('a coded ambient abandonment or pre-aborted caller does not render or send', async () => {
  const caller = new AbortController();
  const reason = new UltimateError({
    code: 'X_DRAINING',
    cause: 'worker draining',
    fix: 'x jobs list --json',
  });
  caller.abort(reason);
  await install(
    ['/a'],
    () => expect.unreachable('cancelled POST'),
    () => expect.unreachable('cancelled render'),
  );
  const pending: (readonly string[])[] = [];
  const options = {
    onRetryEndpoints: (endpoints: readonly string[]) => {
      pending.push(endpoints);
    },
  };
  await expect(pushToActor('ana', MESSAGE, caller.signal, options)).rejects.toBe(reason);
  await expect(
    runWithContext(ctxOf({ signal: caller.signal }), () =>
      pushToActor('ana', MESSAGE, undefined, options),
    ),
  ).rejects.toBe(reason);
  expect(pending).toEqual([[`${BASE}/a`], [`${BASE}/a`]]);
});

test('the first endpoint failure wins over a faster failure and a throwing observer', async () => {
  const secondAnswered = Promise.withResolvers<void>();
  const pending: (readonly string[])[] = [];
  const observerFailure = new RangeError('observer failed');
  await install(['/a-slow', '/b-fast'], async (path, signal) => {
    if (path === '/a-slow') {
      const result = await Promise.race([secondAnswered.promise, waitForAbort(signal)]);
      if (result instanceof Response) return result;
      // Let the fast response settle in the sender before releasing the earlier endpoint.
      await Bun.sleep(0);
      return new Response(null, { status: 503, headers: { 'retry-after': '13' } });
    }
    secondAnswered.resolve();
    return new Response(null, { status: 429, headers: { 'retry-after': '31' } });
  });
  await expect(
    pushToActor('ana', MESSAGE, AbortSignal.timeout(1000), {
      onRetryEndpoints: (endpoints) => {
        pending.push(endpoints);
        throw observerFailure;
      },
    }),
  ).rejects.toMatchObject({ code: 'X_PWA_PUSH_FAILED', meta: { retryAfterSeconds: 13 } });
  expect(pending).toEqual([[`${BASE}/a-slow`, `${BASE}/b-fast`]]);
});
