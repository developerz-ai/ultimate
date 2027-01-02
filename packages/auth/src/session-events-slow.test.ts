// A session ends whatever its listeners do: one that never answers is waited for five seconds and no longer,
// by the call that ends the session, by the person's next event and by a sweep of many.

import { afterEach, describe, expect, jest, test } from 'bun:test';
import { type FrozenClock, frozenClock, installLogSink } from '@ultimat3/core';
import { type Auth, defineAuth, logout } from './auth';
import { AuthError, authWriteFailed } from './errors';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import { updatePrivileges } from './privileges';
import {
  disableUser,
  revokeOrgSessions,
  revokeSessionsCreatedBefore,
  revokeUserSessions,
} from './revocation';
import { createSession, revokeSession, rotateSession } from './session';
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

describe('a listener that never answers', () => {
  const never = (): Promise<void> => new Promise<never>(() => undefined);

  /** `work`, with the five seconds an event waits gone by as soon as everything else has happened. */
  async function afterTheWait<T>(
    work: () => Promise<T>,
  ): Promise<{ readonly answer: T; readonly slow: readonly unknown[] }> {
    const lines: string[] = [];
    const releaseLogSink = installLogSink((line) => lines.push(line));
    jest.useFakeTimers();
    try {
      const answer = work();
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
      jest.advanceTimersByTime(5_000);
      const slow = (): readonly string[] =>
        lines.filter((line) => line.includes('auth.session.listener_slow'));
      return { answer: await answer, slow: slow().map((line) => JSON.parse(line) as unknown) };
    } finally {
      jest.useRealTimers();
      releaseLogSink();
    }
  }

  test('to the sign-out itself does not hold it back: the session is over, and every other one was told', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    releases.push(onSessionEvent(() => never()));
    const events = heard();
    const { answer, slow } = await afterTheWait(() => logout(auth, own.token));
    expect(answer).toBe(true);
    expect(await adapter.listSessions('alice')).toEqual([]);
    expect(events).toEqual([{ kind: 'ended', userId: 'alice', sessionId: own.session.id }]);
    expect(slow).toMatchObject([
      { level: 'warn', event: 'ended', listenerIndex: 0, userId: 'alice' },
    ]);
  });

  test.each([
    ['a sign-out everywhere', (auth: Auth) => revokeUserSessions(auth, 'alice', 'test')],
    ['an organisation’s revocation', (auth: Auth) => revokeOrgSessions(auth, 'org-1', 'test')],
    [
      'a password change',
      (auth: Auth) => updatePrivileges(auth, 'alice', { passwordHash: 'new-hash' }),
    ],
    ['a disable', (auth: Auth) => disableUser(auth, 'alice', 'test')],
  ] as const)('holds back no session of %s', async (_, end) => {
    const { auth, adapter } = await setup();
    await createSession(auth.sessions, { userId: 'alice' });
    releases.push(onSessionEvent(() => never()));
    await afterTheWait(async () => await end(auth));
    expect(await adapter.listSessions('alice')).toEqual([]);
  });

  test('is waited for once by a sweep of many sessions, not once for each', async () => {
    const { auth, adapter, clock } = await setup();
    for (let i = 0; i < 4; i += 1) await createSession(auth.sessions, { userId: 'alice' });
    clock.advance(1_000);
    let told = 0;
    releases.push(
      onSessionEvent(() => {
        told += 1;
        return never();
      }),
    );
    const { answer, slow } = await afterTheWait(() =>
      revokeSessionsCreatedBefore(auth, clock.now(), 'test'),
    );
    expect(answer).toBe(4);
    expect(await adapter.listSessions('alice')).toEqual([]);
    // Each of the four, and the cutoff: told of all of them, and a line in the log for each.
    expect([told, slow.length]).toEqual([5, 5]);
  });

  test('about one person is waited for about the next: what it throws there fails the call as before', async () => {
    const { auth, adapter } = await setup();
    await adapter.createUser({
      id: 'bob',
      email: 'bob@corp.test',
      passwordHash: null,
      orgId: 'org-1',
      roles: [],
      createdAt: new Date(0),
    });
    const [hers, his] = [
      await createSession(auth.sessions, { userId: 'alice' }),
      await createSession(auth.sessions, { userId: 'bob' }),
    ];
    const asked = Promise.withResolvers<void>();
    releases.push(
      onSessionEvent(async (event) => {
        if (!('userId' in event) || event.userId === 'alice') return await never();
        await asked.promise;
        throw authWriteFailed('deleteSession', 'push store unavailable');
      }),
    );
    await afterTheWait(() => revokeSession(auth.sessions, hers.session.id));
    const ended = revokeSession(auth.sessions, his.session.id);
    // An answer that takes a while, so only a caller who waits hears it.
    setImmediate(asked.resolve);
    await expect(ended).rejects.toBeInstanceOf(AuthError);
    expect((await adapter.listSessions('bob')).map((row) => row.id)).toEqual([his.session.id]);
  });

  describe('and fails when nobody waits any more', () => {
    /** One that answers `event` late, with a failure, and from then on as `next` says. Its tellings, and the log. */
    async function lateFailure(
      end: (auth: Auth, token: string) => Promise<unknown>,
      next: (telling: number) => void,
    ): Promise<{ readonly told: readonly SessionEvent[]; readonly failed: readonly string[] }> {
      const { auth } = await setup();
      const own = await createSession(auth.sessions, { userId: 'alice' });
      const first = Promise.withResolvers<void>();
      const told: SessionEvent[] = [];
      releases.push(
        onSessionEvent(async (event) => {
          told.push(event);
          if (told.length === 1) return await first.promise;
          next(told.length);
        }),
      );
      await afterTheWait(() => end(auth, own.token));
      const lines: string[] = [];
      const releaseLogSink = installLogSink((line) => lines.push(line));
      jest.useFakeTimers();
      try {
        first.reject(authWriteFailed('deleteSession', 'push-token-123'));
        for (let second = 0; second < 40; second += 1) {
          for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
          jest.advanceTimersByTime(1_000);
        }
      } finally {
        jest.useRealTimers();
        releaseLogSink();
      }
      return { told, failed: lines.filter((line) => line.includes('listener_failed')) };
    }
    const fails = (): never => {
      throw authWriteFailed('deleteSession', 'push-token-123');
    };

    test('is told again until it is done: no push device stays on a session that is over', async () => {
      const { told, failed } = await lateFailure(
        (auth, token) => logout(auth, token),
        (telling) => {
          if (telling < 4) fails();
        },
      );
      expect(told.map((event) => event.kind)).toEqual(['ended', 'ended', 'ended', 'ended']);
      expect(new Set(told).size).toBe(1);
      expect(failed).toEqual([]);
    });

    test('has it in the log where it goes on failing for half a minute, without its words', async () => {
      const { told, failed } = await lateFailure(
        (auth) => revokeUserSessions(auth, 'alice', 'test'),
        fails,
      );
      expect(told).toHaveLength(7);
      expect(failed.map((line) => JSON.parse(line))).toMatchObject([
        { msg: 'auth.session.listener_failed', event: 'ended-for-user', listenerIndex: 0 },
      ]);
      expect(failed.join()).not.toContain('push-token-123');
    });

    test('is not told again of a rotation, which an event after it may have overtaken', async () => {
      const { told, failed } = await lateFailure(async (auth) => {
        const session = await auth.adapter.listSessions('alice');
        for (const one of session) await rotateSession(auth.sessions, one);
      }, fails);
      expect(told.map((event) => event.kind)).toEqual(['rotated']);
      expect(failed).toHaveLength(1);
    });
  });

  test('no more than a renewal the store never answers, which is before it in the turn', async () => {
    const { auth, adapter } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const other = await createSession(auth.sessions, { userId: 'alice' });
    const deleteSession = adapter.deleteSession.bind(adapter);
    const inItsTurn = Promise.withResolvers<void>();
    adapter.deleteSession = async (id) => {
      if (id !== own.session.id) return await deleteSession(id);
      inItsTurn.resolve();
      return await new Promise<never>(() => undefined);
    };
    const { answer } = await afterTheWait(async () => {
      void rotateSession(auth.sessions, own.session);
      await inItsTurn.promise;
      return await logout(auth, other.token);
    });
    expect(answer).toBe(true);
    expect(await adapter.getSession(other.session.id)).toBeNull();
  });
});
