// A push device ends with the sign-in that made it, through the real seams: `@ultimat3/auth`'s
// sessions and revocations, `pushSubscribe()` called as the actor `authenticate` resolved, and
// `pushToActor` POSTing to a stub push service. Run over the memory store and over stores with
// fewer optional methods, which the listener serves by reading and removing.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { resetActions } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import {
  type Auth,
  authenticate,
  createSession,
  defineAuth,
  disableUser,
  logout,
  memoryAuthAdapter,
  revokeOrgSessions,
  revokeOtherSessions,
  revokeSession,
  revokeSessionsCreatedBefore,
  rotateSession,
} from '@ultimat3/auth';
import type { Actor, FrozenClock } from '@ultimat3/core';
import { frozenClock } from '@ultimat3/core';
import {
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { pushSubscribe } from './push-actions';
import { encodeBase64Url } from './push-bytes';
import { installWebPush, resetWebPush } from './push-runtime';
import type { PushSubscriptionStore } from './push-store';
import { memoryPushSubscriptionStore } from './push-store';
import { DEV_VAPID_KEYS } from './vapid-keys';
import { pushToActor } from './web-push';

// The push-actions suite's reason: `can()` asserts the permission when the policy is built.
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

const HOST = 'https://push.example.test';

/** A store with only the three required methods plus the cutoff statement. */
const minimalStore = (): PushSubscriptionStore => {
  const inner = memoryPushSubscriptionStore();
  const innerCutoff = inner.removeForSessionsBefore;
  if (innerCutoff === undefined) expect.unreachable('memory store must support cutoff removal');
  return {
    save: (record) => inner.save(record),
    listFor: (actorId) => inner.listFor(actorId),
    remove: (endpoint, actorId) => inner.remove(endpoint, actorId),
    removeForSessionsBefore: (cutoff, actorId) => innerCutoff(cutoff, actorId),
  };
};

/** A store that keeps the statement but omits both per-session optional methods. */
const withoutPerSessionOptional = (): PushSubscriptionStore => {
  const inner = memoryPushSubscriptionStore();
  const innerCutoff = inner.removeForSessionsBefore;
  const innerExact = inner.removeExact;
  if (innerCutoff === undefined || innerExact === undefined) {
    expect.unreachable('memory store must support cutoff and exact removal');
  }
  return {
    save: (record) => inner.save(record),
    listFor: (actorId) => inner.listFor(actorId),
    remove: (endpoint, actorId) => inner.remove(endpoint, actorId),
    removeExact: (subscription) => innerExact(subscription),
    removeForSessionsBefore: (cutoff, actorId) => innerCutoff(cutoff, actorId),
  };
};

const keys = async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  return {
    p256dh: encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    auth: encodeBase64Url(new Uint8Array(16).fill(7)),
  };
};

interface World {
  readonly auth: Auth;
  readonly store: PushSubscriptionStore;
  /** Endpoints the stub push service was POSTed to, in order. */
  readonly posted: string[];
  /** What `installWebPush` answered. */
  readonly release: () => void;
  signIn(): Promise<{ readonly token: string; readonly id: string; readonly actor: Actor }>;
  subscribe(actor: Actor, device: string): Promise<void>;
  /** The endpoints one notification to ana reaches. */
  receivers(): Promise<readonly string[]>;
  devices(): Promise<readonly string[]>;
  seed(endpoint: string, actorId: string, createdAt: number): Promise<void>;
}

