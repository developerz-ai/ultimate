// Every function that ends or re-ids a session announces it on `onSessionEvent`, so a higher tier
// (a push device in `@ultimat3/pwa`) can end what the sign-in owned. A failed listener on an ending
// event fails the revocation and leaves the session alive for a retry; a failed `rotated` listener
// is logged and non-fatal, because the replacement has already been committed.

import { afterEach, describe, expect, test } from 'bun:test';
import { type FrozenClock, frozenClock, installLogSink } from '@ultimat3/core';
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
    await createSession(auth.sessions, { userId: 'bob' });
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
      { kind: 'ended-before', before },
    ]);
    expect(live).toEqual([
      { alice: 1, bob: 1 },
      { alice: 0, bob: 2 },
    ]);
    // A listener rewriting its copy moves no cutoff.
    const event = events[1];
    if (event?.kind !== 'ended-before') return expect.unreachable('no ended-before event');
    expect(event.before).not.toBe(before);
  });

  test('a throwing rotated listener logs the failure and leaves the replacement live', async () => {
    const { auth, adapter } = await setup();
    // Seed a stale session so this test fails if a listener's throw undoes the rotation: the old
    // id would then be one of two survivors, not the replacement alone.
    await createSession(auth.sessions, { userId: 'alice' });
    const own = await createSession(auth.sessions, { userId: 'alice' });
    // The device is moved by an earlier listener; a later listener's failure must not move it back.
    let owner = own.session.id;
    releases.push(
      onSessionEvent((event) => {
        if (event.kind === 'rotated' && event.from === owner) owner = event.to;
      }),
    );
    const lines: string[] = [];
    const releaseSink = installLogSink((line) => {
      lines.push(line);
    });
    releases.push(releaseSink);
    let refused = false;
    releases.push(
      onSessionEvent((event) => {
        if (event.kind !== 'rotated' || refused) return;
        refused = true;
        throw authWriteFailed('moveSession', 'a listener');
      }),
    );
    const rotated = await rotateSession(auth.sessions, own.session);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toContain(
      rotated.session.id,
    );
    expect(await adapter.getSession(own.session.id)).toBeNull();
    expect(owner).toBe(rotated.session.id);
    expect(owner).not.toBe(own.session.id);
    const logged = lines.filter((line) => line.includes('auth.rotation-listener-failed'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(own.session.id);
    expect(logged[0]).toContain(rotated.session.id);
    expect(logged[0]).toContain('X_AUTH_WRITE_FAILED');
    expect(logged[0]).toContain('moveSession');
  });

  test('two throwing rotated listeners are both logged and the rotation still completes', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const first = authWriteFailed('moveSession', 'the first call');
    const lines: string[] = [];
    releases.push(
      installLogSink((line) => {
        lines.push(line);
      }),
    );
    let calls = 0;
    releases.push(
      onSessionEvent((event) => {
        if (event.kind !== 'rotated' || calls > 0) return;
        calls += 1;
        throw first;
      }),
    );
    releases.push(
      onSessionEvent((event) => {
        if (event.kind !== 'rotated') return;
        calls += 1;
        throw authWriteFailed('moveSession', 'the second call');
      }),
    );
    const rotated = await rotateSession(auth.sessions, own.session);
    expect(calls).toBe(2);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([
      rotated.session.id,
    ]);
    const logged = lines.filter((line) => line.includes('auth.rotation-listener-failed'));
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain('the first call');
    expect(logged[1]).toContain('the second call');
  });

  test('a stale second rotation is refused, and its minted replacement ends', async () => {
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

  // Regression: rotated event announced before replacement is minted
  test('rotated event is announced after replacement session is created but before old is deleted', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });

    const observedStates: { kind: string; sessionExists: boolean; replacementExists: boolean }[] =
      [];
    releases.push(
      onSessionEvent(async (event) => {
        if (event.kind === 'rotated') {
          const oldExists = (await adapter.getSession(event.from)) !== null;
          const newExists = (await adapter.getSession(event.to)) !== null;
          observedStates.push({
            kind: 'rotated',
            sessionExists: oldExists,
            replacementExists: newExists,
          });
        }
      }),
    );

    const rotated = await rotateSession(auth.sessions, own.session);

    // The rotated event should be announced when BOTH sessions exist
    // (the replacement was created, the old not yet deleted)
    expect(observedStates.length).toBe(1);
    const atAnnouncement = observedStates[0];
    expect(atAnnouncement).toBeDefined();
    expect(atAnnouncement?.sessionExists).toBe(true); // old still exists
    expect(atAnnouncement?.replacementExists).toBe(true); // new already created

    // After rotation completes, old is gone, new remains
    expect(await adapter.getSession(own.session.id)).toBeNull();
    expect(await adapter.getSession(rotated.session.id)).not.toBeNull();
  });

  // Regression: rotated event listener failure does not roll back rotation
  test('rotated event listener failure does not prevent rotation from completing', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });

    let listenerThrew = false;
    releases.push(
      onSessionEvent((event) => {
        if (event.kind === 'rotated') {
          listenerThrew = true;
          throw authWriteFailed('moveSession', 'listener failure');
        }
      }),
    );

    // Rotation should succeed even though listener threw
    // The failure is observed but doesn't roll back the rotation
    const rotated = await rotateSession(auth.sessions, own.session);

    expect(listenerThrew).toBe(true);
    // Rotation succeeds and answers the replacement despite the throwing listener.
    expect(rotated.session.id).not.toBe(own.session.id);
    expect(rotated.session.userId).toBe('alice');
    // The rotation completed - old session gone, new session exists
    expect(await adapter.getSession(own.session.id)).toBeNull();
    expect(await adapter.getSession(rotated.session.id)).not.toBeNull();
  });

  // Regression: ended-for-org event announced with all members at time of delete
  test('ended-for-org event is announced with members at time of delete, not earlier', async () => {
    const adapter = memoryAuthAdapter();
    const auth = defineAuth({ adapter, clock: frozenClock(START) });
    await adapter.createUser({
      id: 'alice',
      email: 'alice@corp.test',
      passwordHash: null,
      orgId: 'org-1',
      roles: ['member'],
      createdAt: new Date(START),
    });
    await createSession(auth.sessions, { userId: 'alice' });

    const announcedMembers: string[] = [];
    releases.push(
      onSessionEvent((event) => {
        if (event.kind === 'ended-for-org') {
          announcedMembers.push(...event.userIds);
        }
      }),
    );

    // Add a member BEFORE the revokeOrgSessions call
    await adapter.createUser({
      id: 'bob',
      email: 'bob@corp.test',
      passwordHash: null,
      orgId: 'org-1',
      roles: ['member'],
      createdAt: new Date(START),
    });
    await createSession(auth.sessions, { userId: 'bob' });

    await revokeOrgSessions(auth, 'org-1', 'IR');

    // Both alice and bob should be in the announced members
    expect(announcedMembers).toContain('alice');
    expect(announcedMembers).toContain('bob');
    expect(announcedMembers.length).toBe(2);
  });

  // Regression: ended-before event contains a copy of the cutoff, not the original
  test('ended-before event carries a copy of the cutoff instant', async () => {
    const { auth } = await setup();
    const originalBefore = new Date(START + 1000);

    let receivedBefore: Date | null = null;
    releases.push(
      onSessionEvent((event) => {
        receivedBefore = event.kind === 'ended-before' ? event.before : null;
      }),
    );

    await revokeSessionsCreatedBefore(auth, originalBefore, 'test');

    // The event should have a copy, not the same object
    const event: SessionEvent | undefined =
      receivedBefore === null ? undefined : { kind: 'ended-before', before: receivedBefore };
    if (event?.kind !== 'ended-before')
      expect.unreachable('the ended-before event was never announced');
    expect(event.before.getTime()).toBe(originalBefore.getTime());
    expect(event.before).not.toBe(originalBefore);
  });

  // Regression: multiple listeners for rotated - all are called
  test('all rotated listeners are called in registration order', async () => {
    const { auth } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });

    const callOrder: number[] = [];
    for (let i = 1; i <= 3; i++) {
      releases.push(
        onSessionEvent((event) => {
          if (event.kind === 'rotated') callOrder.push(i);
        }),
      );
    }

    await rotateSession(auth.sessions, own.session);
    expect(callOrder).toEqual([1, 2, 3]);
  });

  // Regression: ended-for-user with keepSessionId announced before delete
  test('ended-for-user event is announced before sessions are deleted', async () => {
    const { auth, adapter } = await setup();
    const keep = await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'alice' });

    let sessionsAtAnnounce: number | null = null;
    releases.push(
      onSessionEvent(async (event) => {
        if (event.kind === 'ended-for-user') {
          const sessions = await adapter.listSessions('alice');
          sessionsAtAnnounce = sessions.length;
        }
      }),
    );

    await revokeOtherSessions(auth.sessions, 'alice', keep.session.id);

    // At announcement time, all 3 sessions should still exist
    expect(sessionsAtAnnounce ?? -1).toBe(3);
    // After completion, only the kept one remains
    expect(await adapter.listSessions('alice')).toHaveLength(1);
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
