/**
 * How somebody comes to hold a seat and how they leave it, on the app's migrated database: the
 * link, the account, the session and the `members` row move in one transaction, so what is asked
 * here is what is left after a refusal as much as after a success.
 */

import { type Actor as Member, memberOf } from '@postly/core';
import { db } from '@postly/db';
import { type MemberRole, memberId, orgId } from '@postly/domain';
import { createSession, type IssuedSession, postgresAuthAdapter } from '@ultimat3/auth';
import { migratedDatabase } from '@ultimat3/cli';
import { ctxOf, frozenClock, runWithContext, userActor } from '@ultimat3/core';
import { setDbClient } from '@ultimat3/db';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  reusableDatabase,
  test,
} from '@ultimat3/testing';
import { postlyAuth } from '../auth/login';
import { INVITE_TTL_MS, memberInvite } from './invite-token';
import { sessionMember } from './repo';
import { inviteSeat, joinOrg, leaveOrg } from './seats';

// A template restore is ~0.5 s; its first build (initdb plus every migration) is what this bounds.
const BOOT_MS = 120_000;
const workerDatabase = reusableDatabase(() => migratedDatabase({ root: import.meta.dir }));

const NOW = new Date('2026-12-01T09:00:00.000Z');
const clock = frozenClock(NOW);
const auth = postlyAuth({ adapter: postgresAuthAdapter(), clock });

const ACME = orgId('00000000-0000-4000-8000-00000000f001');
const TINTA = orgId('00000000-0000-4000-8000-00000000f002');
const OWNER_SEAT = '00000000-0000-4000-8000-00000000f011';
const OWNER = '00000000-0000-4000-8000-00000000f012';
const LIN = '00000000-0000-4000-8000-00000000f021';
const MARA = '00000000-0000-4000-8000-00000000f022';

afterAll(() => setDbClient(undefined));
beforeAll(async () => {
  setDbClient(await workerDatabase());
}, BOOT_MS);
beforeEach(async () => {
  setDbClient(await workerDatabase());
  clock.set(NOW);
  // `free` seats three.
  await db.orgs.insert({ id: ACME, slug: 'acme-seats', name: 'Acme', planCode: 'free' });
  await db.orgs.insert({ id: TINTA, slug: 'tinta-seats', name: 'Tinta', planCode: 'free' });
  await db.members.insert({
    id: OWNER_SEAT,
    orgId: ACME,
    userId: OWNER,
    email: 'ada@acme.example',
    name: 'Ada',
    role: 'owner',
    tz: 'Europe/Madrid',
    locale: 'es',
  });
  await account(LIN, 'lin@postly.example');
  await account(MARA, 'mara@postly.example');
}, BOOT_MS);

async function account(id: string, email: string): Promise<void> {
  await auth.adapter.createUser({
    id,
    email,
    passwordHash: null,
    orgId: null,
    roles: [],
    createdAt: NOW,
  });
}

/** `work` as Acme's owner asks for it. */
const asOwner = <T>(work: (acting: Member) => Promise<T>): Promise<T> => {
  const actor = userActor({
    id: OWNER,
    orgId: ACME,
    roles: ['owner'],
    facts: { memberId: OWNER_SEAT },
  });
  const acting = memberOf(actor) ?? expect.unreachable('the owner is a member');
  return runWithContext(ctxOf({ actor }), () => work(acting));
};

const invite = (email = 'lin@postly.example', role: MemberRole = 'author') =>
  asOwner((acting) => inviteSeat(acting, { email, role }));

/** The link `sendInvite` would mail for the address now: a new one ends the one before it. */
const link = async (email = 'lin@postly.example', org = ACME): Promise<string> =>
  (
    await memberInvite.invite(
      auth,
      { send: () => Promise.resolve() },
      { orgId: org, email, locale: 'en' },
    )
  ).token;

const signIn = (userId: string): Promise<IssuedSession> => createSession(auth.sessions, { userId });

/** What the accept page's form does, from a browser signed in as `userId`. */
const accept = async (token: string, userId = LIN, org = ACME) => {
  const { session } = await signIn(userId);
  return runWithContext(ctxOf({ actor: userActor({ id: userId }) }), () =>
    joinOrg(auth, { orgId: org, token, userId, session }),
  );
};

/** Read as the authenticator reads it: before anybody is resolved. */
const seatOf = (userId: string) => runWithContext(ctxOf({}), () => sessionMember(userId));

/** The org an account is in, by both tables that say so. */
const standing = async (userId: string) => ({
  seat: (await seatOf(userId))?.org.id ?? null,
  account: (await auth.adapter.findUserById(userId))?.orgId ?? null,
});
const NOWHERE = { seat: null, account: null };
const IN_ACME = { seat: String(ACME), account: String(ACME) };

const rowsAt = (email: string) => asOwner(() => db.members.where({ orgId: ACME, email }).all());

