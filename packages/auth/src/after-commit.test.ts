// What nobody awaits: the look after a commit is asked again while the store is away, outlives the
// request that asked for it, says in the log when it never got an answer, and is not taken at all after a
// rollback. The races it closes are `password-reset-race.live.test.ts`.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ctxOf, installLogSink, runWithContext } from '@ultimat3/core';
import { dbUnavailable, type PgliteClient, pgliteClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter, AuthSession } from './adapter';
import { checkAfterCommit, LISTED_WITHIN_MS, sweepAfterCommit } from './after-commit';
import { defineAuth, login, register } from './auth';
import { adapterWith, FAST_PARAMS, PASSWORD } from './auth-fixture';
import { kdfOverloaded } from './errors';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import { createSession } from './session';

/** Only its COMMIT is needed; the sessions are in memory. */
const client: PgliteClient = pgliteClient();
let stored: MemoryAuthAdapter;
let opened: AuthSession;

beforeAll(async () => {
  await client.one({ text: 'select 1', values: [] });
}, 30_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  stored = memoryAuthAdapter();
  const { sessions } = defineAuth({ adapter: stored });
  opened = (await createSession(sessions, { userId: 'ada' })).session;
});

/** `ada`'s sweep, asked for in a transaction, over a store whose list fails `failures` times first. */
const sweep = async (failures: number, end: () => void = () => undefined) => {
  let asked = 0;
  const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
  const store = adapterWith(stored, {
    listSessions: async (userId: string) => {
      asked += 1;
      if (asked <= failures) throw dbUnavailable('the server is restarting');
      const found = await stored.listSessions(userId);
      queueMicrotask(settle);
      return found;
    },
  });
  await withTransaction(
    async () => {
      sweepAfterCommit(store, 'ada', null);
      end();
    },
    { client },
  ).catch(() => undefined);
  return { asked: () => asked, settled };
};
const left = async (userId = 'ada'): Promise<number> => (await stored.listSessions(userId)).length;
/** The deletes follow the list by a few turns of the loop. */
const noneLeft = async (userId = 'ada'): Promise<boolean> => {
  for (let turn = 0; turn < 100; turn += 1) {
    if ((await left(userId)) === 0) return true;
    await Bun.sleep(0);
  }
  return false;
};

describe('the sweep after a commit', () => {
  test('is asked again while the store is away', async () => {
    const { asked, settled } = await sweep(2);
    await settled;
    expect(asked()).toBe(3);
    expect(await noneLeft()).toBe(true);
  });

  test('outlives a caller who has gone', async () => {
    const gone = new AbortController();
    gone.abort();
    const { settled } = await runWithContext(ctxOf({ signal: gone.signal }), () => sweep(0));
    await settled;
    expect(await noneLeft()).toBe(true);
  });

  test('that never gets an answer says so, with who and what to run', async () => {
    const { promise: said, resolve: say } = Promise.withResolvers<Record<string, unknown>>();
    const release = installLogSink((line) => say(JSON.parse(line) as Record<string, unknown>));
    try {
      await sweep(Number.POSITIVE_INFINITY);
      expect(await said).toMatchObject({
        level: 'error',
        msg: 'auth.session.check_after_commit_failed',
        userId: 'ada',
        code: 'X_DB_UNAVAILABLE',
      });
      expect(String((await said)['fix'])).toContain('revokeUserSessions(auth, userId');
    } finally {
      release();
    }
    expect(await left()).toBe(1);
  }, 10_000);

  test('holds its caller no longer than its bound, and still ends what it finds', async () => {
    const back = Promise.withResolvers<void>();
    const listSessions = async (userId: string) => {
      await back.promise;
      return await stored.listSessions(userId);
    };
    const later = globalThis.setTimeout;
    // The bound alone is over at once; what the database and the retry wait for is not.
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fire: () => void,
      ms?: number,
    ) => later(fire, ms === LISTED_WITHIN_MS ? 0 : ms)) as typeof setTimeout);
    try {
      // A store that never answers: with no bound this is never over.
      await withTransaction(
        async () => sweepAfterCommit(adapterWith(stored, { listSessions }), 'ada', null),
        {
          client,
        },
      );
      expect(timers.mock.calls.map(([, ms]) => ms)).toContain(LISTED_WITHIN_MS);
    } finally {
      timers.mockRestore();
    }
    expect(await left()).toBe(1);
    back.resolve();
    expect(await noneLeft()).toBe(true);
  });

  test('is not taken after a rollback, nor outside a transaction, where the caller has just looked', async () => {
    const { asked } = await sweep(0, () => expect.unreachable('the action failed'));
    sweepAfterCommit(stored, 'ada', null);
    await Bun.sleep(0);
    expect(asked()).toBe(0);
    expect((await stored.getSession(opened.id))?.id).toBe(opened.id);
  });
});

describe("the look after a sign-in's own commit", () => {
  const over = (adapter: AuthAdapter) => defineAuth({ adapter, password: { params: FAST_PARAMS } });

  /** Signed in inside a transaction; the first read after its commit throws `failure`, the rest answer. */
  const signedIn = async (failure: Error) => {
    const email = 'grace@corp.test';
    const { id } = await register(over(stored), { email, password: PASSWORD });
    let committed = false;
    let asked = 0;
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    const flaky = adapterWith(stored, {
      findUserByEmail: async (address: string) => {
        if (!committed) return await stored.findUserByEmail(address);
        asked += 1;
        if (asked === 1) throw failure;
        const found = await stored.findUserByEmail(address);
        queueMicrotask(answer);
        return found;
      },
    });
    await withTransaction(
      async (tx) => {
        // Registered before the sign-in's own look, so it is set by the time that runs.
        tx.onCommit(() => {
          committed = true;
        });
        await login(over(flaky), { email, password: PASSWORD });
      },
      { client },
    );
    return { id, asked: () => asked, answered };
  };

  test('is asked again of a store that did not answer, and the session stands', async () => {
    const { id, asked, answered } = await signedIn(dbUnavailable('the server is restarting'));
    await answered;
    expect(await noneLeft(id)).toBe(false);
    expect(asked()).toBe(2);
    expect(await left(id)).toBe(1);
  });

  test("ends that person's sessions of the transaction, and nobody else's", async () => {
    const { sessions } = defineAuth({ adapter: stored });
    let grace = '';
    await withTransaction(
      async () => {
        checkAfterCommit(stored, opened, async () => false);
        await createSession(sessions, { userId: 'ada' });
        grace = (await createSession(sessions, { userId: 'grace' })).session.id;
      },
      { client },
    );
    expect(await noneLeft()).toBe(true);
    expect((await stored.listSessions('grace')).map(({ id }) => id)).toEqual([grace]);
  });

  test('ends a session that only a change undone by its savepoint had kept', async () => {
    await withTransaction(
      async () => {
        checkAfterCommit(stored, opened, async () => false);
        await withTransaction(async () => {
          sweepAfterCommit(stored, 'ada', opened.id);
          expect.unreachable('the inner step failed');
        }).catch(() => undefined);
      },
      { client },
    );
    expect(await noneLeft()).toBe(true);
  });

  test('ends the session when the password cannot be asked: it is only asked once the hash changed', async () => {
    const { id, asked } = await signedIn(kdfOverloaded(8, 64));
    expect(await noneLeft(id)).toBe(true);
    expect(asked()).toBe(1);
  });
});
