/**
 * live — the seat rules with two pods at once, on a real Postgres: the embedded database runs one
 * transaction after the other, so only here can an invite, its acceptance and a removal overlap.
 */

import type { Actor as Member } from '@postly/core';
import { db } from '@postly/db';
import { type MemberRole, memberId, orgId, type PlanCode } from '@postly/domain';
import { createSession, postgresAuthAdapter } from '@ultimat3/auth';
import { runMigrations } from '@ultimat3/cli';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import { type PostgresClient, postgresClient, raw, setDbClient } from '@ultimat3/db';
import { afterAll, beforeAll, expect, liveTest } from '@ultimat3/testing';
import { postlyAuth } from '../auth/login';
import { memberInvite } from './invite-token';
import { sessionMember } from './repo';
import { inviteSeat, joinOrg, leaveOrg } from './seats';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const NAME = `postly_seats_${crypto.randomUUID().slice(0, 8)}`;
const APP_ROOT = Bun.fileURLToPath(new URL('../../../../', import.meta.url));
const needs = { needs: ['postgres'] } as const;
/** Every round overlaps two transactions; the second starts a millisecond later each time. */
const ROUNDS = 30;

let admin: PostgresClient;
let client: PostgresClient;

beforeAll(async () => {
  if (url === '') return;
  const scratch = Object.assign(new URL(url), { pathname: `/${NAME}` }).href;
  admin = postgresClient({ url });
  await admin.execute(raw(`create database ${NAME}`));
  await runMigrations({ root: APP_ROOT, env: { ...Bun.env, DATABASE_URL: scratch } });
  client = postgresClient({ url: scratch });
  setDbClient(client);
}, 120_000);

afterAll(async () => {
  setDbClient(undefined);
  await client?.close();
  await admin?.execute(raw(`drop database if exists ${NAME} with (force)`));
  await admin?.close();
}, 30_000);

const auth = postlyAuth({ adapter: postgresAuthAdapter() });

/** An org of its own per round, and what its owner does in it. */
async function newOrg(planCode: PlanCode) {
  const id = orgId(crypto.randomUUID());
  const seat = crypto.randomUUID();
  const account = crypto.randomUUID();
  await db.orgs.insert({ id, slug: `org-${id}`, name: 'Acme', planCode });
  await db.members.insert({
    id: seat,
    orgId: id,
    userId: account,
    email: `owner-${id}@acme.example`,
    name: 'Ada',
    role: 'owner',
  });
  const acting: Member = { memberId: memberId(seat), orgId: id, role: 'owner' };
  const actor = userActor({ id: account, orgId: id, roles: ['owner'], facts: { memberId: seat } });
  const asOwner = <T>(work: () => Promise<T>): Promise<T> => runWithContext(ctxOf({ actor }), work);
  return {
    id,
    invite: (email: string, role: MemberRole = 'author') =>
      asOwner(() => inviteSeat(acting, { email, role })),
    remove: (member: string) => asOwner(() => leaveOrg(auth, acting, memberId(member))),
    seats: () => asOwner(() => db.members.where({ orgId: id, active: true }).count()),
  };
}

liveTest(
  'two invites at once never fill more seats than the plan has',
  async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const org = await newOrg('free');
      await org.invite('first@postly.example');
      const both = await Promise.allSettled([
        org.invite('second@postly.example'),
        org.invite('third@postly.example'),
      ]);
      expect(await org.seats()).toBe(3);
      const refused = both.flatMap((one) => (one.status === 'rejected' ? [one.reason] : []));
      expect(refused).toHaveLength(1);
      expect(refused[0]).toBeUltimateError('X_BILLING_SEATS_EXCEEDED');
    }
  },
  needs,
);

liveTest(
  'an invite accepted while it is withdrawn seats nobody, by either table',
  async () => {
    const org = await newOrg('team');
    for (let round = 0; round < ROUNDS; round += 1) {
      const userId = crypto.randomUUID();
      const email = `${userId}@postly.example`;
      await auth.adapter.createUser({
        id: userId,
        email,
        passwordHash: null,
        orgId: null,
        roles: [],
        createdAt: new Date(),
      });
      const invited = await org.invite(email);
      const mail = { send: () => Promise.resolve() };
      const { token } = await memberInvite.invite(auth, mail, {
        orgId: org.id,
        email,
        locale: 'en',
      });
      const { session } = await createSession(auth.sessions, { userId });
      const [accepted] = await Promise.allSettled([
        runWithContext(ctxOf({ actor: userActor({ id: userId }) }), () =>
          joinOrg(auth, { orgId: org.id, token, userId, session }),
        ),
        // Later each round, so that the removal meets every step of the acceptance.
        Bun.sleep(round).then(() => org.remove(invited.id)),
      ]);

      // First the one or first the other, never half of each.
      if (accepted.status === 'rejected') {
        expect(accepted.reason).toBeUltimateError('X_ORG_INVITE_REFUSED');
      }
      expect(await runWithContext(ctxOf({}), () => sessionMember(userId))).toBeNull();
      expect((await auth.adapter.findUserById(userId))?.orgId).toBeNull();
    }
  },
  needs,
);
