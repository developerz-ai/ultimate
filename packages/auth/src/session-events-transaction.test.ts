// What a listener hears of sessions an app's own transaction ends or renews: nothing before the COMMIT, nothing
// of what was rolled back, and then everything in the order it was written. A push device taken off a session
// that went on, or moved to one that never was, is lost to its owner, who is told nothing.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { type DbClient, pgliteClient, raw, setDbClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter, AuthSession, UserInOrg, UserPatch } from './adapter';
import { type Auth, defineAuth } from './auth';
import { adapterWith } from './auth-fixture';
import { PostgresAuthAdapter, postgresAuthAdapter } from './builtin-adapter';
import { gate, refusal, rollBack, until } from './live-database-fixture';
import { enrolTotp, totpCode, totpStep } from './mfa';
import { saveTotpSecret } from './mfa-secret';
import { resolveActor } from './policy-bridge';
import { updatePrivileges } from './privileges';
import { disableUser, revokeUserSessions } from './revocation';
import { createSession, revokeOtherSessions, rotateSession } from './session';
import { onSessionEvent, type SessionEvent } from './session-events';
import { AUTH_TABLES } from './tables';
import { confirmTotpEnrolment } from './totp-enrolment';

const PGLITE_BOOT_MS = 60_000;
const ADA = '00000000-0000-7000-8000-000000000e01';
const BOB = '00000000-0000-7000-8000-000000000e02';
const SECRET = 'JBSWY3DPEHPK3PXP';
const client = pgliteClient();
const other = pgliteClient();
const over = (adapter: AuthAdapter): Auth =>
  defineAuth({ adapter, mfa: { requiredFor: () => true } });

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const one of entry.split(';')) if (one.trim() !== '') await client.execute(raw(one));
  }
  await other.execute(raw('select 1'));
}, PGLITE_BOOT_MS);
afterAll(async () => {
  await client.close();
  await other.close();
});

let heard: SessionEvent[] = [];
let release = (): void => undefined;
beforeEach(async () => {
  setDbClient(client);
  await client.execute(raw('delete from x_users'));
  await postgresAuthAdapter(client).createUser({
    id: ADA,
    email: 'ada@example.com',
    passwordHash: 'old',
    orgId: null,
    roles: [],
    createdAt: new Date(),
  });
  heard = [];
  release = onSessionEvent((event) => void heard.push(event));
});
afterEach(() => {
  release();
  setDbClient(undefined);
});

const opened = async () =>
  (await createSession(over(postgresAuthAdapter(client)).sessions, { userId: ADA })).session;
const kinds = () => heard.map(({ kind }) => kind);

type Session = Awaited<ReturnType<typeof opened>>;
const WRITES: readonly (readonly [
  string,
  (auth: Auth, mine: Session) => Promise<unknown>,
  readonly SessionEvent['kind'][],
])[] = [
  [
    'a password change',
    (auth, mine) => updatePrivileges(auth, ADA, { passwordHash: 'new' }, mine),
    ['ended-for-user', 'rotated'],
  ],
  ['a role', (auth, mine) => updatePrivileges(auth, ADA, { roles: ['admin'] }, mine), ['rotated']],
  ['a rotation', (auth, mine) => rotateSession(auth.sessions, mine), ['rotated']],
  ['a disable', (auth) => disableUser(auth, ADA, 'reported'), ['ended-for-user']],
  [
    'the bare write of an authenticator',
    (auth) => saveTotpSecret(auth, ADA, SECRET),
    ['ended-for-user'],
  ],
  [
    'an enrolment',
    async (auth, session) => {
      const user = (await auth.adapter.findUserById(ADA)) ?? expect.unreachable('the owner');
      const { secret } = enrolTotp(auth, { account: 'ada@example.com' });
      const code = totpCode(secret, totpStep(auth.clock.now()));
      const actor = resolveActor({ kind: 'user', user, session });
      expect(await confirmTotpEnrolment(auth, { actor, secret, code })).not.toBeNull();
    },
    ['ended-for-user', 'rotated'],
  ],
];

