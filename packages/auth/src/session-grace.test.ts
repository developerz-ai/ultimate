// `session: { rotationGraceMs }`: a request on its way with the cookie a grant just replaced is let in, for those
// seconds, as the session that goes on. And everything it must not be: not after a password, an authenticator, a
// disable or a revocation, not a way to a new cookie, not a way to stay, not a second later.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  ctxOf,
  type FrozenClock,
  frozenClock,
  runWithContext,
  userActor,
  withChildContext,
} from '@ultimat3/core';
import { pgliteClient, raw, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { issueApiKey } from './api-keys';
import { type Auth, authenticate, defineAuth, logout } from './auth';
import { adapterWith, caught } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import { rollBack } from './live-database-fixture';
import { memoryAuthAdapter } from './memory-adapter';
import { enrolTotp, totpCode, totpStep } from './mfa';
import { updatePrivileges } from './privileges';
import {
  disableUser,
  enableUser,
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
import { verifySessionWithUser } from './session-user';
import { AUTH_TABLES } from './tables';
import { confirmTotpEnrolment } from './totp-enrolment';

const PGLITE_BOOT_MS = 60_000;
const START = 1_700_000_000_000;
const GRACE = 10_000;
const ADA = '00000000-0000-7000-8000-000000000f01';
const client = pgliteClient();

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const one of entry.split(';')) if (one.trim() !== '') await client.execute(raw(one));
  }
}, PGLITE_BOOT_MS);
afterAll(async () => {
  await client.close();
});

const refusedAs = async (call: () => Promise<unknown>) => (await caught(call))?.code;

