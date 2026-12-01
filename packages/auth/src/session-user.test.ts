// An app's own statement carrying the session and its user: the select list and mapper the builtin
// adapter uses, joined to a table of the app's, read once on PGlite and admitted by
// `verifySessionWithUser` exactly as the adapter's own join is.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { type DbClient, pgliteClient, raw, sql } from '@ultimat3/db';
import type { SessionWithUser } from './adapter';
import { type Auth, defineAuth } from './auth';
import { caught, FAST_PARAMS } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import { type Row, SESSION_WITH_USER_COLUMNS, sessionWithUserOf } from './builtin-adapter-rows';
import { createSession } from './session';
import { verifySessionWithUser } from './session-user';
import { AUTH_TABLES } from './tables';

const PGLITE_BOOT_MS = 30_000;
const NOW = new Date('2026-12-01T09:00:00.000Z');
const client = pgliteClient();
let statements = 0;

/** The PGlite client, counting every statement sent through it. */
const counted: DbClient = {
  query: (fragment) => {
    statements += 1;
    return client.query(fragment);
  },
  one: (fragment) => {
    statements += 1;
    return client.one(fragment);
  },
  execute: (fragment) => {
    statements += 1;
    return client.execute(fragment);
  },
};

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const statement of entry.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
  }
  // A table of the app's own, whose `id` and `created_at` share names with both auth tables.
  await client.execute(
    raw(
      'create table app_members (id uuid primary key, user_id uuid not null, org text not null, created_at timestamptz not null default now())',
    ),
  );
}, PGLITE_BOOT_MS);

afterAll(async () => {
  await client.close();
});

const clock = frozenClock(NOW.getTime());
const adapter = postgresAuthAdapter(counted, clock);
const auth: Auth = defineAuth({ adapter, clock, password: { params: FAST_PARAMS } });

/** A user in two orgs of the app's and a live session, the token the cookie would carry. */
const signedIn = async (): Promise<{ userId: string; token: string; sessionId: string }> => {
  const userId = crypto.randomUUID();
  await adapter.createUser({
    id: userId,
    email: `${userId}@example.com`,
    passwordHash: null,
    orgId: null,
    roles: ['editor'],
    createdAt: NOW,
  });
  for (const org of ['acme', 'globex']) {
    await client.execute(
      sql`insert into app_members (id, user_id, org) values (${crypto.randomUUID()}, ${userId}, ${org})`,
    );
  }
  const issued = await createSession(auth.sessions, { userId });
  statements = 0;
  return { userId, token: issued.token, sessionId: issued.session.id };
};

/**
 * The app's join: the session, its user and every membership, one row per membership. The app's
 * own `id` and `created_at` are selected under their bare names, as both auth tables also have
 * them: only the `s_*` and `u_*` aliases keep the three apart.
 */
const memberRows = (sessionId: string): Promise<readonly Row[]> =>
  counted.query<Row>(sql`
    select ${SESSION_WITH_USER_COLUMNS}, m.id, m.created_at, m.org as m_org
      from x_sessions s
      left join x_users u on u.id = s.user_id
      left join app_members m on m.user_id = s.user_id
     where s.id = ${sessionId}
     order by m.org`);

/** A read for `verifySessionWithUser` that keeps the app's own columns of the rows it read. */
const appRead = () => {
  const seen: { ids: string[]; orgs: string[]; rows: Row[] } = { ids: [], orgs: [], rows: [] };
  const read = async (sessionId: string): Promise<SessionWithUser | null> => {
    seen.ids.push(sessionId);
    const rows = await memberRows(sessionId);
    seen.rows.push(...rows);
    seen.orgs.push(...rows.map((row) => String(row['m_org'])));
    return rows[0] === undefined ? null : sessionWithUserOf(rows[0]);
  };
  return { read, seen };
};

describe('verifySessionWithUser with the app’s own read', () => {
  test('one statement carries the session, the user and the app’s rows, admitted alike', async () => {
    const { userId, token, sessionId } = await signedIn();
    const { read, seen } = appRead();
    const verified = await verifySessionWithUser(auth.sessions, adapter, token, read);
    expect(statements).toBe(1);
    expect({ ids: seen.ids, orgs: seen.orgs }).toEqual({
      ids: [sessionId],
      orgs: ['acme', 'globex'],
    });
    expect(verified.user?.id).toBe(userId);
    // The raw row keeps the app's bare `id` and `created_at` beside the aliased session and user.
    const [row] = seen.rows;
    expect(row?.['u_id']).toBe(userId);
    expect(row?.['s_id']).toBe(sessionId);
    expect(row?.['id']).not.toBe(userId);
    expect(row?.['id']).not.toBe(sessionId);
    expect(row?.['created_at']).toBeInstanceOf(Date);
    // Exactly what the adapter's own join answers: one select list, one mapper.
    expect(verified).toEqual(await verifySessionWithUser(auth.sessions, adapter, token));
  });

  test('a wrong secret half is refused after the read found the session', async () => {
    const { token, sessionId } = await signedIn();
    const dot = token.indexOf('.');
    const secret = token.slice(dot + 1);
    // The same shape, one character changed: it parses, so the session row IS read.
    const changed = `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`;
    const forged = `${token.slice(0, dot)}.${changed}`;
    const { read, seen } = appRead();
    const refused = await caught(() => verifySessionWithUser(auth.sessions, adapter, forged, read));
    expect(seen.ids).toEqual([sessionId]);
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
  });

  test('past the idle slide, the session handed back is the one admission refreshed', async () => {
    const { token } = await signedIn();
    const before = (await verifySessionWithUser(auth.sessions, adapter, token, appRead().read))
      .session.lastSeenAt;
    clock.advance(auth.sessions.policy.idleTtlMs / 2);
    const slid = await verifySessionWithUser(auth.sessions, adapter, token, appRead().read);
    expect(slid.session.lastSeenAt.getTime()).toBe(clock.now().getTime());
    expect(slid.session.lastSeenAt.getTime()).toBeGreaterThan(before.getTime());
    // And the row carries it: the next read finds the slid window.
    const again = await verifySessionWithUser(auth.sessions, adapter, token, appRead().read);
    expect(again.session.lastSeenAt).toEqual(slid.session.lastSeenAt);
  });

  test('a token that does not parse reads nothing', async () => {
    const { read, seen } = appRead();
    const refused = await caught(() => verifySessionWithUser(auth.sessions, adapter, 'nope', read));
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
    expect(seen.ids).toEqual([]);
  });

  test('a session the read does not find is unknown', async () => {
    const { token } = await signedIn();
    const refused = await caught(() =>
      verifySessionWithUser(auth.sessions, adapter, token, async () => null),
    );
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
  });
});

describe('sessionWithUserOf', () => {
  test('no session is null; a session whose user is gone has user null; other columns ignored', () => {
    expect(sessionWithUserOf({ s_id: null, u_id: null, m_id: 'x' })).toBeNull();
    const orphan = sessionWithUserOf({
      s_id: 'sess',
      s_user_id: 'gone',
      s_token_hash: 'h',
      s_created_at: NOW,
      s_absolute_expires_at: NOW,
      s_last_seen_at: NOW,
      s_mfa_satisfied: false,
      u_id: null,
      id: 'not-the-user',
    });
    expect(orphan?.session).toMatchObject({ id: 'sess', userId: 'gone', tokenHash: 'h' });
    expect(orphan?.user).toBeNull();
  });
});
