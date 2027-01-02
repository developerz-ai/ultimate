// The write that ends a person's sessions with the password or the factor they were opened on: what it answers
// and keeps, in memory and for an adapter of the app's own too, and in Postgres what a session it never saw is
// worth afterwards, on any reader.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { type DbClient, pgliteClient, raw, sql, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { writeEndingSessions } from './after-commit';
import { defineAuth } from './auth';
import { adapterWith, caught } from './auth-fixture';
import { PostgresAuthAdapter, postgresAuthAdapter } from './builtin-adapter';
import { authWriteFailed } from './errors';
import { refusal, rollBack } from './live-database-fixture';
import { memoryAuthAdapter } from './memory-adapter';
import { saveTotpSecret } from './mfa-secret';
import { updatePrivileges } from './privileges';
import { createSession, newSession, rotateSession } from './session';
import { onSessionEvent, type SessionEvent } from './session-events';
import { AUTH_TABLES } from './tables';
import { confirmTotpEnrolment } from './totp-enrolment';

const PGLITE_BOOT_MS = 60_000;
const ADA = '00000000-0000-7000-8000-000000000c01';
const GRACE = '00000000-0000-7000-8000-000000000c02';
const FIRST = { mfaSecret: 'x1.first', recoveryCodeHashes: ['a'] };
const client = pgliteClient();
const other = pgliteClient();
const pinned = postgresAuthAdapter(client);
let memory: AuthAdapter = memoryAuthAdapter();

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const one of entry.split(';')) if (one.trim() !== '') await client.execute(raw(one));
  }
  await other.execute(sql`select 1`);
}, PGLITE_BOOT_MS);
afterAll(async () => {
  await client.close();
  await other.close();
});
beforeEach(async () => {
  await client.execute(raw('delete from x_users'));
  memory = memoryAuthAdapter();
  for (const adapter of [pinned, memory]) {
    for (const [id, email] of [
      [ADA, 'ada@example.com'],
      [GRACE, 'grace@example.com'],
    ] as const) {
      const row = { id, email, passwordHash: 'old', orgId: null, roles: [], createdAt: new Date() };
      await adapter.createUser(row);
    }
  }
});

const opened = async (on: AuthAdapter, userId = ADA) =>
  (await createSession(defineAuth({ adapter: on }).sessions, { userId })).session;
const ids = async (on: AuthAdapter, userId = ADA) =>
  (await on.listSessions(userId)).map(({ id }) => id).sort();
const change = (on: AuthAdapter, keep: string | null = null) =>
  writeEndingSessions(on, ADA, { passwordHash: 'new', roles: ['admin'] }, keep);
const swap = (on: AuthAdapter) => on.replaceSecondFactor?.(ADA, null, FIRST);

describe.each<[string, () => AuthAdapter]>([
  ['memory', () => memory],
  ['postgres', () => pinned],
  ['a wrapper over it', () => adapterWith(pinned, {})],
])('a password and the end of the sessions before it · %s', (_name, adapterOf) => {
  test('the whole patch, every other session of theirs, how many, and nobody else’s', async () => {
    const adapter = adapterOf();
    const [mine] = [await opened(adapter), await opened(adapter), await opened(adapter)];
    const hers = await opened(adapter, GRACE);
    const done = await change(adapter, mine.id);
    expect(done).toMatchObject({
      user: { id: ADA, passwordHash: 'new', roles: ['admin'] },
      sessionsRevoked: 2,
    });
    expect([await ids(adapter), await ids(adapter, GRACE)]).toEqual([[mine.id], [hers.id]]);
    // What was kept is kept again, and a session opened since stands like any other until then.
    await opened(adapter);
    expect(await ids(adapter)).toHaveLength(2);
    expect((await change(adapter, mine.id))?.sessionsRevoked).toBe(1);
    expect(await ids(adapter)).toEqual([mine.id]);
    expect((await change(adapter))?.sessionsRevoked).toBe(1);
    expect(await ids(adapter)).toEqual([]);
  });

  test('nobody of that id: null, and an identity another account has ends no session', async () => {
    const adapter = adapterOf();
    const nobody = '00000000-0000-7000-8000-0000000000ff';
    expect(await writeEndingSessions(adapter, nobody, { passwordHash: 'x' }, null)).toBeNull();
    await adapter.updateUser(GRACE, { externalId: 'taken' });
    const mine = await opened(adapter);
    const taken = { passwordHash: 'new', externalId: 'taken' };
    const refused = await caught(() => writeEndingSessions(adapter, ADA, taken, null));
    expect([refused?.code, refused?.cause.includes('updateUser')]).toEqual([
      'X_AUTH_WRITE_FAILED',
      true,
    ]);
    expect((await adapter.findUserById(ADA))?.passwordHash).toBe('old');
    expect(await ids(adapter)).toEqual([mine.id]);
  });

  test('a second factor is two fields: an account read earlier, handed over whole, brings back no other', async () => {
    const adapter = adapterOf();
    const read = (await adapter.findUserById(ADA)) ?? expect.unreachable('the account');
    await adapter.updateUser(ADA, { passwordHash: 'new', roles: ['admin'] });
    const written = await adapter.replaceSecondFactor?.(ADA, null, { ...read, ...FIRST });
    expect(written).toMatchObject({ ...FIRST, passwordHash: 'new', roles: ['admin'] });
    expect(await adapter.findUserById(ADA)).toEqual(written ?? null);
  });

  test('the session that goes on is the account’s, whoever the row handed over names', async () => {
    const adapter = adapterOf();
    const from = await opened(adapter);
    const { session: to } = newSession(defineAuth({ adapter }).sessions, { userId: GRACE });
    await adapter.replaceSecondFactor?.(ADA, null, FIRST, { from: from.id, to });
    expect([await ids(adapter), await ids(adapter, GRACE)]).toEqual([[to.id], []]);
    expect((await adapter.getSession(to.id))?.userId).toBe(ADA);
  });
});

