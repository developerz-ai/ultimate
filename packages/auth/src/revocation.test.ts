// The failure case first: IR confirms a credential compromise in one tenant at 03:00 and needs
// every session in that org killed now. `SessionStore` could delete one session, or every session
// except one, for one user — so the only options were a per-user loop over an enumeration the
// adapter could not do, or a `TRUNCATE` that took every other tenant down with it. Doing nothing
// meant thirty days, which is `absoluteTtlMs`.

import { describe, expect, test } from 'bun:test';
import { frozenClock, installLogSink } from '@ultimat3/core';
import { issueApiKey, verifyApiKey } from './api-keys';
import { type Auth, defineAuth } from './auth';
import { adapterWith } from './auth-fixture';
import { AuthError } from './errors';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import { updatePrivileges } from './privileges';
import {
  disableUser,
  enableUser,
  revokeOrgSessions,
  revokeSessionsCreatedBefore,
  revokeUserSessions,
} from './revocation';
import { createSession, revokeOtherSessions, rotateSession } from './session';
import { onSessionEvent, type SessionEvent } from './session-events';

const START = 1_700_000_000_000;

const setup = async (): Promise<{ auth: Auth; adapter: MemoryAuthAdapter }> => {
  const adapter = memoryAuthAdapter();
  const auth = defineAuth({ adapter, clock: frozenClock(START) });
  const members: readonly [string, string | null][] = [
    ['alice', 'org-1'],
    ['bob', 'org-1'],
    ['carol', 'org-2'],
  ];
  for (const [id, orgId] of members) {
    await adapter.createUser({
      id,
      email: `${id}@corp.test`,
      passwordHash: null,
      orgId,
      roles: ['member'],
      createdAt: new Date(START),
    });
    // Two devices each, so "one session died" cannot pass for "every session died".
    await createSession(auth.sessions, { userId: id });
    await createSession(auth.sessions, { userId: id });
  }
  return { auth, adapter };
};

const liveFor = async (adapter: MemoryAuthAdapter, userId: string): Promise<number> =>
  (await adapter.listSessions(userId)).length;

