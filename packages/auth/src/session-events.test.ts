// Every function that ends or re-ids a session announces it on `onSessionEvent`, so a higher tier
// (a push device in `@ultimat3/pwa`) can end what the sign-in owned. The failure case first: a
// listener that throws fails the revocation and leaves the session alive, so a retry ends both.

import { afterEach, describe, expect, test } from 'bun:test';
import { type FrozenClock, frozenClock } from '@ultimat3/core';
import { type Auth, authenticate, defineAuth, logout } from './auth';
import { AuthError, authWriteFailed } from './errors';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import { actorFromApiKey } from './policy-bridge';
import { updatePrivileges } from './privileges';
import {
  disableUser,
  revokeOrgSessions,
  revokeSessionsCreatedBefore,
  revokeUserSessions,
} from './revocation';
import { createSession, revokeOtherSessions, revokeSession, rotateSession } from './session';
import { onSessionEvent, type SessionEvent } from './session-events';

const START = 1_700_000_000_000;
const releases: (() => void)[] = [];

afterEach(() => {
  for (const release of releases.splice(0)) release();
});

const heard = (): SessionEvent[] => {
  const events: SessionEvent[] = [];
  releases.push(onSessionEvent((event) => void events.push(event)));
  return events;
};

const setup = async (): Promise<{
  auth: Auth;
  adapter: MemoryAuthAdapter;
  clock: FrozenClock;
}> => {
  const adapter = memoryAuthAdapter();
  const clock = frozenClock(START);
  const auth = defineAuth({ adapter, clock });
  await adapter.createUser({
    id: 'alice',
    email: 'alice@corp.test',
    passwordHash: null,
    orgId: 'org-1',
    roles: [],
    createdAt: new Date(0),
  });
  return { auth, adapter, clock };
};