// So that a test on memory shows an app what its listener meets in production.
describe.each<[string, () => AuthAdapter]>([
  ['memory', () => memory],
  ['postgres', () => pinned],
])('a listener that throws · %s', (_name, adapterOf) => {
  test('fails the call, and the sessions are over all the same: called again, it is told again', async () => {
    const [adapter, mine] = [adapterOf(), await opened(adapterOf())];
    await opened(adapter);
    let told = 0;
    const release = onSessionEvent(() => {
      told += 1;
      if (told === 1) throw authWriteFailed('the push store', 'x_push_subscriptions');
    });
    try {
      const update = () => updatePrivileges(defineAuth({ adapter }), ADA, { passwordHash: 'new' });
      expect(await refusal(update())).toBe('X_AUTH_WRITE_FAILED');
      expect((await adapter.findUserById(ADA))?.passwordHash).toBe('new');
      expect(await ids(adapter)).toEqual([]);
      expect(await adapter.getSession(mine.id)).toBeNull();
      expect((await update()).sessionsRevoked).toBe(0);
      expect(told).toBe(2);
    } finally {
      release();
    }
  });
});

// Written for 33.4, each over an adapter of ours: what they replaced is still what is asked.
describe('an adapter of the app’s own that replaces a member', () => {
  test('and keeps its sessions elsewhere: they end there', async () => {
    const elsewhere = memoryAuthAdapter();
    const names = ['createSession', 'getSession', 'listSessions', 'deleteSession'] as const;
    const kept = [...names, 'deleteOtherSessions', 'deleteSessionsForUser'] as const;
    const members = Object.fromEntries(kept.map((name) => [name, elsewhere[name].bind(elsewhere)]));
    class Own extends PostgresAuthAdapter {
      override deleteSessionsForUser = elsewhere.deleteSessionsForUser.bind(elsewhere);
      override deleteOtherSessions = elsewhere.deleteOtherSessions.bind(elsewhere);
    }
    for (const adapter of [adapterWith(pinned, members), new Own(client)]) {
      for (const [keep, left] of [
        [true, 1],
        [false, 0],
      ] as const) {
        const mine = await opened(elsewhere);
        await opened(elsewhere);
        await change(adapter, keep ? mine.id : null);
        expect(await elsewhere.listSessions(ADA)).toHaveLength(left);
      }
    }
  });

  test('and inherits the write of a second factor, which ends none there: refused, and nothing is written', async () => {
    const elsewhere = memoryAuthAdapter();
    class Own extends PostgresAuthAdapter {
      override createSession = elsewhere.createSession.bind(elsewhere);
      override getSession = elsewhere.getSession.bind(elsewhere);
      override getSessionWithUser = async () => expect.unreachable('two reads are asked here');
      override listSessions = elsewhere.listSessions.bind(elsewhere);
      override deleteSession = elsewhere.deleteSession.bind(elsewhere);
      override deleteOtherSessions = elsewhere.deleteOtherSessions.bind(elsewhere);
      override deleteSessionsForUser = elsewhere.deleteSessionsForUser.bind(elsewhere);
    }
    /** What such an adapter owes: its own, which may well go through ours. */
    class Whole extends Own {
      override async replaceSecondFactor(...change: Parameters<Own['replaceSecondFactor']>) {
        await elsewhere.deleteSessionsForUser(change[0]);
        return await super.replaceSecondFactor(...change);
      }
    }
    const authOf = (adapter: AuthAdapter) =>
      defineAuth({ adapter, mfa: { requiredFor: () => true } });
    const mine = await opened(elsewhere);
    const actor = userActor({ id: ADA, sessionId: mine.id });
    const own = authOf(new Own(client));
    const [secret, code] = ['JBSWY3DPEHPK3PXP', '000000'];
    for (const call of [
      () => saveTotpSecret(own, ADA, secret),
      () => confirmTotpEnrolment(own, { actor, secret, code }),
    ]) {
      const refused = await caught(call);
      expect([refused?.code, refused?.meta?.['option']]).toEqual([
        'X_CONFIG_INVALID',
        'adapter.replaceSecondFactor',
      ]);
      expect(refused?.cause).toContain('deleteSessionsForUser');
      expect(refused?.fix).toContain('replaceSecondFactor');
    }
    expect((await pinned.findUserById(ADA))?.mfaSecret).toBeNull();
    expect(await ids(elsewhere)).toEqual([mine.id]);

    await saveTotpSecret(authOf(new Whole(client)), ADA, secret);
    expect((await pinned.findUserById(ADA))?.mfaSecret).not.toBeNull();
    expect(await ids(elsewhere)).toEqual([]);
  });

  test('that only adds to createSession keeps its sessions with ours: the second factor is stored', async () => {
    class Tagged extends PostgresAuthAdapter {
      override async createSession(...session: Parameters<PostgresAuthAdapter['createSession']>) {
        return await super.createSession(...session);
      }
    }
    const auth = defineAuth({ adapter: new Tagged(client), mfa: { requiredFor: () => true } });
    await opened(auth.adapter);
    await saveTotpSecret(auth, ADA, 'JBSWY3DPEHPK3PXP');
    expect(await ids(pinned)).toEqual([]);
  });

  test('and watches updateUser: it sees the password go by', async () => {
    const seen: unknown[] = [];
    class Audited extends PostgresAuthAdapter {
      override async updateUser(...change: Parameters<PostgresAuthAdapter['updateUser']>) {
        seen.push(change[1].passwordHash);
        return await super.updateUser(...change);
      }
    }
    const patched = postgresAuthAdapter(client);
    patched.updateUser = async (...change) => {
      seen.push(change[1].passwordHash);
      return await pinned.updateUser(...change);
    };
    for (const adapter of [new Audited(client), patched]) {
      await opened(pinned);
      expect((await change(adapter))?.sessionsRevoked).toBe(1);
      expect(await ids(pinned)).toEqual([]);
    }
    expect(seen).toEqual(['new', 'new']);
  });

  test('that is none of what the write stands in for: it is one write all the same', async () => {
    class Own extends PostgresAuthAdapter {
      override async listUsersByOrg() {
        return [];
      }
    }
    expect((await change(new Own(client)))?.again).toBeUndefined();
    expect((await change(pinned))?.again).toBeUndefined();
    expect((await change(adapterWith(pinned, {})))?.again).toBeDefined();
  });
});