describe('revocation', () => {
  test('one org loses every session and no other tenant is touched', async () => {
    const { auth, adapter } = await setup();
    const surviving = (await adapter.listSessions('carol')).map((row) => row.id);
    const killed = await revokeOrgSessions(auth, 'org-1', 'IR-2026-08-16 credential compromise');
    expect(killed).toBe(4);
    expect(await liveFor(adapter, 'alice')).toBe(0);
    expect(await liveFor(adapter, 'bob')).toBe(0);
    // The blast radius is the point: org-2 was never in it, by id and not merely by count.
    expect((await adapter.listSessions('carol')).map((row) => row.id)).toEqual(surviving);
    expect(surviving).toHaveLength(2);
  });

  test('one user loses every session, their current one included', async () => {
    const { auth, adapter } = await setup();
    expect(await revokeUserSessions(auth, 'alice', 'password changed')).toBe(2);
    expect(await liveFor(adapter, 'alice')).toBe(0);
    expect(await liveFor(adapter, 'bob')).toBe(2);
  });

  test('everything minted before an instant dies, without enumerating a single user', async () => {
    const { auth, adapter } = await setup();
    const later = defineAuth({ adapter, clock: frozenClock(START + 60_000) });
    const survivor = await createSession(later.sessions, { userId: 'alice' });

    const killed = await revokeSessionsCreatedBefore(
      auth,
      new Date(START + 1),
      'SESSION_SECRET rotated',
    );
    expect(killed).toBe(6);
    // The one issued after the cutoff survives, which is what makes this usable during an
    // incident: the operator signs in again and their new session is not swept behind them.
    expect(await liveFor(adapter, 'alice')).toBe(1);
    expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([
      survivor.session.id,
    ]);
    // The sweep is global, so the other users' pre-cutoff sessions are removed too, and the only
    // survivors anywhere are sessions minted after the cutoff.
    expect(await liveFor(adapter, 'bob')).toBe(0);
    expect(await liveFor(adapter, 'carol')).toBe(0);
  });

  test('disableUser stamps the column nothing used to set, and kills the sessions with it', async () => {
    const { auth, adapter } = await setup();
    const result = await disableUser(auth, 'alice', 'offboarded');
    expect(result.user.disabledAt).toEqual(new Date(START));
    expect(result.sessionsRevoked).toBe(2);
    expect(result.apiKeysRevoked).toBe(0);
    expect(await liveFor(adapter, 'alice')).toBe(0);

    // Re-enabling restores the account and deliberately not the sessions.
    const enabled = await enableUser(auth, 'alice');
    expect(enabled?.disabledAt).toBeNull();
    expect(await liveFor(adapter, 'alice')).toBe(0);
  });

  // The failure case first: a disabled user's sessions died and their api keys did not, so every
  // bearer mount and MCP endpoint went on answering for someone who had been offboarded.
  test('disableUser revokes the live keys the user owns, and only those', async () => {
    const { auth, adapter } = await setup();
    const clock = frozenClock(START);
    const mine = issueApiKey({ env: 'prod', scopes: ['post:read'], userId: 'alice', clock });
    const spent = issueApiKey({ env: 'prod', scopes: ['post:read'], userId: 'alice', clock });
    const theirs = issueApiKey({ env: 'prod', scopes: ['post:read'], userId: 'bob', clock });
    for (const issued of [mine, spent, theirs]) await adapter.putApiKey(issued.record);
    await adapter.revokeApiKey(spent.record.id, new Date(START - 1_000));

    const result = await disableUser(auth, 'alice', 'offboarded');
    // One, not two: a key already revoked is not revoked again, and its instant is not moved.
    expect(result.apiKeysRevoked).toBe(1);
    expect((await adapter.findApiKeyById(mine.record.id))?.revokedAt).toEqual(new Date(START));
    expect((await adapter.findApiKeyById(spent.record.id))?.revokedAt).toEqual(
      new Date(START - 1_000),
    );
    expect((await adapter.findApiKeyById(theirs.record.id))?.revokedAt).toBeNull();

    // Re-enabling restores the account and deliberately not the key.
    await enableUser(auth, 'alice');
    const refused = await verifyApiKey(adapter, mine.plaintext, clock).catch((e: unknown) => e);
    expect(refused instanceof AuthError ? refused.code : 'verified').toBe('X_API_KEY_INVALID');
  });

  // `disableUser` wrote first and logged second, so a failed write left no line saying who asked
  // for the account to be disabled, or why.
  test('disableUser logs before its first write', async () => {
    const { auth, adapter } = await setup();
    const order: string[] = [];
    const update = adapter.updateUser.bind(adapter);
    adapter.updateUser = async (id, patch) => {
      order.push('write');
      return await update(id, patch);
    };
    const releaseLogSink = installLogSink((line) => {
      if (line.includes('auth.revocation') && line.includes('offboarded')) order.push('log');
    });
    try {
      await disableUser(auth, 'alice', 'offboarded');
    } finally {
      releaseLogSink();
    }
    expect(order).toEqual(['log', 'write']);
  });

  // Regression: revokeOrgSessions with user joining between lookup and revocation
  test('revokeOrgSessions includes users who join between lookup and revocation', async () => {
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
    await adapter.createUser({
      id: 'bob',
      email: 'bob@corp.test',
      passwordHash: null,
      orgId: 'org-1',
      roles: ['member'],
      createdAt: new Date(START),
    });
    await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'bob' });

    // Now a new user joins the org
    await adapter.createUser({
      id: 'charlie',
      email: 'charlie@corp.test',
      passwordHash: null,
      orgId: 'org-1',
      roles: ['member'],
      createdAt: new Date(START + 1000),
    });
    await createSession(auth.sessions, { userId: 'charlie' });

    // Revoke org - should include charlie even though they joined after setup
    const killed = await revokeOrgSessions(auth, 'org-1', 'IR');
    expect(killed).toBe(3);
    expect(await liveFor(adapter, 'alice')).toBe(0);
    expect(await liveFor(adapter, 'bob')).toBe(0);
    expect(await liveFor(adapter, 'charlie')).toBe(0);
  });

  // A user joining while the tenant-wide event is being announced is not in its `userIds`
  // snapshot. Their sessions are still deleted by `deleteSessionsForOrg`, so the cleanup listener
  // must hear about them separately; otherwise their push devices outlive the sign-in.
  test('revokeOrgSessions announces cleanup for a member joining during the first announcement', async () => {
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

    let joined = false;
    const events: string[] = [];
    const release = onSessionEvent(async (event) => {
      if (event.kind === 'ended-for-org' && !joined) {
        // Joining while the first event is still being announced: `userIds` is already read, and
        // no session exists yet, so the per-user event must come from the post-delete membership
        // re-read rather than from the sessions the new user owns at announcement time.
        joined = true;
        await adapter.createUser({
          id: 'bob',
          email: 'bob@corp.test',
          passwordHash: null,
          orgId: 'org-1',
          roles: ['member'],
          createdAt: new Date(START),
        });
        await createSession(auth.sessions, { userId: 'bob' });
      }
      if (event.kind === 'ended-for-user') events.push(event.userId);
    });

    try {
      const killed = await revokeOrgSessions(auth, 'org-1', 'IR');
      expect(killed).toBe(2);
      expect(await liveFor(adapter, 'alice')).toBe(0);
      expect(await liveFor(adapter, 'bob')).toBe(0);
      // The late joiner's devices are cleaned up too; the already-announced member is not
      // announced twice.
      expect(events).toEqual(['bob']);
    } finally {
      release();
    }
  });

  // A higher-tier listener gets the event before the statement runs; this asserts the event and
  // the delete stay in that order, and that a session minted after the cutoff survives.
  test('revokeSessionsCreatedBefore announces once and keeps sessions minted after the cutoff', async () => {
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

    const early = await createSession(auth.sessions, { userId: 'alice' });
    const clock = auth.clock as ReturnType<typeof frozenClock>;
    clock.advance(60_000);
    const late = await createSession(auth.sessions, { userId: 'alice' });

    const events: string[] = [];
    const liveAtAnnouncement: number[] = [];
    const release = onSessionEvent(async (event) => {
      if (event.kind !== 'ended-before') return;
      events.push(event.before.toISOString());
      // Await inside the listener: an unawaited read can resolve after the delete and make this
      // assertion pass even when the event fires too late.
      liveAtAnnouncement.push((await adapter.listSessions('alice')).length);
    });

    try {
      const before = new Date(START + 30_000);
      const killed = await revokeSessionsCreatedBefore(auth, before, 'SESSION_SECRET rotated');
      expect(killed).toBe(1);
      expect(events).toEqual([before.toISOString()]);
      expect(liveAtAnnouncement).toEqual([2]);
      expect(await liveFor(adapter, 'alice')).toBe(1);
      expect((await adapter.listSessions('alice')).map((row) => row.id)).toEqual([late.session.id]);
      expect(await adapter.getSession(early.session.id)).toBeNull();
      expect(await adapter.getSession(late.session.id)).not.toBeNull();
    } finally {
      release();
    }
  });

  test('each session the sweep deletes is announced ended first, one rotated meanwhile included', async () => {
    const { auth, adapter } = await setup();
    const [first] = await adapter.listSessions('alice');
    if (first === undefined) return expect.unreachable('alice has no session');
    const heard: string[] = [];
    let rotated = '';
    const release = onSessionEvent(async (event) => {
      if (event.kind === 'ended-before') heard.push('ended-before');
      if (event.kind !== 'ended') return;
      heard.push(event.sessionId);
      if (event.sessionId !== first.id || rotated !== '') return;
      // A privilege change mid-sweep: the new id keeps the old `createdAt`, so the delete takes it.
      rotated = (await rotateSession(auth.sessions, first)).session.id;
    });
    try {
      const killed = await revokeSessionsCreatedBefore(auth, new Date(START + 1), 'IR');
      expect(killed).toBe(6);
      expect(heard).toHaveLength(8);
      expect(heard.slice(0, 6)).toContain(first.id);
      expect(heard.slice(6)).toEqual([rotated, 'ended-before']);
    } finally {
      release();
    }
  });

  test('an adapter that cannot list the sweep announces the cutoff alone', async () => {
    const { adapter } = await setup();
    // An app adapter written before the optional member: everything else is the memory adapter's.
    const bare = new Proxy(adapter, {
      get(target, key) {
        if (key === 'listSessionsCreatedBefore') return undefined;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const events: SessionEvent[] = [];
    const release = onSessionEvent((event) => void events.push(event));
    try {
      const auth = defineAuth({ adapter: bare, clock: frozenClock(START) });
      expect(await revokeSessionsCreatedBefore(auth, new Date(START + 1), 'IR')).toBe(6);
      expect(events).toEqual([{ kind: 'ended-before', before: new Date(START + 1) }]);
    } finally {
      release();
    }
  });

  // Regression: password change rotation cleanup
  test('password change revokes other sessions and rotates current', async () => {
    const { auth, adapter } = await setup();
    const session1 = await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'alice' });

    // A password change revokes the other sessions and rotates the caller's own.
    const result = await updatePrivileges(
      auth,
      'alice',
      { passwordHash: 'new-hash' },
      session1.session,
    );
    const rotated = result.session;
    // Other sessions should be revoked; `rotateSession` always returns a replacement.
    expect(rotated).not.toBeUndefined();
    if (rotated === undefined) expect.unreachable('rotation must return a replacement session');
    expect(await liveFor(adapter, 'alice')).toBe(1);
    expect(rotated.session.id).not.toBe(session1.session.id);
    expect((await adapter.listSessions('alice')).map((s) => s.id)).toEqual([rotated.session.id]);
  });
});

