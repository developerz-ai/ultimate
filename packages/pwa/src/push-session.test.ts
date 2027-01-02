// A push device ends with the sign-in that made it, through the real seams: `@ultimat3/auth`'s
// sessions and revocations, `pushSubscribe()` called as the actor `authenticate` resolved, and
// `pushToActor` POSTing to a stub push service. Run over the memory store and over a store with
// neither `removeForSession` nor `moveSession`, which the listener serves by reading and removing.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { resetActions } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import {
  type Auth,
  authenticate,
  confirmTotpEnrolment,
  createSession,
  defineAuth,
  disableUser,
  enrolTotp,
  logout,
  memoryAuthAdapter,
  onSessionEvent,
  revokeOrgSessions,
  revokeOtherSessions,
  revokeSession,
  revokeSessionsCreatedBefore,
  revokeUserSessions,
  rotateSession,
  totpCode,
  totpStep,
  updatePrivileges,
} from '@ultimat3/auth';
import { type Actor, installLogSink } from '@ultimat3/core';
import {
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { pushSubscribe } from './push-actions';
import { encodeBase64Url } from './push-bytes';
import { installWebPush, resetWebPush } from './push-runtime';
import { pushSessionListener } from './push-session';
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

/** The built-in store's two statements hidden: what an app's own store without them offers. */
const withoutSessionStatements = (): PushSubscriptionStore => {
  const inner = memoryPushSubscriptionStore();
  return {
    save: (record) => inner.save(record),
    listFor: (actorId) => inner.listFor(actorId),
    remove: (endpoint, actorId) => inner.remove(endpoint, actorId),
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
  /** `bornMs` back-dates the session, as one minted under an older secret reads. */
  signIn(
    bornMs?: number,
  ): Promise<{ readonly token: string; readonly id: string; readonly actor: Actor }>;
  subscribe(actor: Actor, device: string): Promise<void>;
  /** The endpoints one notification to ana reaches. */
  receivers(): Promise<readonly string[]>;
  devices(): Promise<readonly string[]>;
}

async function world(store: PushSubscriptionStore): Promise<World> {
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
    }) as typeof fetch,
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
    async signIn(bornMs) {
      const issued = await createSession(auth.sessions, {
        userId: 'ana',
        mfaSatisfied: true,
        ...(bornMs === undefined ? {} : { createdAt: new Date(bornMs) }),
      });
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
      return [...posted].sort();
    },
    async devices() {
      return (await store.listFor('ana')).map((row) => row.endpoint);
    },
  };
}

