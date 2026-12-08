// The subscription surface through the one authz path (`.as()`): stored against the actor the call
// ran as, refused for an agent, an anonymous caller, a malformed browser subscription and an
// endpoint another person holds, and an unsubscribe that can only ever reach the caller's own device.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { resetActions } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import type { Actor } from '@ultimat3/core';
import { agentActor, anonymousActor, userActor } from '@ultimat3/core';
import {
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { pushSubscribe, pushUnsubscribe } from './push-actions';
import { encodeBase64Url } from './push-bytes';
import { installWebPush, resetWebPush } from './push-runtime';
import type { PushSubscriptionStore } from './push-store';
import { memoryPushSubscriptionStore } from './push-store';
import { DEV_VAPID_KEYS } from './vapid-keys';

// `pushSubscribe()` builds its policy with `can(options.permission)`, and `can()` asserts the name
// when the policy is BUILT — which is inside `surface()` below. `isKnownPermission` is permissive
// only while the registry is EMPTY, so a `definePermissions()` any earlier file in this one
// `bun test` process ran turns strict checking on and every action this file builds throws
// X_PERMISSION_UNKNOWN. `policy/CLAUDE.md` states the rule: declare the set you use, restore the
// one you found, never lean on the empty registry.
let ambientPermissions: readonly string[] = [];
let ambientSites: Readonly<Record<string, readonly string[]>> = {};

beforeAll(() => {
  ambientPermissions = knownPermissions();
  ambientSites = permissionDeclarationSites();
  definePermissions(['push:subscribe']);
});

afterAll(() => {
  restorePermissions(ambientPermissions, ambientSites);
});

afterEach(() => {
  resetActions();
  resetWebPush();
});

const ana = userActor({ id: 'ana', orgId: 'o1', permissions: ['push:subscribe'] });
const ben = userActor({ id: 'ben', orgId: 'o1', permissions: ['push:subscribe'] });

const p256dh = async (): Promise<string> => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  return encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
};

const body = async (endpoint = 'https://fcm.example.test/send/abc') => ({
  endpoint,
  expirationTime: null,
  keys: { p256dh: await p256dh(), auth: encodeBase64Url(new Uint8Array(16).fill(7)) },
  locale: 'de',
  timeZone: 'Europe/Berlin',
});

async function surface(): Promise<{
  readonly store: PushSubscriptionStore;
  readonly subscribe: ReturnType<typeof pushSubscribe>;
  readonly unsubscribe: ReturnType<typeof pushUnsubscribe>;
}> {
  const store = memoryPushSubscriptionStore();
  await installWebPush({
    store,
    keys: DEV_VAPID_KEYS,
    subject: 'mailto:ops@example.test',
    // The test's push service is not a real one: listed, as an app lists a self-hosted one.
    pushHosts: ['fcm.example.test'],
  });
  const subscribe = registerAction(
    'subscribePush',
    pushSubscribe({ permission: 'push:subscribe' }),
  );
  const unsubscribe = registerAction(
    'unsubscribePush',
    pushUnsubscribe({ permission: 'push:subscribe' }),
  );
  return { store, subscribe, unsubscribe };
}

const refusal = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return expect.unreachable('expected a refusal');
};