describe('a session the write never saw', () => {
  /** Stored while the change was being written, as a sign-in's own statement stamped it: before the change. */
  const unseen = async (stamp: number | null) => {
    const { session } = newSession(defineAuth({ adapter: pinned }).sessions, { userId: ADA });
    await client.execute(sql`
      insert into x_sessions (id, user_id, token_hash, absolute_expires_at, last_seen_at, user_epoch)
      values (${session.id}, ${ADA}, ${session.tokenHash}, ${session.absoluteExpiresAt},
              ${session.lastSeenAt}, ${stamp})`);
    return session;
  };
  const rows = async () =>
    (await client.query<{ readonly id: string }>(raw('select id from x_sessions'))).map(
      ({ id }) => id,
    );

  test('is over for every reader, with its row still there', async () => {
    await change(pinned);
    const late = await unseen(0);
    expect(await rows()).toEqual([late.id]);
    expect(await pinned.getSession(late.id)).toBeNull();
    expect(await pinned.getSessionWithUser?.(late.id)).toBeNull();
    expect(await pinned.listSessions(ADA)).toEqual([]);
  });

  test('goes with the next change, and is not counted as a session that one ended', async () => {
    await change(pinned);
    await unseen(0);
    await unseen(null);
    await opened(pinned);
    expect((await change(pinned))?.sessionsRevoked).toBe(1);
    expect(await rows()).toEqual([]);
  });

  test('gives nobody a new one: no rotation, and no enrolment goes on from it', async () => {
    await change(pinned);
    const late = await unseen(0);
    const { session: to } = newSession(defineAuth({ adapter: pinned }).sessions, { userId: ADA });
    expect(await pinned.replaceSecondFactor(ADA, null, FIRST, { from: late.id, to })).toBeNull();
    expect((await pinned.findUserById(ADA))?.mfaSecret).toBeNull();
    const rotated = rotateSession(defineAuth({ adapter: pinned }).sessions, late);
    expect(await refusal(rotated)).toBe('X_UNAUTHENTICATED');
    expect(await rows()).toEqual([]);
  });

  // As a release before the stamp stores every session.
  test('without a stamp is from before the first change: it stands until then, and never after', async () => {
    const old = await unseen(null);
    expect(await ids(pinned)).toEqual([old.id]);
    expect((await pinned.getSessionWithUser?.(old.id))?.user?.id).toBe(ADA);
    // Kept by the change, it has a stamp from then on.
    expect((await change(pinned, old.id))?.sessionsRevoked).toBe(0);
    const late = await unseen(null);
    expect(await ids(pinned)).toEqual([old.id]);
    expect(await pinned.getSession(late.id)).toBeNull();
    expect(await pinned.getSessionWithUser?.(late.id)).toBeNull();
    const rotated = rotateSession(defineAuth({ adapter: pinned }).sessions, late);
    expect(await refusal(rotated)).toBe('X_UNAUTHENTICATED');
    expect((await change(pinned))?.sessionsRevoked).toBe(1);
  });

  // For a replica of that release, which stamps nothing and reads none, and for whoever keeps something per
  // session: a device signed up on it after `ended-for-user` was said hears of it here or never.
  test('is ended right after, and said to be', async () => {
    const meanwhile: string[] = [];
    let written = false;
    const beside: DbClient = {
      ...client,
      execute: (statement) => client.execute(statement),
      one: async (statement) => {
        const row = await client.one<Record<string, unknown>>(statement);
        if (!written) for (const stamp of [null, 0]) meanwhile.push((await unseen(stamp)).id);
        written = true;
        return row as never;
      },
      query: (statement) => client.query(statement),
    };
    const heard: SessionEvent[] = [];
    const release = onSessionEvent((event) => void heard.push(event));
    try {
      const writes = [
        (on: AuthAdapter) => writeEndingSessions(on, ADA, { passwordHash: 'new' }, null),
        (on: AuthAdapter) => writeEndingSessions(on, ADA, { disabledAt: new Date() }, null),
        swap,
      ];
      for (const write of writes) {
        written = false;
        meanwhile.length = heard.length = 0;
        await write(postgresAuthAdapter(beside));
        expect(meanwhile).toHaveLength(2);
        expect(await rows()).toEqual([]);
        const ended = heard.flatMap((event) => (event.kind === 'ended' ? [event.sessionId] : []));
        expect(ended.sort()).toEqual(meanwhile.sort());
      }
    } finally {
      release();
    }
  });
});