const STORES = [
  ['the memory store', memoryPushSubscriptionStore],
  ['a store with no session statements', withoutSessionStatements],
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
    // As a row stored before `session_id` existed reads: no `sessionId` at all.
    await w.store.save({
      endpoint: `${HOST}/before`,
      keys: await keys(),
      locale: 'en',
      timeZone: 'Europe/Berlin',
      actorId: 'ana',
      createdAt: 0,
      expirationTime: null,
    });
    const laptop = await w.signIn();
    const other = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    expect(await w.receivers()).toEqual([`${HOST}/before`, `${HOST}/laptop`]);

    // A session that subscribed nothing: the sessionless row still goes, the laptop's stays.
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

  test('signing out after a failed move removes the orphan without touching another live session', async () => {
    const inner = makeStore();
    let failWrite = false;
    const store: PushSubscriptionStore = {
      ...inner,
      save: (row) => (failWrite ? Promise.reject('push store unavailable') : inner.save(row)),
      ...(inner.moveSession === undefined
        ? {}
        : { moveSession: () => Promise.reject('push store unavailable') }),
    };
    const w = await world(store);
    const laptop = await w.signIn();
    const phone = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    await w.subscribe(phone.actor, 'phone');
    const session = await w.auth.adapter.getSession(laptop.id);
    if (session === null) return expect.unreachable('the session was not stored');

    const releaseLogSink = installLogSink(() => undefined);
    failWrite = true;
    try {
      const rotated = await rotateSession(w.auth.sessions, session);
      expect((await authenticate(w.auth, rotated.token)).sessionId).toBe(rotated.session.id);
      expect(await w.auth.adapter.getSession(laptop.id)).toBeNull();
      expect(await store.listFor('ana')).toMatchObject([
        { endpoint: `${HOST}/laptop`, sessionId: laptop.id },
        { endpoint: `${HOST}/phone`, sessionId: phone.id },
      ]);

      // A listener that did not see the rotation still reconciles from the stores on sign-out.
      w.release();
      const releaseListener = onSessionEvent(pushSessionListener(store));
      try {
        expect(await logout(w.auth, rotated.token)).toBe(true);
        expect(await w.devices()).toEqual([`${HOST}/phone`]);
      } finally {
        releaseListener();
      }
    } finally {
      releaseLogSink();
    }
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

  test('a creation-time sweep removes the devices of the sessions it ends, and no other', async () => {
    const w = await world(makeStore());
    const phone = await w.signIn();
    const cutoff = (await w.auth.adapter.getSession(phone.id))?.createdAt;
    if (cutoff === undefined) return expect.unreachable('the session was not stored');
    const laptop = await w.signIn(cutoff.getTime() - 60_000);
    await w.subscribe(laptop.actor, 'laptop');
    await w.subscribe(phone.actor, 'phone');
    expect(await revokeSessionsCreatedBefore(w.auth, cutoff, 'SESSION_SECRET rotated')).toBe(1);
    expect(await w.devices()).toEqual([`${HOST}/phone`]);
    expect(await w.receivers()).toEqual([`${HOST}/phone`]);
  });
});

describe.each(STORES)(
  'unit · a sign-in between an end and its clean-up, over %s',
  (_, makeStore) => {
    /** The clean-up runs after one listener that signs in again, and registers the browser of that sign-in. */
    const signsInMeanwhile = async () => {
      let again = async (): Promise<void> => undefined;
      const release = onSessionEvent(async ({ kind }) => {
        if (kind === 'ended-for-user' || kind === 'ended-for-org') await again();
      });
      const w = await world(makeStore());
      const laptop = await w.signIn();
      await w.subscribe(laptop.actor, 'laptop');
      again = async () => {
        again = async () => undefined;
        const phone = await w.signIn();
        await w.subscribe(phone.actor, 'phone');
      };
      return { w, laptop, release };
    };

    test('an authenticator added: the device of that sign-in stays, and so does the own one', async () => {
      const { w, laptop, release } = await signsInMeanwhile();
      try {
        const tablet = await w.signIn();
        await w.subscribe(tablet.actor, 'tablet');
        const { secret } = enrolTotp(w.auth, { account: 'ana@corp.test' });
        const code = totpCode(secret, totpStep(w.auth.clock.now()));
        const done = await confirmTotpEnrolment(w.auth, { actor: laptop.actor, secret, code });
        expect(done).not.toBeNull();
        expect(await w.receivers()).toEqual([`${HOST}/laptop`, `${HOST}/phone`]);
      } finally {
        release();
      }
    });

    test('a password changed: the device of that sign-in stays, and a row of no sign-in goes', async () => {
      const { w, release } = await signsInMeanwhile();
      try {
        const { sessionId: _, ...sessionless } = (await w.signIn()).actor;
        await w.subscribe(sessionless as Actor, 'before');
        await updatePrivileges(w.auth, 'ana', { passwordHash: 'new-hash' });
        expect(await w.receivers()).toEqual([`${HOST}/phone`]);
      } finally {
        release();
      }
    });

    test('a row of no sign-in goes where nobody else has a device', async () => {
      const w = await world(makeStore());
      const { sessionId: _, ...sessionless } = (await w.signIn()).actor;
      await w.subscribe(sessionless as Actor, 'before');
      await updatePrivileges(w.auth, 'ana', { passwordHash: 'new-hash' });
      expect(await w.devices()).toEqual([]);
    });

    test.each([
      ['signed out everywhere', (auth: Auth) => revokeUserSessions(auth, 'ana', 'test')],
      ['the organisation signed out', (auth: Auth) => revokeOrgSessions(auth, 'o1', 'test')],
    ] as const)('%s: that sign-in is over as well, and its device goes', async (_name, end) => {
      const { w, release } = await signsInMeanwhile();
      try {
        expect(await end(w.auth)).toBe(2);
        expect(await w.devices()).toEqual([]);
      } finally {
        release();
      }
    });
  },
);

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

  test('a sweep that names no session leaves every device: none can be told apart', async () => {
    const w = await world(memoryPushSubscriptionStore());
    const laptop = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    await pushSessionListener(w.store)({ kind: 'ended-before', before: new Date(8.64e15) });
    expect(await w.devices()).toEqual([`${HOST}/laptop`]);
  });

  test('a subscribe that saves after its sign-out was cleaned up takes its row back', async () => {
    const w = await world(memoryPushSubscriptionStore());
    const laptop = await w.signIn();
    // The request authenticated, then the sign-out ran its listener and deleted the session.
    expect(await logout(w.auth, laptop.token)).toBe(true);
    await w.subscribe(laptop.actor, 'laptop');
    expect(await w.devices()).toEqual([]);
  });

  test('a sign-out of every session waits for a subscribe in flight, then removes its row', async () => {
    const inner = memoryPushSubscriptionStore();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saving = (): void => undefined;
    const saveStarted = new Promise<void>((resolve) => {
      saving = resolve;
    });
    const w = await world({
      ...inner,
      save: async (record) => {
        saving();
        await gate;
        return await inner.save(record);
      },
    });
    const laptop = await w.signIn();
    const subscribing = w.subscribe(laptop.actor, 'laptop');
    await saveStarted;
    let disabled = false;
    const disabling = disableUser(w.auth, 'ana', 'offboarded').then(() => {
      disabled = true;
    });
    // Every store call here is a resolved promise: a listener that did not wait would be done.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const waited = !disabled;
    release();
    expect(waited).toBe(true);
    await Promise.all([subscribing, disabling]);
    expect(await inner.listFor('ana')).toEqual([]);
  });

  test("an org sweep removes every member's devices", async () => {
    const w = await world(memoryPushSubscriptionStore());
    const laptop = await w.signIn();
    await w.subscribe(laptop.actor, 'laptop');
    expect(await revokeOrgSessions(w.auth, 'o1', 'IR')).toBe(1);
    expect(await w.devices()).toEqual([]);
  });
});