/**
 * What one DELETE cannot see: a session an open transaction was rotating, committed while the sweep
 * waited for the old row. `session-sweep-rotation.live.test.ts` has the real one.
 */
test('every sweep takes a session that appeared while it ran, and counts it', async () => {
  const { auth, adapter } = await setup();
  await adapter.deleteSessionsCreatedBefore(new Date(START + 1));
  const methods = [
    'deleteSessionsForUser',
    'deleteOtherSessions',
    'deleteSessionsForOrg',
    'deleteSessionsCreatedBefore',
  ] as const;
  const late = () => createSession(auth.sessions, { userId: 'alice' });
  const racing = defineAuth({
    clock: auth.clock,
    adapter: adapterWith(
      adapter,
      Object.fromEntries(
        methods.map((method) => {
          let first = true;
          const sweep = Reflect.get(adapter, method, adapter) as (...a: unknown[]) => unknown;
          const run = async (...args: unknown[]) => {
            const swept = await sweep.apply(adapter, args);
            if (first) await late();
            first = false;
            return swept;
          };
          return [method, run];
        }),
      ),
    ),
  });
  const sweeps = [
    () => revokeUserSessions(racing, 'alice', 'probe'),
    () => revokeOtherSessions(racing.sessions, 'alice', 'another-session'),
    () => revokeOrgSessions(racing, 'org-1', 'probe'),
    () => revokeSessionsCreatedBefore(racing, new Date(START + 1), 'probe'),
  ];
  for (const sweep of sweeps) {
    await late();
    expect(await sweep()).toBe(2);
    expect(await adapter.listSessions('alice')).toEqual([]);
  }
});