describe('an invite accepted', () => {
  test('seats an account that is in no org, on the row that was invited', async () => {
    const invited = await invite();
    expect(invited).toMatchObject({
      userId: null,
      active: true,
      tz: 'Europe/Madrid',
      locale: 'es',
    });
    expect(await standing(LIN)).toEqual(NOWHERE);

    const joined = await accept(await link());

    expect(await standing(LIN)).toEqual(IN_ACME);
    expect((await seatOf(LIN))?.member.id).toBe(invited.id);
    // A new session under a new cookie: membership is a privilege change.
    expect(joined?.cookie).toBeString();
    expect(await auth.adapter.listSessions(LIN)).toHaveLength(1);
  });

  test('twice at once is one seat, and neither click is refused', async () => {
    await invite();
    const token = await link();

    const clicks = await Promise.all([accept(token), accept(token)]);

    expect(clicks.filter((joined) => joined === null)).toHaveLength(1);
    expect(await standing(LIN)).toEqual(IN_ACME);
    expect(await rowsAt('lin@postly.example')).toHaveLength(1);
  });

  test('twice at once by one browser sends the click with the ended session back to the page', async () => {
    await invite();
    const token = await link();
    const { session } = await signIn(LIN);
    const click = () =>
      runWithContext(ctxOf({ actor: userActor({ id: LIN }) }), () =>
        joinOrg(auth, { orgId: ACME, token, userId: LIN, session }),
      );

    const [first, second] = await Promise.allSettled([click(), click()]);

    expect(first).toMatchObject({ status: 'fulfilled', value: { cookie: expect.any(String) } });
    // Its session is the one the first click rotated: `/feed` would refuse it.
    expect(second.status === 'rejected' ? second.reason : second.value).toBeUltimateError(
      'X_ORG_INVITE_REFUSED',
    );
    expect(await standing(LIN)).toEqual(IN_ACME);
  });

  test('by a member of this org already changes nothing', async () => {
    await invite();
    await accept(await link());
    const before = await rowsAt('lin@postly.example');

    expect(await accept(await link())).toBeNull();

    expect(await rowsAt('lin@postly.example')).toEqual(before);
  });

  test('clears an org the account was left naming with no seat behind it', async () => {
    await auth.adapter.updateUser(LIN, { orgId: TINTA });
    await invite();
    await accept(await link());
    expect(await standing(LIN)).toEqual(IN_ACME);
  });
});

describe('an invite refused', () => {
  test('for a member of another org: named, moved nowhere, and good once they have left', async () => {
    await invite('mara@postly.example');
    await db.members.insert({
      orgId: TINTA,
      userId: MARA,
      email: 'mara@postly.example',
      name: 'Mara',
    });
    await auth.adapter.updateUser(MARA, { orgId: TINTA });
    const token = await link('mara@postly.example');

    const refused = await accept(token, MARA).catch((error: unknown) => error);

    expect(refused).toBeUltimateError('X_ORG_MEMBER_ELSEWHERE');
    expect(String(refused)).toContain('Tinta');
    expect(await standing(MARA)).toEqual({ seat: String(TINTA), account: String(TINTA) });

    // The refusal spent nothing: gone from Tinta, the same link seats them here.
    await runWithContext(
      ctxOf({ actor: userActor({ id: 'tinta', orgId: TINTA, roles: ['owner'] }) }),
      () =>
        db.members.where({ orgId: TINTA, userId: MARA }).updateAll({ userId: null, active: false }),
    );
    await accept(token, MARA);
    expect(await standing(MARA)).toEqual(IN_ACME);
  });

  test('to an account at another address, and still good for the one it was sent to', async () => {
    await invite();
    const token = await link();
    await expect(accept(token, MARA)).rejects.toBeUltimateError('X_ORG_INVITE_REFUSED');
    expect(await standing(MARA)).toEqual(NOWHERE);

    await accept(token);
    expect(await standing(LIN)).toEqual(IN_ACME);
  });

  test('a week on, with nothing moved', async () => {
    await invite();
    const token = await link();
    clock.advance(INVITE_TTL_MS + 1);
    await expect(accept(token)).rejects.toBeUltimateError('X_ORG_INVITE_REFUSED');
    expect(await standing(LIN)).toEqual(NOWHERE);
  });

  test('when its row is gone: the account, the session and the link are as they were', async () => {
    const invited = await invite();
    const token = await link();
    await asOwner(() => db.members.where({ id: invited.id, orgId: ACME }).deleteAll());

    await expect(accept(token)).rejects.toBeUltimateError('X_ORG_INVITE_REFUSED');

    // Written by the framework before the seat was found missing, and rolled back with it.
    expect(await standing(LIN)).toEqual(NOWHERE);
    await invite();
    await accept(token);
    expect(await standing(LIN)).toEqual(IN_ACME);
  });
});

