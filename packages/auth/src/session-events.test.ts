// Every function that ends or re-ids a session announces it on `onSessionEvent`, so a higher tier
// (a push device in `@ultimat3/pwa`) can end what the sign-in owned. An end-event listener that
// throws fails the call and leaves the session; a `rotated` listener that throws only reports,
// because a cleanup failure must never undo a privilege change.

import { afterEach, describe, expect, jest, test } from 'bun:test';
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
import {
  createSession,
  revokeOtherSessions,
  revokeSession,
  rotateSession,
  verifySession,
} from './session';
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

  // A cleanup listener is not the rotation. A push store going down must not turn a privilege
  // change back into a downgrade: the replacement stays live, the old id is gone, and the failure
  // is an operator-visible line, not a rejected updatePrivileges. Both throw shapes are covered:
  // the dispatcher awaits a listener's promise, so a rejected one must take the same path.
  for (const [label, failure] of [
    [
      'a sync throw',
      (reason: string) => {
        throw authWriteFailed('moveSession', reason);
      },
    ],
    [
      'an async rejection',
      async (reason: string) => {
        await Promise.reject(authWriteFailed('moveSession', reason));
      },
    ],
  ] as const) {
    test(`a rotated listener with ${label} reports it without undoing the rotation`, async () => {
      const { auth, adapter } = await setup();
      const own = await createSession(auth.sessions, { userId: 'alice' });
      const oldId = own.session.id;
      const lines: string[] = [];
      const releaseLogSink = installLogSink((line) => lines.push(line));
      releases.push(
        onSessionEvent((event) => {
          if (event.kind === 'rotated') {
            return failure(`push store unavailable: ${event.from} ${event.to} ${own.token}`);
          }
          return undefined;
        }),
      );
      try {
        const rotated = await rotateSession(auth.sessions, own.session);

        // The new id is a working session; the old id is gone.
        expect(rotated.session.id).not.toBe(oldId);
        expect(await auth.adapter.getSession(rotated.session.id)).not.toBeNull();
        expect(await verifySession(auth.sessions, rotated.token)).not.toBeNull();
        expect((await authenticate(auth, rotated.token)).sessionId).toBe(rotated.session.id);
        await expect(authenticate(auth, own.token)).rejects.toBeInstanceOf(AuthError);
        expect(await auth.adapter.getSession(oldId)).toBeNull();
        expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([
          rotated.session.id,
        ]);

        // One useful diagnostic, not the listener's text with both ids and the old cookie.
        const rotatedLines = lines.filter((line) => line.includes('auth.session.listener_failed'));
        expect(rotatedLines).toHaveLength(1);
        const line = rotatedLines[0];
        if (line === undefined) return expect.unreachable('expected one logged listener failure');
        expect(line).toContain('rotated');
        expect(line).not.toContain(oldId);
        expect(line).not.toContain(rotated.session.id);
        expect(line).not.toContain(rotated.token);
        expect(line).not.toContain(own.token);
        expect(line).not.toContain('push store unavailable');
        expect(line).toContain('Rotation cleanup listener failed');
      } finally {
        releaseLogSink();
      }
    });
  }

  test('a failed rotated listener does not stop the other rotated listeners', async () => {
    const { auth } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const heard: string[] = [];
    releases.push(
      onSessionEvent((event) => {
        if (event.kind === 'rotated')
          throw authWriteFailed('moveSession', 'push store unavailable');
      }),
      onSessionEvent((event) => {
        if (event.kind === 'rotated') heard.push(event.to);
      }),
      onSessionEvent((event) => {
        if (event.kind === 'rotated')
          throw authWriteFailed('moveSession', 'another listener also failed');
      }),
    );
    const lines: string[] = [];
    const releaseLogSink = installLogSink((line) => lines.push(line));
    try {
      const rotated = await rotateSession(auth.sessions, own.session);
      expect(heard).toEqual([rotated.session.id]);
      const warnings = lines.filter((line) => line.includes('auth.session.listener_failed'));
      expect(warnings).toHaveLength(2);
      expect(warnings.map((line) => JSON.parse(line))).toMatchObject([
        { level: 'warn', event: 'rotated', listenerIndex: 0 },
        { level: 'warn', event: 'rotated', listenerIndex: 2 },
      ]);
    } finally {
      releaseLogSink();
    }
  });

  test('a failed listener on an end event still fails that event closed', async () => {
    const { auth } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    releases.push(
      onSessionEvent(() => {
        throw authWriteFailed('deleteSession', 'push store unavailable');
      }),
    );
    await expect(revokeSession(auth.sessions, own.session.id)).rejects.toBeInstanceOf(AuthError);
    expect(await auth.adapter.getSession(own.session.id)).not.toBeNull();
  });

  test('of two rotations of one session, the loser ends its replacement, and nobody ever hears of it', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const events = heard();
    const first = await rotateSession(auth.sessions, own.session);
    await expect(rotateSession(auth.sessions, own.session)).rejects.toBeInstanceOf(AuthError);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([first.session.id]);
    expect(events).toEqual([
      { kind: 'rotated', userId: 'alice', from: own.session.id, to: first.session.id },
    ]);
  });

  // Two posts of one form. Told before it was known who had won, the device went with the loser's session.
  test('what hangs off a session renewed twice at once is moved to the one that stands', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    let device: string | null = own.session.id;
    let moves = 0;
    releases.push(
      onSessionEvent(async (event) => {
        if (event.kind === 'ended' && device === event.sessionId) device = null;
        if (event.kind !== 'rotated' || device !== event.from) return;
        device = event.to;
        moves += 1;
        // real-clock: the other one finishes while this listener is still at work
        await Bun.sleep(20);
      }),
    );
    const both = await Promise.allSettled([
      rotateSession(auth.sessions, own.session),
      rotateSession(auth.sessions, own.session),
    ]);
    expect(both.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const standing = (await adapter.listSessions('alice')).map((row) => row.id);
    expect(standing).toHaveLength(1);
    expect([device, moves]).toEqual([standing[0] ?? '', 1]);
  });

  // The cleanup of a sign-out drops a device whose session it cannot find, as the push listener's does.
  test('another session signed out in the middle of a renewal ends its own devices alone', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const tablet = await createSession(auth.sessions, { userId: 'alice' });
    let device: string | null = own.session.id;
    releases.push(
      onSessionEvent(async (event, listSessionIds) => {
        if (event.kind === 'rotated' && device === event.from) device = event.to;
        if (event.kind !== 'ended') return;
        // real-clock: the renewal goes on meanwhile, as far as it is let
        await Bun.sleep(20);
        const live = (await listSessionIds?.()) ?? [];
        if (device !== null && !live.includes(device)) device = null;
      }),
    );
    const [, renewed] = await Promise.all([
      revokeSession(auth.sessions, tablet.session.id),
      rotateSession(auth.sessions, own.session),
    ]);
    expect(device).toBe(renewed.session.id);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([device ?? '']);
  });

  test('a listener that never answers holds up the next event for seconds, and nobody stays signed in', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    let asked = 0;
    releases.push(
      onSessionEvent(async () => {
        asked += 1;
        if (asked === 1) await new Promise<never>(() => undefined);
      }),
    );
    const lines: string[] = [];
    const releaseLogSink = installLogSink((line) => lines.push(line));
    jest.useFakeTimers();
    try {
      void revokeOtherSessions(auth.sessions, 'alice', own.session.id);
      const out = logout(auth, own.token);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      expect(asked).toBe(1);
      jest.advanceTimersByTime(5_000);
      expect(await out).toBe(true);
    } finally {
      jest.useRealTimers();
      releaseLogSink();
    }
    expect(await adapter.listSessions('alice')).toEqual([]);
    expect(lines.filter((line) => line.includes('auth.session.listener_slow'))).toHaveLength(1);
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