describe('session events', () => {
  test('a listener that throws fails the sign-out, and the session is still there to retry', async () => {
    const { auth, adapter } = await setup();
    const issued = await createSession(auth.sessions, { userId: 'alice' });
    releases.push(
      onSessionEvent(() => {
        throw authWriteFailed('deleteSession', 'a listener');
      }),
    );
    await expect(logout(auth, issued.token)).rejects.toBeInstanceOf(AuthError);
    expect(await adapter.getSession(issued.session.id)).not.toBeNull();
  });

  test('sign-out and revoking one session announce that session, before it is deleted', async () => {
    const { auth, adapter } = await setup();
    const a = await createSession(auth.sessions, { userId: 'alice' });
    const b = await createSession(auth.sessions, { userId: 'alice' });
    const alive: boolean[] = [];
    releases.push(
      onSessionEvent(async (event) => {
        if (event.kind === 'ended')
          alive.push((await adapter.getSession(event.sessionId)) !== null);
      }),
    );
    const events = heard();
    expect(await logout(auth, a.token)).toBe(true);
    expect(await revokeSession(auth.sessions, b.session.id)).toBe(true);
    expect(events).toEqual([
      { kind: 'ended', userId: 'alice', sessionId: a.session.id },
      { kind: 'ended', userId: 'alice', sessionId: b.session.id },
    ]);
    expect(alive).toEqual([true, true]);
    // An id no row holds is announced to nobody: there is no user to name.
    expect(await revokeSession(auth.sessions, 'no-such-session')).toBe(false);
    expect(events).toHaveLength(2);
  });

  test("a user's sessions ending are announced with the one kept, or none", async () => {
    const { auth } = await setup();
    const keep = await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'alice' });
    const events = heard();
    expect(await revokeOtherSessions(auth.sessions, 'alice', keep.session.id)).toBe(1);
    expect(await revokeUserSessions(auth, 'alice', 'password changed')).toBe(1);
    expect((await disableUser(auth, 'alice', 'offboarded')).sessionsRevoked).toBe(0);
    expect(events).toEqual([
      { kind: 'ended-for-user', userId: 'alice', keepSessionId: keep.session.id },
      { kind: 'ended-for-user', userId: 'alice', keepSessionId: null },
      { kind: 'ended-for-user', userId: 'alice', keepSessionId: null },
    ]);
  });

  test('the org sweep names its members, the cutoff sweep a copy of its instant, and each deletes only its own', async () => {
    const { auth, adapter, clock } = await setup();
    await adapter.createUser({
      id: 'bob',
      email: 'bob@corp.test',
      passwordHash: null,
      orgId: 'org-2',
      roles: [],
      createdAt: new Date(START),
    });
    await createSession(auth.sessions, { userId: 'alice' });
    const swept = await createSession(auth.sessions, { userId: 'bob' });
    const live: Record<string, number>[] = [];
    const count = async () => ({
      alice: (await adapter.listSessions('alice')).length,
      bob: (await adapter.listSessions('bob')).length,
    });
    // What each listener saw still standing: it runs before the delete.
    releases.push(onSessionEvent(async () => void live.push(await count())));
    const events = heard();
    expect(await revokeOrgSessions(auth, 'org-1', 'IR')).toBe(1);
    expect(await count()).toEqual({ alice: 0, bob: 1 });

    clock.advance(1_000);
    const later = await createSession(auth.sessions, { userId: 'bob' });
    const before = new Date(START + 1);
    expect(await revokeSessionsCreatedBefore(auth, before, 'secret rotated')).toBe(1);
    expect((await adapter.listSessions('bob')).map((row) => row.id)).toEqual([later.session.id]);

    expect(events).toEqual([
      { kind: 'ended-for-org', orgId: 'org-1', userIds: ['alice'] },
      // The adapter can list them, so each session the sweep deletes is announced ended first.
      { kind: 'ended', userId: 'bob', sessionId: swept.session.id },
      { kind: 'ended-before', before },
    ]);
    expect(live).toEqual([
      { alice: 1, bob: 1 },
      { alice: 0, bob: 2 },
      { alice: 0, bob: 2 },
    ]);
    // A listener rewriting its copy moves no cutoff.
    const event = events[2];
    if (event?.kind !== 'ended-before') return expect.unreachable('no ended-before event');
    expect(event.before).not.toBe(before);
  });

  test('a rotation a later listener refuses moves back what an earlier one moved, and keeps the old session', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    // A device's owner, moved as pwa's listener moves it — registered before the one that throws.
    let owner = own.session.id;
    releases.push(
      onSessionEvent((event) => {
        if (event.kind === 'rotated' && event.from === owner) owner = event.to;
      }),
    );
    let refused = false;
    releases.push(
      onSessionEvent((event) => {
        if (event.kind !== 'rotated' || refused) return;
        refused = true;
        throw authWriteFailed('moveSession', 'a listener');
      }),
    );
    await expect(rotateSession(auth.sessions, own.session)).rejects.toBeInstanceOf(AuthError);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([own.session.id]);
    expect(owner).toBe(own.session.id);
  });

  test('a rotation whose undo fails too still deletes the replacement and reports the first failure', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const first = authWriteFailed('moveSession', 'the first call');
    let calls = 0;
    releases.push(
      onSessionEvent(() => {
        calls += 1;
        throw calls === 1 ? first : authWriteFailed('moveSession', 'the undo');
      }),
    );
    await expect(rotateSession(auth.sessions, own.session)).rejects.toBe(first);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([own.session.id]);
  });

  test('of two rotations of one session, the loser ends its replacement and announces it', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const events = heard();
    const first = await rotateSession(auth.sessions, own.session);
    await expect(rotateSession(auth.sessions, own.session)).rejects.toBeInstanceOf(AuthError);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([first.session.id]);
    const loser = events[1];
    if (loser?.kind !== 'rotated') return expect.unreachable('no second rotation announced');
    expect(events[2]).toEqual({ kind: 'ended', userId: 'alice', sessionId: loser.to });
  });

  test('a rotation announces the old id and the new one; a password change ends the others first', async () => {
    const { auth } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const events = heard();
    const rotated = await rotateSession(auth.sessions, own.session);
    expect(events).toEqual([
      { kind: 'rotated', userId: 'alice', from: own.session.id, to: rotated.session.id },
    ]);

    events.length = 0;
    const result = await updatePrivileges(
      auth,
      'alice',
      { passwordHash: 'new-hash' },
      rotated.session,
    );
    const next = result.session?.session.id;
    expect(events).toEqual([
      { kind: 'ended-for-user', userId: 'alice', keepSessionId: rotated.session.id },
      { kind: 'rotated', userId: 'alice', from: rotated.session.id, to: next ?? '' },
      { kind: 'ended-for-user', userId: 'alice', keepSessionId: next ?? '' },
    ]);
  });

  test('an expired session and a disabled account met at authenticate are announced', async () => {
    const { auth, adapter, clock } = await setup();
    const disabled = await createSession(auth.sessions, { userId: 'alice' });
    const expired = await createSession(auth.sessions, { userId: 'alice' });
    const events = heard();
    clock.advance(auth.sessions.policy.idleTtlMs + 1);
    await expect(authenticate(auth, expired.token)).rejects.toBeInstanceOf(AuthError);
    await adapter.updateUser('alice', { disabledAt: new Date(START) });
    await adapter.updateSession(disabled.session.id, { lastSeenAt: clock.now() });
    await expect(authenticate(auth, disabled.token)).rejects.toBeInstanceOf(AuthError);
    expect(events).toEqual([
      { kind: 'ended', userId: 'alice', sessionId: expired.session.id },
      { kind: 'ended', userId: 'alice', sessionId: disabled.session.id },
    ]);
  });

  test('a released listener hears nothing', async () => {
    const { auth } = await setup();
    const events: SessionEvent[] = [];
    const release = onSessionEvent((event) => void events.push(event));
    release();
    await revokeUserSessions(auth, 'alice', 'test');
    expect(events).toEqual([]);
  });
});

describe('the session id on the actor', () => {
  test('a cookie sign-in carries its session id; an api key carries none', async () => {
    const { auth } = await setup();
    const issued = await createSession(auth.sessions, { userId: 'alice' });
    expect((await authenticate(auth, issued.token)).sessionId).toBe(issued.session.id);
    const agent = actorFromApiKey(
      {
        id: 'key-1',
        prefix: 'ult_test_key-1',
        keyHash: 'h',
        userId: 'alice',
        orgId: 'org-1',
        scopes: [],
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
        createdAt: new Date(START),
      },
      null,
    );
    expect('sessionId' in agent).toBe(false);
  });
});
