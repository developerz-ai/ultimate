// A session ends whatever its listeners do: one that never answers is waited for five seconds and no longer,
// by the call that ends the session, by the person's next event and by a sweep of many.

import { afterEach, describe, expect, jest, test } from 'bun:test';
import { type FrozenClock, frozenClock, inflightCount, installLogSink } from '@ultimat3/core';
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

  /** Everything that can happen without the clock has. */
  const settled = async (): Promise<void> => {
    for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
  };

  test('that answers one event of a sweep and still owes the one before is not waited for again', async () => {
    const { auth, adapter, clock } = await setup();
    for (let i = 0; i < 4; i += 1) await createSession(auth.sessions, { userId: 'alice' });
    clock.advance(1_000);
    let told = 0;
    releases.push(
      onSessionEvent(async () => {
        told += 1;
        if (told !== 2) return await never();
        // Not at once: the sweep has gone on without it, and then it is done.
        for (let turn = 0; turn < 3; turn += 1) await Promise.resolve();
      }),
    );
    const releaseLogSink = installLogSink(() => undefined);
    jest.useFakeTimers();
    try {
      let over = false;
      void revokeSessionsCreatedBefore(auth, clock.now(), 'test').then(() => {
        over = true;
      });
      await settled();
      expect([told, over]).toEqual([1, false]);
      jest.advanceTimersByTime(5_000);
      await settled();
      expect([told, over]).toEqual([5, true]);
    } finally {
      jest.useRealTimers();
      releaseLogSink();
    }
    expect(await adapter.listSessions('alice')).toEqual([]);
  });

  test('holds back a renewal for five seconds, its turn and its own event together', async () => {
    const { auth } = await setup();
    const own = await createSession(auth.sessions, { userId: 'alice' });
    const told: string[] = [];
    releases.push(
      onSessionEvent(async ({ kind }) => {
        told.push(kind);
        await never();
      }),
    );
    const releaseLogSink = installLogSink(() => undefined);
    jest.useFakeTimers();
    try {
      let renewed = false;
      void revokeOtherSessions(auth.sessions, 'alice', own.session.id);
      await settled();
      jest.advanceTimersByTime(1_000);
      void rotateSession(auth.sessions, own.session).then(() => {
        renewed = true;
      });
      await settled();
      // The turn is free at five seconds, and the renewal has waited four of them.
      jest.advanceTimersByTime(4_000);
      await settled();
      expect([told, renewed]).toEqual([['ended-for-user', 'rotated'], false]);
      jest.advanceTimersByTime(1_000);
      await settled();
      expect(renewed).toBe(true);
    } finally {
      jest.useRealTimers();
      releaseLogSink();
    }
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

    /** `end` with a listener that hangs; it goes on as `then` says, with what it is told again by. */
    async function goesOn(
      end: (auth: Auth) => Promise<unknown>,
      then: (world: {
        readonly auth: Auth;
        readonly adapter: MemoryAuthAdapter;
        readonly first: ReturnType<typeof Promise.withResolvers<void>>;
        /** What each telling after the first could ask, and what it was answered. */
        readonly again: readonly (readonly string[] | undefined)[];
        readonly seconds: (many: number) => Promise<void>;
      }) => Promise<void>,
    ): Promise<readonly string[]> {
      const { auth, adapter } = await setup();
      await createSession(auth.sessions, { userId: 'alice' });
      const first = Promise.withResolvers<void>();
      const again: (readonly string[] | undefined)[] = [];
      let tellings = 0;
      releases.push(
        onSessionEvent(async (_event, listSessionIds) => {
          tellings += 1;
          if (tellings > 1) return void again.push(await listSessionIds?.());
          // Asked now it would name the ones that end: there is nothing to ask with.
          expect(listSessionIds).toBeUndefined();
          await first.promise;
        }),
      );
      const lines: string[] = [];
      const releaseLogSink = installLogSink((line) => lines.push(line));
      jest.useFakeTimers();
      try {
        void end(auth);
        const seconds = async (many: number): Promise<void> => {
          await settled();
          for (let second = 0; second < many; second += 1) {
            jest.advanceTimersByTime(1_000);
            await settled();
          }
        };
        await seconds(5);
        await then({ auth, adapter, first, again, seconds });
      } finally {
        jest.useRealTimers();
        releaseLogSink();
      }
      return lines.filter((line) => line.includes('listener_failed'));
    }

    test.each([
      ['a sign-out everywhere', (auth: Auth) => revokeUserSessions(auth, 'alice', 'test')],
      ['an organisation’s revocation', (auth: Auth) => revokeOrgSessions(auth, 'org-1', 'test')],
    ] as const)('is told again of %s with who signed in since', async (_, end) => {
      await goesOn(end, async ({ auth, adapter, first, again, seconds }) => {
        expect(await adapter.listSessions('alice')).toEqual([]);
        const since = await createSession(auth.sessions, { userId: 'alice' });
        first.reject(authWriteFailed('deleteSession', 'push store unavailable'));
        await seconds(1);
        expect(again).toEqual([[since.session.id]]);
      });
    });

    test('is told again once the sessions are over, and not while they still stand', async () => {
      const held = Promise.withResolvers<void>();
      await goesOn(
        async (auth) => {
          const sweep = auth.adapter.deleteSessionsForUser.bind(auth.adapter);
          Object.assign(auth.adapter, {
            deleteSessionsForUser: async (userId: string) => {
              await held.promise;
              return await sweep(userId);
            },
          });
          return await revokeUserSessions(auth, 'alice', 'test');
        },
        async ({ first, again, seconds }) => {
          first.reject(authWriteFailed('deleteSession', 'push store unavailable'));
          await seconds(1);
          expect(again).toEqual([]);
          held.resolve();
          await seconds(1);
          expect(again).toEqual([[]]);
        },
      );
    });

    test('is told again after a minute without an answer, and a process that stops waits for it', async () => {
      const before = inflightCount();
      const failed = await goesOn(
        (auth) => revokeUserSessions(auth, 'alice', 'test'),
        async ({ again, seconds }) => {
          await seconds(58);
          expect([again.length, inflightCount() - before]).toEqual([0, 1]);
          await seconds(3);
          expect([again.length, inflightCount() - before]).toEqual([1, 0]);
          await seconds(120);
          expect(again).toHaveLength(1);
        },
      );
      expect(failed).toEqual([]);
    });

    test('has it in the log where no telling is ever answered, and is then left alone', async () => {
      const { auth } = await setup();
      await createSession(auth.sessions, { userId: 'alice' });
      const before = inflightCount();
      let tellings = 0;
      releases.push(
        onSessionEvent(async () => {
          tellings += 1;
          await never();
        }),
      );
      const lines: string[] = [];
      const releaseLogSink = installLogSink((line) => lines.push(line));
      jest.useFakeTimers();
      try {
        void revokeUserSessions(auth, 'alice', 'test');
        for (let second = 0; second < 600; second += 1) {
          await settled();
          jest.advanceTimersByTime(1_000);
        }
      } finally {
        jest.useRealTimers();
        releaseLogSink();
      }
      expect([tellings, inflightCount() - before]).toEqual([7, 0]);
      expect(lines.filter((line) => line.includes('listener_failed'))).toHaveLength(1);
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