describe('an invite sent again', () => {
  test('is the same seat, and its first link stops working', async () => {
    const first = await invite();
    const old = await link();
    const again = await invite('  LIN@postly.example ', 'reader');
    const fresh = await link();

    expect(again).toMatchObject({ id: first.id, role: 'reader' });
    expect(await rowsAt('lin@postly.example')).toHaveLength(1);
    await expect(accept(old)).rejects.toBeUltimateError('X_ORG_INVITE_REFUSED');
    await accept(fresh);
    expect(await standing(LIN)).toEqual(IN_ACME);
  });

  test('costs no second seat; a new address on a full plan is refused', async () => {
    await invite();
    await invite('mara@postly.example');
    await invite();
    await expect(invite('late@postly.example')).rejects.toBeUltimateError(
      'X_BILLING_SEATS_EXCEEDED',
    );
  });

  test('to somebody who joined is refused by name', async () => {
    await invite();
    await accept(await link());
    await expect(invite()).rejects.toBeUltimateError('X_ORG_ALREADY_A_MEMBER');
  });
});

describe('a seat taken away', () => {
  const leave = (id: string) => asOwner((acting) => leaveOrg(auth, acting, memberId(id)));

  test('ends every session, frees the seat, and the old link opens nothing', async () => {
    const { id } = await invite();
    const token = await link();
    await accept(token);

    expect(await leave(id)).toMatchObject({ memberRemoved: true, member: { active: false } });

    expect(await standing(LIN)).toEqual(NOWHERE);
    expect(await auth.adapter.listSessions(LIN)).toEqual([]);
    await expect(accept(token)).rejects.toBeUltimateError('X_ORG_INVITE_REFUSED');
    expect(await standing(LIN)).toEqual(NOWHERE);
  });

  test('and given back is the same row, so their posts are theirs again', async () => {
    const { id } = await invite();
    await accept(await link());
    await leave(id);

    expect((await invite()).id).toBe(id);
    await accept(await link());

    expect((await seatOf(LIN))?.member.id).toBe(id);
    expect(await standing(LIN)).toEqual(IN_ACME);
  });

  test('before it was accepted withdraws the invite; asked twice, nothing more happens', async () => {
    const { id } = await invite();
    const token = await link();

    expect(await leave(id)).toMatchObject({ memberRemoved: false });
    expect(await leave(id)).toMatchObject({ memberRemoved: false });

    await expect(accept(token)).rejects.toBeUltimateError('X_ORG_INVITE_REFUSED');
  });

  test('from a member no invite let in ends their sessions too', async () => {
    const seeded = await asOwner(() =>
      db.members.insert({
        orgId: ACME,
        userId: MARA,
        email: 'mara@postly.example',
        name: 'Mara',
      }),
    );
    await signIn(MARA);
    await leave(seeded.id);
    expect(await seatOf(MARA)).toBeNull();
    expect(await auth.adapter.listSessions(MARA)).toEqual([]);
  });

  test('of a member the org does not have is refused by that id, not as a missing org', async () => {
    const refused = await leave(LIN).catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_ORG_NOT_FOUND');
    expect(refused).toMatchObject({
      cause: `organisation "${ACME}" has no member "${LIN}"`,
      fix: expect.stringContaining('orgMembers({'),
    });
  });

  test('is never one’s own, and never a seated owner’s', async () => {
    await expect(leave(OWNER_SEAT)).rejects.toBeUltimateError('X_ORG_SEAT_KEPT');
    const { id } = await invite('lin@postly.example', 'owner');
    await accept(await link());
    await expect(leave(id)).rejects.toBeUltimateError('X_ORG_SEAT_KEPT');
    expect(await standing(LIN)).toEqual(IN_ACME);
  });

  test('while an owner’s invite is open, an owner withdraws it and an admin cannot touch it', async () => {
    const { id } = await invite('lin@postly.example', 'owner');
    const token = await link();
    const asAdmin = <T>(work: (acting: Member) => Promise<T>): Promise<T> =>
      asOwner((owner) => work({ ...owner, memberId: memberId(TINTA), role: 'admin' }));

    await expect(asAdmin((admin) => leaveOrg(auth, admin, memberId(id)))).rejects.toBeUltimateError(
      'X_ORG_SEAT_KEPT',
    );
    // Asking again would write the admin's role over the owner's.
    await expect(
      asAdmin((admin) => inviteSeat(admin, { email: 'lin@postly.example', role: 'reader' })),
    ).rejects.toBeUltimateError('X_ORG_SEAT_KEPT');
    expect(await rowsAt('lin@postly.example')).toMatchObject([{ role: 'owner', active: true }]);

    // A mistyped address must not hold an owner's link for a week.
    expect(await leave(id)).toMatchObject({ memberRemoved: false });
    await expect(accept(token)).rejects.toBeUltimateError('X_ORG_INVITE_REFUSED');
  });
});