describe('unit · pushSubscribe / pushUnsubscribe', () => {
  test('a subscription is stored against the actor the call ran as, with its locale', async () => {
    const { store, subscribe } = await surface();
    const input = await body();
    expect(await subscribe.as(ana, input)).toEqual({ endpoint: input.endpoint });
    expect(await store.listFor('ana')).toMatchObject([
      { endpoint: input.endpoint, actorId: 'ana', locale: 'de', timeZone: 'Europe/Berlin' },
    ]);
  });

  test('an endpoint another person holds is refused, and its holder still lists it', async () => {
    const { store, subscribe } = await surface();
    const input = await body();
    await subscribe.as(ana, input);
    expect(await refusal(() => subscribe.as(ben, input))).toBe('X_PWA_PUSH_ENDPOINT_HELD');
    expect(await store.listFor('ana')).toMatchObject([{ endpoint: input.endpoint }]);
    expect(await store.listFor('ben')).toEqual([]);
    // The holder re-subscribing is an update, not a refusal.
    expect(await subscribe.as(ana, { ...input, locale: 'en' })).toEqual({
      endpoint: input.endpoint,
    });
    expect(await store.listFor('ana')).toMatchObject([{ locale: 'en' }]);
  });

  test('an agent, an anonymous caller and an actor without the permission are refused', async () => {
    const { subscribe } = await surface();
    const input = await body();
    const agent: Actor = agentActor({ id: 'bot', orgId: 'o1', permissions: ['push:subscribe'] });
    expect(await refusal(() => subscribe.as(agent, input))).toBe('X_FORBIDDEN');
    expect(await refusal(() => subscribe.as(anonymousActor(), input))).toBe('X_UNAUTHENTICATED');
    const bare = userActor({ id: 'cy', orgId: 'o1' });
    expect(await refusal(() => subscribe.as(bare, input))).toBe('X_FORBIDDEN');
  });

  test('a subscription no browser produced is refused before it is stored', async () => {
    const { store, subscribe } = await surface();
    const good = await body();
    expect(
      await refusal(() => subscribe.as(ana, { ...good, endpoint: 'http://evil.example/x' })),
    ).toBe('X_PWA_PUSH_SUBSCRIPTION_INVALID');
    expect(
      await refusal(() => subscribe.as(ana, { ...good, keys: { ...good.keys, p256dh: 'AAAA' } })),
    ).toBe('X_PWA_PUSH_SUBSCRIPTION_INVALID');
    expect(
      await refusal(() => subscribe.as(ana, { ...good, keys: { ...good.keys, auth: 'AAAA' } })),
    ).toBe('X_PWA_PUSH_SUBSCRIPTION_INVALID');
    // A well-formed https URL on a host that is not a push service — a name that may resolve to
    // a private address: refused before it is stored, so the sender never meets it.
    expect(
      await refusal(() => subscribe.as(ana, { ...good, endpoint: 'https://evil.example/x' })),
    ).toBe('X_PWA_PUSH_HOST_UNLISTED');
    expect(await store.listFor('ana')).toEqual([]);
  });

  // `expiration_time` is a Postgres `bigint`: a value it cannot hold raised an uncoded driver
  // error (a 500) there while the memory store kept it. The published input stays `number | null`
  // (narrowing it is a contract break), so the value is read where it is USED: one that is not a
  // whole number of milliseconds states no expiry, before either store sees it.
  test('a fractional or out-of-range expirationTime is stored as no expiry in both stores', async () => {
    const { store, subscribe } = await surface();
    const good = await body();
    for (const expirationTime of [1_700_000_000_000.5, 1e30, -1, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await subscribe.as(ana, { ...good, expirationTime })).toEqual({
        endpoint: good.endpoint,
      });
      expect((await store.listFor('ana')).map((row) => row.expirationTime)).toEqual([null]);
    }
    // Not a number at all never reached the handler: `t.number` already refuses it, as on main.
    for (const expirationTime of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await refusal(() => subscribe.as(ana, { ...good, expirationTime }))).toBe(
        'X_INPUT_INVALID',
      );
    }
    // What a browser sends: a whole number of milliseconds, or null.
    await subscribe.as(ana, { ...good, expirationTime: 1_900_000_000_000 });
    expect(await store.listFor('ana')).toMatchObject([{ expirationTime: 1_900_000_000_000 }]);
    await subscribe.as(ana, { ...good, expirationTime: 0 });
    expect(await store.listFor('ana')).toMatchObject([{ expirationTime: 0 }]);
  });

  test('unsubscribe removes the caller’s own device and never another person’s', async () => {
    const { store, subscribe, unsubscribe } = await surface();
    const input = await body();
    await subscribe.as(ana, input);
    expect(await unsubscribe.as(ben, { endpoint: input.endpoint })).toEqual({ removed: false });
    expect(await store.listFor('ana')).toHaveLength(1);
    expect(await unsubscribe.as(ana, { endpoint: input.endpoint })).toEqual({ removed: true });
    expect(await unsubscribe.as(ana, { endpoint: input.endpoint })).toEqual({ removed: false });
  });

  test('with no Web Push runtime installed, both refuse by code — never a silent no-op', async () => {
    const subscribe = registerAction(
      'subscribePush',
      pushSubscribe({ permission: 'push:subscribe' }),
    );
    const unsubscribe = registerAction(
      'unsubscribePush',
      pushUnsubscribe({ permission: 'push:subscribe' }),
    );
    expect(await refusal(async () => subscribe.as(ana, await body()))).toBe(
      'X_PWA_PUSH_UNCONFIGURED',
    );
    expect(
      await refusal(async () =>
        unsubscribe.as(ana, { endpoint: 'https://fcm.example.test/send/abc' }),
      ),
    ).toBe('X_PWA_PUSH_UNCONFIGURED');
  });
});