describe('inside a transaction of the app’s', () => {
  test.each<[string, (tx: Parameters<typeof postgresAuthAdapter>[0]) => AuthAdapter]>([
    ['built over the transaction', (tx) => postgresAuthAdapter(tx)],
    ['pinned to the client it is open on', () => pinned],
  ])('it is part of it, for an adapter %s: undone, every session stands', async (_, adapterFor) => {
    const mine = await opened(pinned);
    for (const write of [swap, change]) {
      const undone = withTransaction(
        async (tx) => {
          expect(await write(adapterFor(tx))).not.toBeNull();
          throw rollBack();
        },
        { client },
      );
      expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
      expect(await ids(pinned)).toEqual([mine.id]);
    }
    expect(await pinned.findUserById(ADA)).toMatchObject({ mfaSecret: null, passwordHash: 'old' });
    await withTransaction(async (tx) => await change(adapterFor(tx)), { client });
    expect(await ids(pinned)).toEqual([]);
  });

  test('of another database, it is one of its own: that one takes nothing back', async () => {
    const undone = withTransaction(
      async () => {
        expect(await swap(pinned)).toMatchObject(FIRST);
        throw rollBack();
      },
      { client: other },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
    expect((await pinned.findUserById(ADA))?.mfaSecret).toBe('x1.first');
  });
});
