// The failure case first, and it is an axiom-3 failure: `packages/auth/CLAUDE.md` has listed
// "rotate the session id on any privilege change (`rotateSession`)" as a non-negotiable, and
// `SessionPolicy.rotateOnPrivilegeChange` has defaulted `true`, while `rotateSession` had no caller
// outside its own test and the flag was read by nothing. A convention that is not a build error or
// a test does not exist. This is the test.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { pgliteClient, raw, setDbClient, withTransaction } from '@ultimat3/db';
import { type Auth, defineAuth } from './auth';
import { postgresAuthAdapter } from './builtin-adapter';
import { MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import { updatePrivileges } from './privileges';
import { diesAfter } from './second-factor-fixture';
import { createSession, type IssuedSession, type SessionRuntime } from './session';
import { AUTH_TABLES } from './tables';

const START = 1_700_000_000_000;

const setup = async (
  session?: Partial<Auth['sessions']['policy']>,
): Promise<{ auth: Auth; adapter: MemoryAuthAdapter; issued: IssuedSession }> => {
  const adapter = memoryAuthAdapter();
  const auth = defineAuth({
    adapter,
    clock: frozenClock(START),
    ...(session === undefined ? {} : { session }),
  });
  await adapter.createUser({
    id: 'alice',
    email: 'alice@corp.test',
    passwordHash: 'argon2-hash',
    orgId: 'org-1',
    roles: ['member'],
    createdAt: new Date(START),
  });
  const issued = await createSession(auth.sessions, { userId: 'alice', mfaSatisfied: true });
  return { auth, adapter, issued };
};

describe('updatePrivileges', () => {
  test('a role grant rotates the session id, and the old id is gone', async () => {
    const { auth, adapter, issued } = await setup();
    const result = await updatePrivileges(auth, 'alice', { roles: ['admin'] }, issued.session);

    expect(result.user.roles).toEqual(['admin']);
    expect(result.changed).toEqual(['roles']);
    expect(result.session?.session.id).not.toBe(issued.session.id);
    // Session fixation, closed: whoever already held the old cookie does not inherit `admin`.
    expect(await adapter.getSession(issued.session.id)).toBeNull();
    expect(result.cookie).toContain('__Host-x_session=');
    // The replacement keeps the satisfied second factor — rotation is not a re-authentication.
    expect(result.session?.session.mfaSatisfied).toBe(true);
  });

  test('every field that changes what an actor may do rotates; a cosmetic one does not', async () => {
    for (const patch of [
      { roles: ['admin'] },
      { permissions: ['posts:archive'] },
      { scopes: ['tenancy:cross'] },
      { orgId: 'org-2' },
      { passwordHash: 'new-hash' },
    ]) {
      const { auth, issued } = await setup();
      const result = await updatePrivileges(auth, 'alice', patch, issued.session);
      expect(result.session).toBeDefined();
    }
    const { auth, issued } = await setup();
    const cosmetic = await updatePrivileges(
      auth,
      'alice',
      { emailVerifiedAt: new Date(START) },
      issued.session,
    );
    expect(cosmetic.changed).toEqual([]);
    expect(cosmetic.session).toBeUndefined();
  });

  test('an admin editing somebody else does not rotate a session that is not theirs', async () => {
    const { auth, adapter, issued } = await setup();
    await adapter.createUser({
      id: 'bob',
      email: 'bob@corp.test',
      passwordHash: null,
      orgId: 'org-1',
      roles: [],
      createdAt: new Date(START),
    });
    // The operator's own cookie is passed, as it would be inside a request — and it belongs to a
    // different user, so it must survive untouched.
    const result = await updatePrivileges(auth, 'bob', { roles: ['admin'] }, issued.session);
    expect(result.session).toBeUndefined();
    expect(await adapter.getSession(issued.session.id)).not.toBeNull();
  });

  test('rotateOnPrivilegeChange: false is a flag something now reads', async () => {
    const { auth, adapter, issued } = await setup({ rotateOnPrivilegeChange: false });
    const result = await updatePrivileges(auth, 'alice', { roles: ['admin'] }, issued.session);
    expect(result.changed).toEqual(['roles']);
    expect(result.session).toBeUndefined();
    expect(await adapter.getSession(issued.session.id)).not.toBeNull();
  });

  test('a write that lands no row fails closed rather than reporting a grant it did not make', async () => {
    const { auth } = await setup();
    const thrown = await updatePrivileges(auth, 'nobody', { roles: ['admin'] }).catch(
      (error: unknown) => error,
    );
    expect(String(thrown)).toContain('X_AUTH_WRITE_FAILED');
  });
});

/**
 * The failure case first: a password change rotated the ONE session passed in and left every
 * other session of that user live — so the cookie somebody lifted last week survived the very
 * change made to get rid of them.
 */
describe('a changed password ends the sessions issued under the old one', () => {
  const devices = async (auth: Auth, userId: string, count: number): Promise<void> => {
    for (let index = 0; index < count; index += 1) {
      await createSession(auth.sessions, { userId, mfaSatisfied: true });
    }
  };

  test("with the caller's own session: that one survives, rotated, and it is the only one", async () => {
    const { auth, adapter, issued } = await setup();
    await devices(auth, 'alice', 3);
    const result = await updatePrivileges(
      auth,
      'alice',
      { passwordHash: 'new-hash' },
      issued.session,
    );
    expect(result.sessionsRevoked).toBe(3);
    const live = await adapter.listSessions('alice');
    expect(live.map((session) => session.id)).toEqual([result.session?.session.id ?? '']);
    expect(await adapter.getSession(issued.session.id)).toBeNull();
  });

  test('with rotation off, the session passed in is the one kept', async () => {
    const { auth, adapter, issued } = await setup({ rotateOnPrivilegeChange: false });
    await devices(auth, 'alice', 2);
    const result = await updatePrivileges(
      auth,
      'alice',
      { passwordHash: 'new-hash' },
      issued.session,
    );
    expect(result.session).toBeUndefined();
    expect(result.sessionsRevoked).toBe(2);
    expect((await adapter.listSessions('alice')).map((session) => session.id)).toEqual([
      issued.session.id,
    ]);
  });

  test('with no session — a reset — none survives', async () => {
    const { auth, adapter } = await setup();
    await devices(auth, 'alice', 2);
    const result = await updatePrivileges(auth, 'alice', { passwordHash: 'new-hash' });
    expect(result.sessionsRevoked).toBe(3);
    expect(await adapter.listSessions('alice')).toHaveLength(0);
  });

  test("an operator changing somebody else's password ends theirs and keeps the operator's", async () => {
    const { auth, adapter, issued } = await setup();
    await adapter.createUser({
      id: 'bob',
      email: 'bob@corp.test',
      passwordHash: 'old',
      orgId: 'org-1',
      roles: [],
      createdAt: new Date(START),
    });
    await devices(auth, 'bob', 2);
    const result = await updatePrivileges(auth, 'bob', { passwordHash: 'new' }, issued.session);
    expect(result.sessionsRevoked).toBe(2);
    expect(await adapter.listSessions('bob')).toHaveLength(0);
    expect(await adapter.getSession(issued.session.id)).not.toBeNull();
  });

  test('a process that dies as the new password is written leaves no session of the old one', async () => {
    const { auth, adapter, issued } = await setup();
    const lifted = await createSession(auth.sessions, { userId: 'alice' });
    const dying = diesAfter(auth, 'updateUser');
    // A reset, and a change by its owner: theirs is the one that may stand.
    void updatePrivileges(dying.auth, 'alice', { passwordHash: 'new-hash' }, issued.session);
    await dying.died;
    expect((await adapter.findUserById('alice'))?.passwordHash).toBe('new-hash');
    expect(await adapter.getSession(lifted.session.id)).toBeNull();
    expect((await adapter.listSessions('alice')).map(({ id }) => id)).toEqual([issued.session.id]);

    const again = diesAfter(auth, 'updateUser');
    void updatePrivileges(again.auth, 'alice', { passwordHash: 'newer-hash' });
    await again.died;
    expect(await adapter.listSessions('alice')).toEqual([]);
  });

  test('nor inside a transaction the adapter does not write in', async () => {
    const { auth, adapter, issued } = await setup();
    const client = pgliteClient();
    try {
      const dying = diesAfter(auth, 'updateUser');
      // Another database's, or a pool of its own: the password is stored whatever becomes of it.
      void withTransaction(
        () => updatePrivileges(dying.auth, 'alice', { passwordHash: 'new-hash' }),
        { client },
      );
      await dying.died;
      expect((await adapter.findUserById('alice'))?.passwordHash).toBe('new-hash');
      expect(await adapter.getSession(issued.session.id)).toBeNull();
    } finally {
      await client.close();
    }
  }, 30_000);

  test('one that does write in it changes the account first, as an enrolment does', async () => {
    const client = pgliteClient();
    try {
      for (const entry of AUTH_TABLES) {
        for (const one of entry.split(';')) if (one.trim() !== '') await client.execute(raw(one));
      }
      setDbClient(client);
      const adapter = postgresAuthAdapter();
      const calls: string[] = [];
      for (const name of ['updateUser', 'deleteSessionsForUser'] as const) {
        const call = adapter[name].bind(adapter) as (...args: unknown[]) => Promise<never>;
        Reflect.set(adapter, name, async (...args: unknown[]) => {
          calls.push(name);
          return await call(...args);
        });
      }
      const id = crypto.randomUUID();
      const email = `${id}@corp.test`;
      const row = { id, email, passwordHash: 'old', orgId: null, roles: [], createdAt: new Date() };
      await adapter.createUser(row);
      const auth = defineAuth({ adapter });
      await withTransaction(() => updatePrivileges(auth, id, { passwordHash: 'next' }));
      expect(calls[0]).toBe('updateUser');
      calls.length = 0;
      await updatePrivileges(auth, id, { passwordHash: 'another' });
      expect(calls[0]).toBe('deleteSessionsForUser');
    } finally {
      setDbClient(undefined);
      await client.close();
    }
  }, 30_000);

  test('a role change still ends nothing but the rotated id', async () => {
    const { auth, adapter, issued } = await setup();
    await devices(auth, 'alice', 2);
    const result = await updatePrivileges(auth, 'alice', { roles: ['admin'] }, issued.session);
    expect(result.sessionsRevoked).toBe(0);
    expect(await adapter.listSessions('alice')).toHaveLength(3);
  });
});

/**
 * The failure case first: every rotation used to mint a session with a fresh 30-day ceiling and a
 * cookie whose `Max-Age` restarted at 30 days, so a role toggled weekly kept one login alive forever.
 */
describe('a privilege change rotates the id, never the lifetime', () => {
  const DAY = 24 * 60 * 60 * 1000;

  test('repeated grants cannot carry a session past its original ceiling', async () => {
    const clock = frozenClock(START);
    const adapter = memoryAuthAdapter();
    const auth = defineAuth({ adapter, clock });
    await adapter.createUser({
      id: 'alice',
      email: 'alice@corp.test',
      passwordHash: 'argon2-hash',
      orgId: 'org-1',
      roles: ['member'],
      createdAt: new Date(START),
    });
    const first = await createSession(auth.sessions, { userId: 'alice' });
    const ceiling = first.session.absoluteExpiresAt;

    let current = first.session;
    for (const [day, role] of [
      [6, 'admin'],
      [12, 'member'],
      [29, 'admin'],
    ] as const) {
      clock.set(START + day * DAY);
      const result = await updatePrivileges(auth, 'alice', { roles: [role] }, current);
      if (result.session === undefined) expect.unreachable('a role change did not rotate');
      current = result.session.session;
      expect(current.absoluteExpiresAt).toEqual(ceiling);
      expect(current.createdAt).toEqual(first.session.createdAt);
      // The client drops the cookie when the server would, not 30 days after the last grant.
      const remaining = Math.floor((ceiling.getTime() - (START + day * DAY)) / 1000);
      expect(result.cookie).toContain(`Max-Age=${remaining};`);
    }
  });
});

describe('a privilege change on a session that is already gone', () => {
  test('refuses to resurrect it, and a password change still ends every other session', async () => {
    const { auth, adapter, issued } = await setup();
    await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'alice' });
    // Signed out on another tab between this request's verify and its password change.
    await adapter.deleteSession(issued.session.id);

    const thrown = await updatePrivileges(
      auth,
      'alice',
      { passwordHash: 'new-hash' },
      issued.session,
    ).catch((error: unknown) => error);
    expect(String(thrown)).toContain('X_UNAUTHENTICATED');
    // The lifted cookies the password change was made to kill are dead all the same.
    expect(await adapter.listSessions('alice')).toEqual([]);
  });
});

