// The grace of a renewed session's old cookie across servers: two of them on one Postgres whose clocks disagree,
// one of the release before beside one of this, and every order two requests of one session can land in.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { type PostgresClient, sql } from '@ultimat3/db';
import { type Auth, authenticate, defineAuth } from './auth';
import { asInProduction } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  openTransaction,
  refusal,
  until,
  untilBlocked,
} from './live-database-fixture';
import { updatePrivileges } from './privileges';
import { createSession } from './session';

const GRACE = 10_000;
const HOUR = 3_600_000;

describe.skipIf(LIVE_URL === '')('live · the cookie before a grant, on two servers', () => {
  let db: LiveDatabase;
  let one: PostgresClient;
  let two: PostgresClient;
  let here: Auth;
  let there: Auth;
  let id: string;

  /** A server of its own: a pool, and a clock `ahead` of the database's. */
  const server = (client: PostgresClient, aheadMs: number, rotationGraceMs = GRACE): Auth => {
    const clock = frozenClock(Date.now() + aheadMs);
    return defineAuth({
      adapter: postgresAuthAdapter(client, clock),
      clock,
      session: { rotationGraceMs },
    });
  };

  beforeAll(async () => {
    db = await liveDatabase('grace');
    one = db.connect('one');
    two = db.connect('two');
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    here = server(one, -HOUR);
    there = server(two, HOUR);
    id = crypto.randomUUID();
    const row = {
      id,
      email: `${id}@corp.test`,
      passwordHash: 'old',
      orgId: null,
      roles: ['member'],
    };
    await here.adapter.createUser({ ...row, createdAt: new Date() });
  });

  const opened = () => createSession(here.sessions, { userId: id });
  const granted = async (on: Auth = here) => {
    const before = await opened();
    const { session } = await updatePrivileges(on, id, { roles: ['admin'] }, before.session);
    return { before, after: session ?? expect.unreachable('a grant renews the session') };
  };
  const out = (on: Auth, token: string) => refusal(authenticate(on, token));

  test('renewed on one, it is let in on the other, whose clock is two hours ahead', async () => {
    await asInProduction(async () => {
      const { before, after } = await granted();
      for (const on of [here, there]) {
        expect((await authenticate(on, before.token)).sessionId).toBe(after.session.id);
      }
      // And it ends by the clock of the database, for both: the rest of the ten seconds goes by there.
      await one.execute(sql`update x_sessions set renewed_until = renewed_until - interval '10 seconds'
                             where id = ${after.session.id}`);
      for (const on of [here, there]) {
        expect(await out(on, before.token)).toBe('X_UNAUTHENTICATED');
        expect((await authenticate(on, after.token)).id).toBe(id);
      }
    });
  });

  test('the whole grace is the database’s ten seconds, whichever server renewed it', async () => {
    await asInProduction(async () => {
      for (const on of [here, there]) {
        const { after } = await granted(on);
        const row = await one.one<{ readonly left: number }>(
          sql`select extract(epoch from renewed_until - statement_timestamp())::float8 as left
                from x_sessions where id = ${after.session.id}`,
        );
        expect(row?.left).toBeGreaterThan(5);
        expect(row?.left).toBeLessThanOrEqual(10);
      }
    });
  });

  test('ended on one, it is over on the other', async () => {
    const { before } = await granted();
    await updatePrivileges(there, id, { passwordHash: 'new' });
    expect(await out(here, before.token)).toBe('X_UNAUTHENTICATED');
    expect(await out(there, before.token)).toBe('X_UNAUTHENTICATED');
  });

  // The statements of 33.5, word for word: what its servers ask and write while this release comes up beside them.
  describe('beside a server of the release before', () => {
    const readBy335 = (session: string) =>
      two.one<{ readonly id: string }>(sql`select * from x_sessions s where s.id = ${session}
        and (coalesce(s.user_epoch, 0) >= (select u.session_epoch from x_users u where u.id = s.user_id))`);

    test('the old cookie is no session there, and the new one is as any other', async () => {
      const { before, after } = await granted();
      expect(await readBy335(before.session.id)).toBeNull();
      expect((await readBy335(after.session.id))?.id).toBe(after.session.id);
    });

    test('a password changed there, that keeps the session it was changed in, ends the grace here', async () => {
      const { before, after } = await granted();
      await two.execute(sql`
        with written as (
          update x_users set password_hash = 'new', session_epoch = session_epoch + 1 where id = ${id} returning *
        ) update x_sessions set user_epoch = written.session_epoch from written where x_sessions.id = ${after.session.id}`);
      expect((await authenticate(here, after.token)).id).toBe(id);
      expect(await out(here, before.token)).toBe('X_UNAUTHENTICATED');
    });

    test('a session ended by its account’s epoch alone is not renewed: its row may still be there', async () => {
      const before = await opened();
      await two.execute(sql`update x_users set session_epoch = session_epoch + 1 where id = ${id}`);
      const late = updatePrivileges(here, id, { roles: ['admin'] }, before.session);
      expect(await refusal(late)).toBe('X_UNAUTHENTICATED');
      expect(await here.adapter.listSessions(id)).toEqual([]);
    });

    test('a session opened there is renewed here, and one renewed here is renewed there', async () => {
      const { after } = await granted();
      // `rotateSession` of 33.5: a row of its own, then the delete that claims the old one.
      const next = { id: 'next-of-335', hash: 'h' };
      await two.execute(sql`
        insert into x_sessions (id, user_id, token_hash, absolute_expires_at, last_seen_at, user_epoch)
        values (${next.id}, ${id}, ${next.hash}, now() + interval '1 day', now(),
                (select session_epoch from x_users where id = ${id}))`);
      expect(await two.execute(sql`delete from x_sessions where id = ${after.session.id}`)).toBe(1);
      expect(await out(here, after.token)).toBe('X_UNAUTHENTICATED');
      const [mine] = await here.adapter.listSessions(id);
      const { session } = await updatePrivileges(here, id, { roles: ['owner'] }, mine);
      expect((await authenticate(here, session?.token ?? '')).roles).toEqual(['owner']);
    });
  });

  test('a grant that waits for an open password change gives the cookie from before it nothing', async () => {
    for (const keepsMine of [true, false]) {
      const before = await opened();
      const other = await opened();
      const kept = keepsMine ? before : other;
      const keeps = (client: Parameters<typeof postgresAuthAdapter>[0]) =>
        defineAuth({
          adapter: postgresAuthAdapter(client),
          session: { rotateOnPrivilegeChange: false },
        });
      const open = await openTransaction(two, (tx) =>
        updatePrivileges(keeps(tx), id, { passwordHash: 'new' }, kept.session),
      );
      const grant = updatePrivileges(here, id, { roles: ['admin'] }, before.session).then(
        ({ session }) => session?.token ?? null,
        () => null,
      );
      expect(await untilBlocked(two, 'one')).toBe(true);
      await open.end();
      const token = await grant;
      expect(await out(here, before.token)).toBe('X_UNAUTHENTICATED');
      // Where the password spared this session, it goes on under its new cookie and that one alone.
      if (keepsMine) expect(await out(here, token ?? '')).toBeNull();
      else expect(token).toBeNull();
      await here.adapter.deleteSessionsForUser(id);
    }
  });

  test('a sign-out everywhere beside a grant: whichever is first, neither cookie is left', async () => {
    for (let round = 0; round < 40; round += 1) {
      const before = await opened();
      const [grant] = await Promise.all([
        updatePrivileges(here, id, { roles: ['admin'] }, before.session).then(
          ({ session }) => session?.token ?? 'not.renewed',
          () => 'not.renewed',
        ),
        // Twice, as `revokeUserSessions` sweeps: the second sees what an open renewal hid from the first.
        there.adapter.deleteSessionsForUser(id).then(() => there.adapter.deleteSessionsForUser(id)),
      ]);
      expect(await here.adapter.listSessions(id)).toEqual([]);
      for (const token of [before.token, grant]) {
        expect(await out(there, token)).toBe('X_UNAUTHENTICATED');
      }
    }
  });

  test('forty requests with the old cookie at once, on both, are all let in and change nothing', async () => {
    const { before, after } = await granted();
    const asked = Array.from({ length: 40 }, (_, n) =>
      authenticate(n % 2 === 0 ? here : server(two, -HOUR), before.token),
    );
    const ids = new Set((await Promise.all(asked)).map(({ sessionId }) => sessionId));
    expect([...ids]).toEqual([after.session.id]);
    expect(await until(async () => (await here.adapter.listSessions(id)).length === 1)).toBe(true);
  });
});