async function world(store: PushSubscriptionStore): Promise<World> {
  const clock = frozenClock(1_800_000_000_000);
  const adapter = memoryAuthAdapter(clock);
  const auth = defineAuth({ adapter, clock });
  await adapter.createUser({
    id: 'ana',
    email: 'ana@corp.test',
    passwordHash: null,
    orgId: 'o1',
    roles: [],
    createdAt: new Date(0),
  });
  await adapter.updateUser('ana', { permissions: ['push:subscribe'] });
  const posted: string[] = [];
  const release = await installWebPush({
    store,
    keys: DEV_VAPID_KEYS,
    subject: 'mailto:ops@example.test',
    pushHosts: ['push.example.test'],
    translate: () => (key) => key,
    fetch: (async (input: string | URL | Request) => {
      posted.push(new Request(input).url);
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch,
  });
  const subscribeAction = registerAction(
    'subscribePush',
    pushSubscribe({ permission: 'push:subscribe' }),
  );
  return {
    auth,
    store,
    posted,
    release,
    async signIn() {
      const issued = await createSession(auth.sessions, { userId: 'ana' });
      return {
        token: issued.token,
        id: issued.session.id,
        actor: await authenticate(auth, issued.token),
      };
    },
    async subscribe(actor, device) {
      await subscribeAction.as(actor, {
        endpoint: `${HOST}/${device}`,
        expirationTime: null,
        keys: await keys(),
        locale: 'en',
        timeZone: 'Europe/Berlin',
      });
    },
    async receivers() {
      posted.length = 0;
      await pushToActor('ana', { titleKey: 'push.title', bodyKey: 'push.body', url: '/' });
      return [...posted];
    },
    async devices() {
      return (await store.listFor('ana')).map((row) => row.endpoint);
    },
    async seed(endpoint, actorId, createdAt) {
      await store.save({
        endpoint,
        keys: await keys(),
        locale: 'en',
        timeZone: 'Europe/Berlin',
        actorId,
        createdAt,
        expirationTime: null,
      });
    },
  };
}

const STORES = [
  ['the memory store', memoryPushSubscriptionStore],
  ['a store with only the required methods and the cutoff statement', minimalStore],
  ['a store without the per-session optional methods', withoutPerSessionOptional],
] as const;

describe.each(STORES)('unit · a push device and its sign-in, over %s', (_, makeStore) => {
  test('one user, two sessions, a device each: signing out of one removes only its device, and disabling the account removes the other', async () => {
    const w = await world(makeStore());
    const laptop = await w.signIn();
    const phone = await w.signIn();
    expect(laptop.actor.sessionId).toBe(laptop.id);
    await w.subscribe(laptop.actor, 'laptop');
    await w.subscribe(phone.actor, 'phone');
    expect(await w.store.listFor('ana')).toMatchObject([
      { endpoint: `${HOST}/laptop`, sessionId: laptop.id },
      { endpoint: `${HOST}/phone`, sessionId: phone.id },
    ]);

    expect(await logout(w.auth, laptop.token)).toBe(true);
    expect(await w.devices()).toEqual([`${HOST}/phone`]);
    expect(await w.receivers()).toEqual([`${HOST}/phone`]);

    await disableUser(w.auth, 'ana', 'offboarded');
    expect(await w.devices()).toEqual([]);
    expect(await w.receivers()).toEqual([]);
  });

  test('a row stored with no session receives nothing once its holder signs out of any session', async () => {
    const w = await world(makeStore());
    await w.seed(`${HOST}/before`, 'ana', 0);
    const laptop = await w.signIn();
    const other = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    expect(await w.receivers()).toEqual([`${HOST}/before`, `${HOST}/laptop`]);

    expect(await revokeSession(w.auth.sessions, other.id)).toBe(true);
    expect(await w.receivers()).toEqual([`${HOST}/laptop`]);
  });

  test('a rotated session keeps its device, and signing out of the new id removes it', async () => {
    const w = await world(makeStore());
    const laptop = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    const session = await w.auth.adapter.getSession(laptop.id);
    if (session === null) return expect.unreachable('the session was not stored');
    const rotated = await rotateSession(w.auth.sessions, session);
    expect(await w.store.listFor('ana')).toMatchObject([{ sessionId: rotated.session.id }]);

    expect(await logout(w.auth, rotated.token)).toBe(true);
    expect(await w.devices()).toEqual([]);
  });

  test('signing out everywhere else keeps the current device only', async () => {
    const w = await world(makeStore());
    const laptop = await w.signIn();
    const phone = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    await w.subscribe(phone.actor, 'phone');
    expect(await revokeOtherSessions(w.auth.sessions, 'ana', phone.id)).toBe(1);
    expect(await w.devices()).toEqual([`${HOST}/phone`]);
  });

  test('revokeSessionsCreatedBefore removes only devices created before the cutoff', async () => {
    const w = await world(makeStore());
    const clock = w.auth.clock as FrozenClock;
    await w.seed(`${HOST}/early-device`, 'ana', clock.now().getTime());
    clock.advance(60_000);
    await w.seed(`${HOST}/late-device`, 'ana', clock.now().getTime());
    expect(await w.devices()).toEqual([`${HOST}/early-device`, `${HOST}/late-device`]);

    const before = new Date(clock.now().getTime() - 30_000);
    await revokeSessionsCreatedBefore(w.auth, before, 'SESSION_SECRET rotated');

    // The device whose row was created before the cutoff is gone; the newer one still delivers.
    expect(await w.devices()).toEqual([`${HOST}/late-device`]);
    expect(await w.receivers()).toEqual([`${HOST}/late-device`]);
  });

  test('revokeSessionsCreatedBefore removes sessionless rows created before the cutoff', async () => {
    const w = await world(makeStore());
    const clock = w.auth.clock as FrozenClock;
    await w.seed(`${HOST}/sessionless`, 'ana', clock.now().getTime() - 120_000);
    await w.seed(`${HOST}/new-device`, 'ana', clock.now().getTime());
    expect([...(await w.receivers())].sort()).toEqual([
      `${HOST}/new-device`,
      `${HOST}/sessionless`,
    ]);

    await revokeSessionsCreatedBefore(w.auth, new Date(clock.now().getTime() - 60_000), 'rotated');
    expect(await w.devices()).toEqual([`${HOST}/new-device`]);
  });

  test('two overlapping sweeps each remove only their own range', async () => {
    const w = await world(makeStore());
    const clock = w.auth.clock as FrozenClock;
    await w.seed(`${HOST}/dev1`, 'ana', clock.now().getTime());
    clock.advance(30_000);
    await w.seed(`${HOST}/dev2`, 'ana', clock.now().getTime());
    clock.advance(30_000);
    await w.seed(`${HOST}/dev3`, 'ana', clock.now().getTime());
    expect(await w.devices()).toEqual([`${HOST}/dev1`, `${HOST}/dev2`, `${HOST}/dev3`]);

    await revokeSessionsCreatedBefore(w.auth, new Date(clock.now().getTime() - 45_000), 'first');
    expect(await w.devices()).toEqual([`${HOST}/dev2`, `${HOST}/dev3`]);
    await revokeSessionsCreatedBefore(w.auth, new Date(clock.now().getTime() - 15_000), 'second');
    expect(await w.devices()).toEqual([`${HOST}/dev3`]);
  });
});

describe('unit · the session listener and the runtime', () => {
  test('the release installWebPush answered stops hearing sign-outs, and so does a reset', async () => {
    for (const stop of ['release', 'reset'] as const) {
      const store = memoryPushSubscriptionStore();
      const w = await world(store);
      const laptop = await w.signIn();
      await w.subscribe(laptop.actor, 'laptop');
      if (stop === 'release') w.release();
      else resetWebPush();
      expect(await logout(w.auth, laptop.token)).toBe(true);
      expect((await store.listFor('ana')).map((row) => row.endpoint)).toEqual([`${HOST}/laptop`]);
      resetActions();
    }
  });

  test('an actor with no session stores a device with no session', async () => {
    const w = await world(memoryPushSubscriptionStore());
    const laptop = await w.signIn();
    const { sessionId: _, ...sessionless } = laptop.actor;
    await w.subscribe(sessionless as Actor, 'laptop');
    const [row] = await w.store.listFor('ana');
    expect(row?.endpoint).toBe(`${HOST}/laptop`);
    expect(row !== undefined && 'sessionId' in row).toBe(false);
  });

  test("an org sweep removes every member's devices, including one joining after member lookup", async () => {
    const adapter = memoryAuthAdapter();
    const auth = defineAuth({ adapter });
    await adapter.createUser({
      id: 'ana',
      email: 'ana@corp.test',
      passwordHash: null,
      orgId: 'o1',
      roles: [],
      createdAt: new Date(0),
    });
    const store = memoryPushSubscriptionStore();
    const posted: string[] = [];
    const release = await installWebPush({
      store,
      keys: DEV_VAPID_KEYS,
      subject: 'mailto:ops@example.test',
      pushHosts: ['push.example.test'],
      translate: () => (key) => key,
      fetch: (async (input: string | URL | Request) => {
        posted.push(new Request(input).url);
        return new Response(null, { status: 201 });
      }) as unknown as typeof fetch,
    });
    const subscribeAction = registerAction(
      'subscribePush',
      pushSubscribe({ permission: 'push:subscribe' }),
    );
    const subscribe = async (userId: string) => {
      await adapter.updateUser(userId, { permissions: ['push:subscribe'] });
      const issued = await createSession(auth.sessions, { userId });
      const actor = await authenticate(auth, issued.token);
      await subscribeAction.as(actor, {
        endpoint: `${HOST}/${userId}-device`,
        expirationTime: null,
        keys: await keys(),
        locale: 'en',
        timeZone: 'Europe/Berlin',
      });
    };
    await subscribe('ana');
    // Bob joins between the member lookup and the delete, driven from the first enumeration so
    // the test exercises the real interleaving rather than a fixture that pre-satisfies it.
    const lookup = adapter.listUsersByOrg.bind(adapter);
    let lookups = 0;
    adapter.listUsersByOrg = async (orgId, query) => {
      lookups += 1;
      if (lookups === 2) {
        await adapter.createUser({
          id: 'bob',
          email: 'bob@corp.test',
          passwordHash: null,
          orgId: 'o1',
          roles: [],
          createdAt: new Date(0),
        });
        await subscribe('bob');
      }
      return await lookup(orgId, query);
    };

    await revokeOrgSessions(auth, 'o1', 'IR');
    expect(lookups).toBe(2);
    // Bob's device was there before the delete and must be cleaned by the follow-up event.
    expect((await store.listFor('bob')).map((r) => r.endpoint)).toEqual([]);
    expect(await store.listFor('ana')).toEqual([]);
    expect(await store.listFor('bob')).toEqual([]);
    await pushToActor('ana', { titleKey: 'push.title', bodyKey: 'push.body', url: '/' });
    expect(posted).toEqual([]);
    release();
  });

  test('an org sweep leaves a device of a member outside the org', async () => {
    const adapter = memoryAuthAdapter();
    const auth = defineAuth({ adapter });
    for (const [id, org] of [
      ['ana', 'o1'],
      ['cy', 'o2'],
    ] as const) {
      await adapter.createUser({
        id,
        email: `${id}@corp.test`,
        passwordHash: null,
        orgId: org,
        roles: [],
        createdAt: new Date(0),
      });
      await adapter.updateUser(id, { permissions: ['push:subscribe'] });
    }
    const store = memoryPushSubscriptionStore();
    const release = await installWebPush({
      store,
      keys: DEV_VAPID_KEYS,
      subject: 'mailto:ops@example.test',
      pushHosts: ['push.example.test'],
      translate: () => (key) => key,
      fetch: (async () => new Response(null, { status: 201 })) as unknown as typeof fetch,
    });
    const subscribeAction = registerAction(
      'subscribePush',
      pushSubscribe({ permission: 'push:subscribe' }),
    );
    for (const id of ['ana', 'cy']) {
      const issued = await createSession(auth.sessions, { userId: id });
      await subscribeAction.as(await authenticate(auth, issued.token), {
        endpoint: `${HOST}/${id}-device`,
        expirationTime: null,
        keys: await keys(),
        locale: 'en',
        timeZone: 'Europe/Berlin',
      });
    }

    expect(await revokeOrgSessions(auth, 'o1', 'IR')).toBe(1);
    expect(await store.listFor('ana')).toEqual([]);
    expect((await store.listFor('cy')).map((row) => row.endpoint)).toEqual([`${HOST}/cy-device`]);
    release();
  });

  test('a throwing rotated listener does not reject the rotation: the replacement is returned and the old id is gone', async () => {
    const w = await world(memoryPushSubscriptionStore());
    const laptop = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    const session = await w.auth.adapter.getSession(laptop.id);
    if (session === null) return expect.unreachable('the session was not stored');

    const { onSessionEvent } = await import('@ultimat3/auth');
    let calls = 0;
    class ListenerFailure extends Error {}
    const release = onSessionEvent((event) => {
      if (event.kind !== 'rotated') return;
      calls += 1;
      if (calls === 1) throw new ListenerFailure('push listener failure');
    });

    const rotated = await rotateSession(w.auth.sessions, session);
    expect(rotated.session.id).not.toBe(laptop.id);
    expect(calls).toBe(1);
    expect(await w.auth.adapter.getSession(laptop.id)).toBeNull();
    expect(await w.auth.adapter.getSession(rotated.session.id)).not.toBeNull();
    expect(await w.store.listFor('ana')).toMatchObject([{ sessionId: rotated.session.id }]);
    release();
  });

  test('the store interface keeps removeForSession, moveSession and removeForSessionsBefore optional', async () => {
    // A custom store supplying only the three required methods still satisfies the seam.
    const minimal: PushSubscriptionStore = {
      save: async () => {},
      listFor: async () => [],
      remove: async () => false,
    };
    expect(minimal.removeForSession).toBeUndefined();
    expect(minimal.moveSession).toBeUndefined();
    expect(minimal.removeForSessionsBefore).toBeUndefined();
    const w = await world(minimal);
    const laptop = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    expect(await logout(w.auth, laptop.token)).toBe(true);
    w.release();
  });
});