describe.each<[string, (tx: DbClient) => AuthAdapter]>([
  ['built over the transaction', (tx) => postgresAuthAdapter(tx)],
  ['on the ambient client', () => postgresAuthAdapter()],
])('inside a transaction of the app’s, by an adapter %s', (_name, adapterFor) => {
  test.each(WRITES)('%s rolled back is told to nobody', async (_write, write) => {
    const mine = await opened();
    const undone = withTransaction(
      async (tx) => {
        await write(over(adapterFor(tx)), mine);
        throw rollBack();
      },
      { client },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
    // real-clock: nothing may come, so there is nothing to wait for but a moment
    await Bun.sleep(20);
    expect(heard).toEqual([]);
    expect((await postgresAuthAdapter(client).getSession(mine.id))?.id).toBe(mine.id);
  });

  test.each(WRITES)(
    '%s is told once it is committed, in its order',
    async (_write, write, told) => {
      const mine = await opened();
      await withTransaction(
        async (tx) => {
          await write(over(adapterFor(tx)), mine);
          expect(heard).toEqual([]);
        },
        { client },
      );
      expect(await until(async () => heard.length >= told.length)).toBe(true);
      expect(kinds()).toEqual([...told]);
    },
  );
});

/** Each watches one member and calls on to ours, so what it writes is the transaction's all the same. */
class WatchesSessions extends PostgresAuthAdapter {
  override async createSession(session: AuthSession): Promise<AuthSession> {
    return await super.createSession(session);
  }
}
class WatchesUsers extends PostgresAuthAdapter {
  override async updateUser(id: string, patch: UserPatch, from?: UserInOrg) {
    return await super.updateUser(id, patch, from);
  }
}

describe.each<[string, (tx: DbClient) => AuthAdapter]>([
  ['createSession', (tx) => new WatchesSessions(tx)],
  ['createSession, on the ambient client', () => new WatchesSessions()],
  ['updateUser', (tx) => new WatchesUsers(tx)],
  ['what it likes, as a wrapper does', (tx) => adapterWith(postgresAuthAdapter(tx), {})],
])('inside one, by a subclass of ours that replaces %s', (_name, adapterFor) => {
  test.each(WRITES)('%s rolled back is told to nobody', async (_write, write) => {
    const mine = await opened();
    const undone = withTransaction(
      async (tx) => {
        await write(over(adapterFor(tx)), mine);
        throw rollBack();
      },
      { client },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
    // real-clock: nothing may come, so there is nothing to wait for but a moment
    await Bun.sleep(20);
    expect(heard).toEqual([]);
    expect((await postgresAuthAdapter(client).getSession(mine.id))?.id).toBe(mine.id);
  });

  test('a password change is told once it is committed, and never ends what the new session has', async () => {
    const mine = await opened();
    const changed = await withTransaction(
      async (tx) => {
        const auth = over(adapterFor(tx));
        const done = await updatePrivileges(auth, ADA, { passwordHash: 'new' }, mine);
        expect(heard).toEqual([]);
        return done.session?.session.id ?? '';
      },
      { client },
    );
    // Member by member it sweeps a second time, for a sign-in between the first sweep and the rotation.
    expect(await until(async () => heard.length >= 3)).toBe(true);
    expect(heard).toEqual([
      { kind: 'ended-for-user', userId: ADA, keepSessionId: mine.id },
      { kind: 'rotated', userId: ADA, from: mine.id, to: changed },
      { kind: 'ended-for-user', userId: ADA, keepSessionId: changed },
    ]);
  });
});

describe('the events of one person, one after the other', () => {
  /** A push device as its listener keeps it: on the session it hangs on, or gone. */
  const deviceOn = (sessionId: string, slow: () => Promise<void>) => {
    let on: string | null = sessionId;
    let first = true;
    const done = onSessionEvent(async (event) => {
      if (first) {
        first = false;
        await slow();
      }
      if (event.kind === 'rotated' && on === event.from) on = event.to;
      if (event.kind === 'ended-for-user' && on !== event.keepSessionId) on = null;
      if (event.kind === 'ended' && on === event.sessionId) on = null;
    });
    return { now: () => on, done };
  };
  const inOne = <T>(write: (auth: Auth) => Promise<T>): Promise<T> =>
    withTransaction(async (tx) => await write(over(postgresAuthAdapter(tx))), { client });

  const NEXT: readonly (readonly [string, (next: Session) => Promise<string>])[] = [
    [
      'a second transaction renews it',
      async (next) => (await inOne((auth) => rotateSession(auth.sessions, next))).session.id,
    ],
    [
      'it is renewed again in none',
      async (next) =>
        (await rotateSession(over(postgresAuthAdapter(client)).sessions, next)).session.id,
    ],
    [
      'every other session is signed out from it',
      async (next) => {
        const { sessions } = over(postgresAuthAdapter(client));
        await revokeOtherSessions(sessions, ADA, next.id);
        return next.id;
      },
    ],
  ];
  test.each(NEXT)(
    'a device still on its way to a renewed session gets there when %s',
    async (_name, then) => {
      const mine = await opened();
      const slow = gate();
      const device = deviceOn(mine.id, () => slow.opened);
      try {
        const { session } = await inOne((auth) => rotateSession(auth.sessions, mine));
        const last = then(session);
        // real-clock: as long as the second would need to overtake the first
        await Bun.sleep(20);
        slow.open();
        const now = await last;
        expect(await until(async () => device.now() === now)).toBe(true);
      } finally {
        device.done();
      }
    },
  );

  test('a listener may end a session itself: it waits for nobody', async () => {
    const mine = await opened();
    const auth = over(postgresAuthAdapter(client));
    const done = onSessionEvent(async ({ kind }) => {
      if (kind === 'rotated') await revokeUserSessions(auth, ADA, 'one session a person');
    });
    try {
      await inOne((own) => rotateSession(own.sessions, mine));
      expect(await until(async () => heard.length >= 2)).toBe(true);
      expect(kinds()).toEqual(['rotated', 'ended-for-user']);
    } finally {
      done();
    }
  });

  // One connection, as the database `x dev` embeds has: the transaction that waited would hold what the listener needs.
  test('a sign-out inside a transaction waits for none told before it', async () => {
    const mine = await opened();
    const done = onSessionEvent(async ({ kind }) => {
      if (kind !== 'rotated') return;
      for (let statement = 0; statement < 3; statement += 1) await client.execute(raw('select 1'));
    });
    try {
      const { session } = await inOne((auth) => rotateSession(auth.sessions, mine));
      await inOne((auth) => revokeOtherSessions(auth.sessions, ADA, session.id));
      expect(await until(async () => heard.length >= 2)).toBe(true);
    } finally {
      done();
    }
  });

  test('somebody else’s are not held up by it', async () => {
    const mine = await opened();
    const slow = gate();
    const device = deviceOn(mine.id, () => slow.opened);
    try {
      await inOne((auth) => rotateSession(auth.sessions, mine));
      await revokeUserSessions(over(postgresAuthAdapter(client)), BOB, 'left');
      expect(heard.at(-1)).toMatchObject({ userId: BOB });
    } finally {
      slow.open();
      device.done();
    }
  });
});

describe('told after the commit', () => {
  test('what a savepoint took back is left out, and the rest stands', async () => {
    const mine = await opened();
    await withTransaction(
      async () => {
        const auth = over(postgresAuthAdapter());
        const inner = withTransaction(async () => {
          await updatePrivileges(auth, ADA, { passwordHash: 'never' }, mine);
          throw rollBack();
        });
        expect(await refusal(inner)).toBe('X_AUTH_WRITE_FAILED');
        await updatePrivileges(auth, ADA, { roles: ['admin'] }, mine);
      },
      { client },
    );
    expect(await until(async () => heard.length > 0)).toBe(true);
    expect(kinds()).toEqual(['rotated']);
  });

  test('a listener that fails is told again, and what comes after waits for it', async () => {
    const mine = await opened();
    let failures = 1;
    const order: string[] = [];
    const done = onSessionEvent(({ kind }) => {
      if (kind === 'ended-for-user' && failures-- > 0) throw rollBack();
      order.push(kind);
    });
    try {
      await withTransaction(
        () => updatePrivileges(over(postgresAuthAdapter()), ADA, { passwordHash: 'new' }, mine),
        { client },
      );
      expect(await until(async () => order.length >= 2)).toBe(true);
      // The other way round a push device would be moved to the new id, and then taken off for not having the old.
      expect(order).toEqual(['ended-for-user', 'rotated']);
    } finally {
      done();
    }
  });

  test('a renewal is waited for five seconds from then on, and no longer', async () => {
    const mine = await opened();
    const done = onSessionEvent(() => new Promise<never>(() => undefined));
    const lines: string[] = [];
    const releaseLogSink = installLogSink((line) => lines.push(line));
    try {
      await withTransaction(
        async () => {
          await rotateSession(over(postgresAuthAdapter()).sessions, mine);
          jest.useFakeTimers();
        },
        { client },
      );
      for (const slow of [0, 1]) {
        for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
        expect(lines.filter((line) => line.includes('auth.session.listener_slow'))).toHaveLength(
          slow,
        );
        jest.advanceTimersByTime(5_000);
      }
    } finally {
      jest.useRealTimers();
      releaseLogSink();
      done();
    }
  });

  test('an adapter of another database is told of at once: that transaction takes nothing back', async () => {
    const mine = await opened();
    const undone = withTransaction(
      async () => {
        const auth = over(postgresAuthAdapter(client));
        await updatePrivileges(auth, ADA, { passwordHash: 'new' }, mine);
        expect(kinds()).toEqual(['ended-for-user', 'rotated']);
        throw rollBack();
      },
      { client: other },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
  });
});

describe.each<[string, (tx: DbClient) => AuthAdapter]>([
  ['built over the transaction', (tx) => postgresAuthAdapter(tx)],
  ['on the ambient client', () => postgresAuthAdapter()],
])('what a listener can ask of a transaction’s sessions, by an adapter %s', (_name, adapterFor) => {
  const ENDS = WRITES.filter(([, , told]) => told.includes('ended-for-user'));

  test.each(ENDS)('%s: the one signed in since stands, and no other', async (_write, write) => {
    const mine = await opened();
    const asked: (readonly string[] | undefined)[] = [];
    let since = '';
    const done = onSessionEvent(async ({ kind }, listSessionIds) => {
      if (kind !== 'ended-for-user') return;
      since = (await opened()).id;
      asked.push(await listSessionIds?.());
    });
    try {
      await withTransaction(async (tx) => await write(over(adapterFor(tx)), mine), { client });
      expect(await until(async () => asked.length > 0)).toBe(true);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(since);
      expect(asked[0]).not.toContain(mine.id);
    } finally {
      done();
    }
  });

  test.each([
    ['committed', false],
    ['rolled back', true],
  ] as const)(
    'one nobody waits for is told again of a revocation once it is %s',
    async (_end, undone) => {
      const mine = await opened();
      const first = Promise.withResolvers<void>();
      const again: (readonly string[] | undefined)[] = [];
      let tellings = 0;
      const done = onSessionEvent(async (_event, listSessionIds) => {
        tellings += 1;
        if (tellings === 1) await first.promise;
        else again.push(await listSessionIds?.());
      });
      try {
        const whole = withTransaction(
          async (tx) => {
            jest.useFakeTimers();
            const revoked = revokeUserSessions(over(adapterFor(tx)), ADA, 'reported');
            for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
            jest.advanceTimersByTime(5_000);
            jest.useRealTimers();
            expect(await revoked).toBe(1);
            first.reject(rollBack());
            // real-clock: nothing may come, so there is nothing to wait for but a moment
            await Bun.sleep(20);
            expect(tellings).toBe(1);
            if (undone) throw rollBack();
          },
          { client },
        );
        expect(await refusal(whole)).toBe(undone ? 'X_AUTH_WRITE_FAILED' : null);
        expect(await until(async () => again.length > 0)).toBe(true);
        expect(again).toEqual([undone ? [mine.id] : []]);
      } finally {
        jest.useRealTimers();
        done();
      }
    },
  );
});