/**
 * A login that lands while the password change is in flight — after the early sweep, before the
 * rotation finishes — was minted under the OLD password and must not survive the change.
 */
describe('a session minted mid-change does not outlive the password change', () => {
  class InFlightLogin extends MemoryAuthAdapter {
    runtime: SessionRuntime | undefined;
    override async deleteSession(id: string): Promise<boolean> {
      const runtime = this.runtime;
      this.runtime = undefined;
      // The rotation's claim is the step between the two sweeps: a concurrent login lands here.
      if (runtime !== undefined) await createSession(runtime, { userId: 'alice' });
      return await super.deleteSession(id);
    }
  }

  test('the final sweep ends it, keeps the replacement, and counts both sweeps', async () => {
    const adapter = new InFlightLogin();
    const auth = defineAuth({ adapter, clock: frozenClock(START) });
    await adapter.createUser({
      id: 'alice',
      email: 'alice@corp.test',
      passwordHash: 'old',
      orgId: null,
      roles: [],
      createdAt: new Date(START),
    });
    const own = await createSession(auth.sessions, { userId: 'alice' });
    await createSession(auth.sessions, { userId: 'alice' });
    adapter.runtime = auth.sessions;

    const result = await updatePrivileges(auth, 'alice', { passwordHash: 'new' }, own.session);

    const live = await adapter.listSessions('alice');
    expect(live.map((session) => session.id)).toEqual([result.session?.session.id ?? '']);
    expect(result.sessionsRevoked).toBe(2);
  });
});