describe.each<[string, (clock: FrozenClock) => AuthAdapter]>([
  ['memory', (clock) => memoryAuthAdapter(clock)],
  ['postgres', (clock) => postgresAuthAdapter(client, clock)],
])('the cookie before a grant, on the %s adapter', (_name, make) => {
  let clock: FrozenClock;
  let adapter: AuthAdapter;
  let auth: Auth;
  beforeEach(async () => {
    clock = frozenClock(START);
    adapter = make(clock);
    auth = defineAuth({ adapter, clock, session: { rotationGraceMs: GRACE } });
    await client.execute(raw('delete from x_users'));
    await adapter.createUser({
      id: ADA,
      email: 'ada@corp.test',
      passwordHash: 'old',
      orgId: null,
      roles: ['member'],
      createdAt: clock.now(),
    });
  });

  const opened = () => createSession(auth.sessions, { userId: ADA });
  /** Signed in, and the session renewed for a role a moment later. */
  const renewed = async () => {
    const before = await opened();
    const { session: after } = await updatePrivileges(
      auth,
      ADA,
      { roles: ['admin'] },
      before.session,
    );
    return { before, after: after ?? expect.unreachable('a grant renews the session') };
  };
  const out = (token: string) => refusedAs(() => authenticate(auth, token));

  test('two tabs at once: the one that was late is let in as the session that goes on', async () => {
    const { before, after } = await renewed();
    for (const at of [0, GRACE - 1]) {
      clock.set(START + at);
      const late = await authenticate(auth, before.token);
      expect(late).toMatchObject({ id: ADA, roles: ['admin'], sessionId: after.session.id });
      expect((await verifySession(auth.sessions, before.token)).id).toBe(after.session.id);
      const read = await verifySessionWithUser(auth.sessions, adapter, before.token);
      expect([read.session.id, read.user?.id]).toEqual([after.session.id, ADA]);
    }
    expect((await authenticate(auth, after.token)).sessionId).toBe(after.session.id);
    expect((await adapter.listSessions(ADA)).map(({ id }) => id)).toEqual([after.session.id]);
    // And then it is over, as it is at once with no grace.
    clock.set(START + GRACE);
    expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
    expect((await authenticate(auth, after.token)).id).toBe(ADA);
  });

  test('the session’s own end is its end for both cookies, also within the grace', async () => {
    auth = defineAuth({
      adapter,
      clock,
      session: { rotationGraceMs: GRACE, absoluteTtlMs: 5_000, idleTtlMs: 5_000 },
    });
    const { before } = await renewed();
    clock.set(START + 4_999);
    expect(await out(before.token)).toBeUndefined();
    clock.set(START + 5_000);
    expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
  });

  test('the id alone opens nothing, nor does another session’s secret', async () => {
    const { before, after } = await renewed();
    const id = before.session.id;
    for (const secret of ['guess', after.token.split('.')[1], before.session.tokenHash]) {
      expect(await out(`${id}.${secret}`)).toBe('X_UNAUTHENTICATED');
      expect(await logout(auth, `${id}.${secret}`)).toBe(false);
    }
    expect((await authenticate(auth, after.token)).id).toBe(ADA);
  });

  test('with no grace asked for, it is refused at once: nothing changed for whoever sets nothing', async () => {
    for (const session of [undefined, { rotationGraceMs: 0 }]) {
      auth = defineAuth({ adapter, clock, session });
      const { before } = await renewed();
      expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
    }
  });

  test('it moves neither clock of the session, nor what its device list shows', async () => {
    const { before, after } = await renewed();
    const stored = await adapter.getSession(after.session.id);
    auth = defineAuth({ adapter, clock, session: { rotationGraceMs: GRACE, idleSlideMs: 0 } });
    clock.advance(1_000);
    await verifySession(auth.sessions, before.token, { ip: '203.0.113.66', userAgent: 'else' });
    await authenticate(auth, before.token);
    expect(await adapter.getSession(after.session.id)).toEqual(stored);
  });

  test('it gets no new cookie: not from a second grant, not from a renewal of its own', async () => {
    const { before, after } = await renewed();
    const late = await verifySession(auth.sessions, before.token);
    const again = await updatePrivileges(auth, ADA, { roles: ['owner'] }, late);
    expect([again.user.roles, again.session, again.cookie]).toEqual([
      ['owner'],
      undefined,
      undefined,
    ]);
    expect(await refusedAs(() => rotateSession(auth.sessions, late))).toBe('X_UNAUTHENTICATED');
    // The same object from a store that is asked by id: no cookie for it either, and the other goes on.
    expect((await authenticate(auth, after.token)).roles).toEqual(['owner']);
    clock.set(START + GRACE);
    expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
  });

  test('one renewal later the first cookie is over, and the grace is the second one’s alone', async () => {
    const { before, after } = await renewed();
    clock.advance(1_000);
    await updatePrivileges(auth, ADA, { roles: ['owner'] }, after.session);
    expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
    expect((await authenticate(auth, after.token)).roles).toEqual(['owner']);
  });

  test('nothing that outlasts it is made with it: no key, no authenticator', async () => {
    const { before, after } = await renewed();
    const as = async <T>(token: string, run: () => T) => {
      const actor = await authenticate(auth, token);
      return runWithContext(ctxOf({ actor }), run);
    };
    const key = () => issueApiKey({ env: 'test', scopes: ['post:read'], userId: ADA, clock });
    expect(await refusedAs(() => as(before.token, key))).toBe('X_FORBIDDEN');
    const { secret } = enrolTotp(auth, { account: 'ada@corp.test' });
    const code = totpCode(secret, totpStep(clock.now()));
    const late = await authenticate(auth, before.token);
    expect(await refusedAs(() => confirmTotpEnrolment(auth, { actor: late, secret, code }))).toBe(
      'X_FORBIDDEN',
    );
    // Asked with the session's own cookie, as the browser does the next time, both are made.
    expect((await as(after.token, key)).record.userId).toBe(ADA);
    const actor = await authenticate(auth, after.token);
    expect(await confirmTotpEnrolment(auth, { actor, secret, code })).not.toBeNull();
  });

  // What an app does that builds an actor of its own, or keeps the session's id and reads the row again: the mark
  // `authenticate` put on its answer is gone, and the request still knows.
  test('nor where the app reads the session again, or answers an actor of its own', async () => {
    const { before, after } = await renewed();
    const request = ctxOf({});
    await runWithContext(request, async () => {
      const { sessionId } = await authenticate(auth, before.token);
      const again = await adapter.getSession(sessionId ?? '');
      const session = again ?? expect.unreachable('the session that goes on is stored');
      const moved = await updatePrivileges(auth, ADA, { roles: ['owner'] }, session);
      expect([moved.user.roles, moved.cookie]).toEqual([['owner'], undefined]);
      expect(await refusedAs(() => rotateSession(auth.sessions, session))).toBe(
        'X_UNAUTHENTICATED',
      );
      const actor = userActor({ id: ADA, sessionId: session.id });
      const key = async () =>
        issueApiKey({ env: 'test', scopes: ['post:read'], userId: ADA, clock });
      expect(await refusedAs(() => withChildContext({ actor }, key))).toBe('X_FORBIDDEN');
      const { secret } = enrolTotp(auth, { account: 'ada@corp.test' });
      const code = totpCode(secret, totpStep(clock.now()));
      expect(await refusedAs(() => confirmTotpEnrolment(auth, { actor, secret, code }))).toBe(
        'X_FORBIDDEN',
      );
    });
    // Of that request alone: the next one has the session's own cookie, and renews.
    await runWithContext(ctxOf({}), async () => {
      const session = await verifySession(auth.sessions, after.token);
      expect((await updatePrivileges(auth, ADA, { roles: ['x'] }, session)).cookie).toBeString();
    });
  });

  describe('is over at once', () => {
    test.each<[string, (after: Awaited<ReturnType<typeof renewed>>['after']) => Promise<unknown>]>([
      [
        'a new password',
        ({ session }) => updatePrivileges(auth, ADA, { passwordHash: 'n' }, session),
      ],
      ['a new password from elsewhere', () => updatePrivileges(auth, ADA, { passwordHash: 'n' })],
      [
        'an authenticator',
        async ({ token }) => {
          const { secret } = enrolTotp(auth, { account: 'ada@corp.test' });
          const code = totpCode(secret, totpStep(clock.now()));
          const actor = await authenticate(auth, token);
          expect(await confirmTotpEnrolment(auth, { actor, secret, code })).not.toBeNull();
        },
      ],
      [
        'a disable, and it is not back with the account',
        async () => {
          await disableUser(auth, ADA, 'reported');
          await enableUser(auth, ADA);
        },
      ],
      ['a sign-out', ({ token }) => logout(auth, token)],
      ['a sign-out of the one session', ({ session }) => revokeSession(auth.sessions, session.id)],
      ['a sign-out everywhere', () => revokeUserSessions(auth, ADA, 'asked')],
      [
        'a sign-out everywhere else',
        async ({ session, token }) => {
          await revokeOtherSessions(auth.sessions, ADA, session.id);
          expect((await authenticate(auth, token)).id).toBe(ADA);
        },
      ],
      [
        'a sweep after a leak',
        () => revokeSessionsCreatedBefore(auth, new Date(START + 1), 'leak'),
      ],
    ])('after %s', async (_what, end) => {
      const { before, after } = await renewed();
      expect(await out(before.token)).toBeUndefined();
      await end(after);
      expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
    });

    test.each<[string, Parameters<typeof updatePrivileges>[2]]>([
      ['a password', { passwordHash: 'new' }],
      ['a password beside a role', { passwordHash: 'new', roles: ['admin'] }],
      ['an authenticator beside a role', { mfaSecret: 'x1.sealed', roles: ['admin'] }],
      ['recovery codes beside a role', { recoveryCodeHashes: ['a'], roles: ['admin'] }],
      ['an account opened again beside a role', { disabledAt: null, roles: ['admin'] }],
    ])('where the change itself is %s', async (_what, patch) => {
      const before = await opened();
      const { session } = await updatePrivileges(auth, ADA, patch, before.session);
      expect(await out(session?.token ?? '')).toBeUndefined();
      expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
    });

    // Two requests of one session at once, a new password and a grant: the password is stored, and before its
    // own renewal the grant's takes the session. The cookie from before the password must not have its seconds.
    test('where a grant renews the session in the middle of a password change', async () => {
      const before = await opened();
      const keep = defineAuth({ adapter, clock, session: { rotateOnPrivilegeChange: false } });
      await updatePrivileges(keep, ADA, { passwordHash: 'new' }, before.session);
      const { session } = await updatePrivileges(auth, ADA, { roles: ['admin'] }, before.session);
      expect(await out(session?.token ?? '')).toBeUndefined();
      expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
      // The next one is of a cookie from after it, and has them again.
      const own = session?.session;
      await updatePrivileges(auth, ADA, { roles: ['owner'] }, own);
      expect(await out(session?.token ?? '')).toBeUndefined();
    });
  });

  test('signing out with it ends the session that goes on, and so does its old id', async () => {
    for (const end of [
      (token: string) => logout(auth, token),
      (_token: string, id: string) => revokeSession(auth.sessions, id),
    ]) {
      const { before, after } = await renewed();
      expect(await end(before.token, before.session.id)).toBe(true);
      expect(await out(after.token)).toBe('X_UNAUTHENTICATED');
      expect(await adapter.listSessions(ADA)).toEqual([]);
    }
  });

  test('of two grants at once one session is left, and the loser’s is none', async () => {
    const before = await opened();
    const grant = (role: string) => updatePrivileges(auth, ADA, { roles: [role] }, before.session);
    const both = await Promise.allSettled([grant('a'), grant('b')]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const [won] = both.flatMap((one) => (one.status === 'fulfilled' ? [one.value.session] : []));
    expect((await adapter.listSessions(ADA)).map(({ id }) => id)).toEqual([won?.session.id ?? '']);
    expect((await authenticate(auth, before.token)).sessionId).toBe(won?.session.id);
  });

  test('a session ended before its renewal stays ended, and its cookie with it', async () => {
    const before = await opened();
    await revokeUserSessions(auth, ADA, 'asked');
    const late = () => updatePrivileges(auth, ADA, { roles: ['admin'] }, before.session);
    expect(await refusedAs(late)).toBe('X_UNAUTHENTICATED');
    expect(await out(before.token)).toBe('X_UNAUTHENTICATED');
    expect(await adapter.listSessions(ADA)).toEqual([]);
  });

  test('the renewal keeps the birth and the end of the session, and is announced', async () => {
    const before = await opened();
    clock.advance(60_000);
    const heard: SessionEvent[] = [];
    const release = onSessionEvent((event) => void heard.push(event));
    try {
      const { session } = await updatePrivileges(auth, ADA, { roles: ['admin'] }, before.session);
      const after = session?.session ?? expect.unreachable('a grant renews the session');
      expect([after.createdAt, after.absoluteExpiresAt]).toEqual([
        before.session.createdAt,
        before.session.absoluteExpiresAt,
      ]);
      const moved = {
        kind: 'rotated',
        userId: ADA,
        from: before.session.id,
        to: after.id,
      } as const;
      expect(heard).toEqual([moved]);
    } finally {
      release();
    }
  });
});

describe('inside a transaction', () => {
  test('rolled back, the cookie opens the session it always did', async () => {
    const auth = defineAuth({
      adapter: postgresAuthAdapter(client),
      session: { rotationGraceMs: GRACE },
    });
    const before = await createSession(auth.sessions, { userId: ADA });
    const undone = withTransaction(
      async (tx) => {
        const own = defineAuth({
          adapter: postgresAuthAdapter(tx),
          session: { rotationGraceMs: GRACE },
        });
        await updatePrivileges(own, ADA, { roles: ['admin'] }, before.session);
        expect((await authenticate(own, before.token)).roles).toEqual(['admin']);
        throw rollBack();
      },
      { client },
    );
    expect(await refusedAs(() => undone)).toBe('X_AUTH_WRITE_FAILED');
    expect((await authenticate(auth, before.token)).sessionId).toBe(before.session.id);
  });
});

describe('defineAuth', () => {
  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 60_001])(
    'refuses rotationGraceMs: %p',
    async (rotationGraceMs) => {
      const made = async () =>
        defineAuth({ adapter: memoryAuthAdapter(), session: { rotationGraceMs } });
      const refused = await caught(made);
      expect(refused?.code).toBe('X_CONFIG_INVALID');
      expect(refused?.meta?.['option']).toBe('session.rotationGraceMs');
    },
  );

  test('refuses it for an adapter that cannot do it in one step, and says so', async () => {
    const wrapped = adapterWith(memoryAuthAdapter(), {});
    const made = async () => defineAuth({ adapter: wrapped, session: { rotationGraceMs: GRACE } });
    const refused = await caught(made);
    expect(refused?.code).toBe('X_CONFIG_INVALID');
    expect(refused?.cause).toContain('memory');
    expect(defineAuth({ adapter: wrapped, session: { rotationGraceMs: 0 } }).adapter).toBe(wrapped);
  });
});
