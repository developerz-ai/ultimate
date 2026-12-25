// Leaving an org, on a real server and two connections: the member's own keys of it end in the statement
// that ends the membership, whoever is half way through using, issuing or moving meanwhile.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type PostgresClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { apiKeyResolver } from './api-key-resolver';
import { directGrants, issueApiKey } from './api-keys';
import { type Auth, defineAuth } from './auth';
import { adapterWith } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  gate,
  heldBefore,
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  refusal,
  rollBack,
  untilBlocked,
} from './live-database-fixture';
import type { MemberInviteFlow } from './member-invite';
import { flow, mailbox } from './member-invite-fixture';
import { signInWithOAuth } from './oauth-login';
import { profile, tokens } from './oauth-login-fixture';
import { updatePrivileges } from './privileges';
import { createSession } from './session';

const SCOPES = ['post:read', 'post:write'];
const REASON = 'left the company';

describe.skipIf(LIVE_URL === '')('live · leaving an org ends the keys held in it', () => {
  let db: LiveDatabase;
  let removing: PostgresClient;
  let adapter: AuthAdapter;
  let auth: Auth;
  let invites: MemberInviteFlow;
  let id: string;
  let email: string;
  let acme: string;
  let own: string;

  beforeAll(async () => {
    db = await liveDatabase('org_membership');
    removing = db.connect('removal');
    adapter = postgresAuthAdapter(db.connect('requests'));
    auth = defineAuth({ adapter, providers: ['github'] });
    invites = flow();
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });

  /** A member of `acme`, who joined it by an invite and may do what a member's role does. */
  beforeEach(async () => {
    [id, acme, own] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    email = `${id}@corp.test`;
    const row = { id, email, passwordHash: null, orgId: null, roles: [], createdAt: new Date() };
    await adapter.createUser(row);
    const { token } = await invites.invite(auth, mailbox().mail, {
      orgId: acme,
      email,
      locale: 'en',
    });
    await invites.accept(auth, { orgId: acme, token, userId: id, roles: ['member'] });
  });

  const issue = async (over: { userId?: string; orgId?: string }): Promise<string> => {
    const { plaintext, record } = issueApiKey({ env: 'prod', scopes: SCOPES, ...over });
    await adapter.putApiKey(record);
    return plaintext;
  };
  /** The README's recipe for an app whose users hold roles. */
  const resolve = apiKeyResolver(() => adapter, {
    grantsOf: (owner) => [...directGrants(owner), ...(owner.roles.length > 0 ? SCOPES : [])],
  });
  const reach = async (key: string): Promise<string> => {
    const caller = await resolve(key);
    return caller === null ? 'refused' : `${caller.actor.orgId} [${[...caller.scopes]}]`;
  };
  const revokeOn = (on: AuthAdapter) =>
    invites.revoke(defineAuth({ adapter: on }), { orgId: acme, email, reason: REASON });

  test('the key is refused after the removal, and stays so once they own an org of their own', async () => {
    const [theirs, personal, orgs] = [
      await issue({ userId: id, orgId: acme }),
      await issue({ userId: id }),
      await issue({ orgId: acme }),
    ];
    expect(await reach(theirs)).toBe(`${acme} [${SCOPES}]`);
    expect((await revokeOn(adapter)).memberRemoved).toBe(true);
    expect(await reach(theirs)).toBe('refused');

    await updatePrivileges(auth, id, { orgId: own, roles: ['owner'] });
    expect(await reach(theirs)).toBe('refused');
    // What acme issued to nobody, and what is theirs in no org, are neither of them this membership's.
    expect(await reach(orgs)).toBe(`${acme} [${SCOPES}]`);
    expect(await reach(personal)).toBe(`undefined [${SCOPES}]`);
  });

  test('a key of an org its owner was moved out of any other way is refused, and works on return', async () => {
    const key = await issue({ userId: id, orgId: acme });
    await updatePrivileges(auth, id, { orgId: own, roles: ['owner'] });
    expect(await reach(key)).toBe('refused');
    await updatePrivileges(auth, id, { orgId: acme, roles: ['member'] });
    expect(await reach(key)).toBe(`${acme} [${SCOPES}]`);
  });

  test('membership and key end together: a removal that rolls back ends neither', async () => {
    const key = await issue({ userId: id, orgId: acme });
    // Used once already: the stamp of a first use is a write, and would wait for the removal below.
    expect(await reach(key)).toBe(`${acme} [${SCOPES}]`);
    for (const fails of [true, false]) {
      const done = gate();
      const removed = gate();
      const open = withTransaction(
        async (tx) => {
          await revokeOn(postgresAuthAdapter(tx));
          removed.open();
          await done.opened;
          if (fails) throw rollBack();
        },
        { client: removing },
      ).catch(() => undefined);
      await removed.opened;
      // Half way: nobody else sees either of the two yet.
      expect(await reach(key)).toBe(`${acme} [${SCOPES}]`);
      done.open();
      await open;
      expect((await adapter.findUserById(id))?.orgId).toBe(fails ? acme : null);
      expect(await reach(key)).toBe(fails ? `${acme} [${SCOPES}]` : 'refused');
    }
  });

  test('a key a request was half way through storing carries what a later role gives, no more', async () => {
    const { plaintext, record } = issueApiKey({
      env: 'prod',
      scopes: SCOPES,
      userId: id,
      orgId: acme,
    });
    await revokeOn(postgresAuthAdapter(removing));
    await adapter.putApiKey(record);
    expect(await reach(plaintext)).toBe(`${acme} []`);
    // The limit `wiki/Auth.md` states, and what closes it: a role given while in no org reaches the key,
    // unless the app says that everybody's one org is on the row.
    await updatePrivileges(auth, id, { roles: ['member'] });
    expect(await reach(plaintext)).toBe(`${acme} [${SCOPES}]`);
    const onTheRow = apiKeyResolver(() => adapter, {
      memberOf: (owner, orgId) => owner.orgId === orgId,
    });
    expect(await onTheRow(plaintext)).toBeNull();
    await updatePrivileges(auth, id, { orgId: own, roles: ['owner'] });
    expect(await reach(plaintext)).toBe('refused');
  });

  test('a removal that waited for a move leaves the person where they went', async () => {
    const key = await issue({ userId: id, orgId: acme });
    const done = gate();
    const moved = gate();
    const open = withTransaction(
      async (tx) => {
        await postgresAuthAdapter(tx).updateUser(id, { orgId: own, roles: ['owner'] });
        moved.open();
        await done.opened;
      },
      { client: removing },
    );
    await moved.opened;
    const { session } = await createSession(auth.sessions, { userId: id });
    const revoked = revokeOn(adapter);
    expect(await untilBlocked(removing, 'requests')).toBe(true);
    done.open();
    await open;
    expect(await revoked).toEqual({ memberRemoved: false, sessionsRevoked: 0 });
    const user = await adapter.findUserById(id);
    expect([user?.orgId, user?.roles]).toEqual([own, ['owner']]);
    expect((await adapter.listSessions(id)).map((each) => each.id)).toEqual([session.id]);
    expect(await reach(key)).toBe('refused');
  });

  test('a role gained elsewhere while a sign-in was half way does not come along', async () => {
    // In no org as the sign-in reads the row, so there is nothing to clear; the owner of one by the
    // time it writes.
    await revokeOn(adapter);
    await adapter.updateUser(id, { emailVerifiedAt: new Date() });
    const held = heldBefore(adapter, 'updateUser');
    const signedIn = signInWithOAuth(defineAuth({ adapter: held.adapter, providers: ['github'] }), {
      profile: profile({ providerAccountId: id, email }),
      tokens: tokens(),
      grants: { orgId: own },
    });
    await held.arrived;
    const { token } = await invites.invite(auth, mailbox().mail, {
      orgId: acme,
      email,
      locale: 'en',
    });
    const join = { orgId: acme, token, userId: id, roles: ['owner'] };
    await invites.accept(defineAuth({ adapter: postgresAuthAdapter(removing) }), join);
    held.release();
    expect((await signedIn).actor).toMatchObject({ orgId: own, roles: [] });
    expect(await adapter.findUserById(id)).toMatchObject({ orgId: own, roles: [] });
  });

  /** An account in no org with an invite to each of two, and the sign-in in between. */
  const invited = async (): Promise<(orgId: string, on?: AuthAdapter) => Promise<unknown>> => {
    await revokeOn(adapter);
    await adapter.updateUser(id, { emailVerifiedAt: new Date() });
    const links = new Map<string, string>();
    for (const orgId of [acme, own]) {
      const link = await invites.invite(auth, mailbox().mail, { orgId, email, locale: 'en' });
      links.set(orgId, link.token);
    }
    return (orgId, on = adapter) =>
      invites.accept(defineAuth({ adapter: on }), {
        orgId,
        token: links.get(orgId) ?? '',
        userId: id,
        roles: [orgId === acme ? 'acme-member' : 'own-owner'],
      });
  };

  test('of two invites accepted at once one joins, and the other is told so', async () => {
    const accept = await invited();
    const held = heldBefore(adapter, 'updateUser');
    const late = refusal(accept(acme, held.adapter));
    await held.arrived;
    await accept(own, postgresAuthAdapter(removing));
    held.release();
    expect(await late).toBe('X_FORBIDDEN');
    expect(await adapter.findUserById(id)).toMatchObject({ orgId: own, roles: ['own-owner'] });
    // It joined nothing, so withdrawing it takes nothing back, also once the app has moved them there.
    await adapter.updateUser(id, { orgId: acme });
    expect(await revokeOn(adapter)).toEqual({ memberRemoved: false, sessionsRevoked: 0 });
    // Ten at once, no order chosen: one membership, one answer that says so.
    for (let round = 0; round < 10; round += 1) {
      await adapter.updateUser(id, { orgId: null });
      const again = await invited();
      const answers = await Promise.all([
        refusal(again(acme)),
        refusal(again(own, postgresAuthAdapter(removing))),
      ]);
      expect(answers.filter((code) => code === null)).toHaveLength(1);
      const joined = (await adapter.findUserById(id))?.orgId ?? null;
      expect(joined).toBe(answers[0] === null ? acme : own);
    }
  });

  test('an invite accepted while a sign-in joined another org leaves that membership as it is', async () => {
    const accept = await invited();
    const held = heldBefore(adapter, 'updateUser');
    const late = refusal(accept(acme, held.adapter));
    await held.arrived;
    await signInWithOAuth(auth, {
      profile: profile({ providerAccountId: id, email }),
      tokens: tokens(),
      grants: { orgId: own, roles: ['from-sso'] },
    });
    held.release();
    expect(await late).toBe('X_FORBIDDEN');
    expect(await adapter.findUserById(id)).toMatchObject({ orgId: own, roles: ['from-sso'] });
  });

  test('of two links to one org accepted at once one joins, and withdrawing the invite takes that back', async () => {
    const held = heldBefore(adapter, 'updateUser');
    const late = refusal((await invited())(acme, held.adapter));
    await held.arrived;
    // Sent again while the first is under way, and opened too.
    expect(await refusal((await invited())(acme))).toBeNull();
    held.release();
    expect(await late).toBeNull();
    expect((await adapter.findUserById(id))?.orgId).toBe(acme);
    expect(await revokeOn(adapter)).toMatchObject({ memberRemoved: true });
    expect(await adapter.findUserById(id)).toMatchObject({ orgId: null, roles: [] });
  });

  test('an invite accepted while a sign-in joined that very org grants nothing, and withdrawing it removes them', async () => {
    const accept = await invited();
    const held = heldBefore(adapter, 'updateUser');
    const late = refusal(accept(acme, held.adapter));
    await held.arrived;
    await signInWithOAuth(auth, {
      profile: profile({ providerAccountId: id, email }),
      tokens: tokens(),
      grants: { orgId: acme, roles: ['from-sso'] },
    });
    held.release();
    expect(await late).toBeNull();
    const member = { orgId: acme, roles: ['from-sso'] };
    expect(await adapter.findUserById(id)).toMatchObject(member);
    // Nobody can tell this accept's mark from the one a second link left. Whoever withdraws an invite
    // that was accepted means the person to be out, and a sign-in that names the org puts them back.
    expect(await revokeOn(adapter)).toMatchObject({ memberRemoved: true });
    expect((await adapter.findUserById(id))?.orgId).toBeNull();
  });

  test('a sign-in out of an org ends its keys with it, wherever it stops', async () => {
    const [here, orgs] = [await issue({ userId: id, orgId: acme }), await issue({ orgId: acme })];
    await adapter.updateUser(id, { emailVerifiedAt: new Date() });
    const leave = (on: AuthAdapter) =>
      signInWithOAuth(defineAuth({ adapter: on, providers: ['github'] }), {
        profile: profile({ providerAccountId: id, email }),
        tokens: tokens(),
        grants: { orgId: null, roles: ['owner'] },
      });
    // A process that ends between the statements: in no org, with no role and no key.
    const stopped = adapterWith(adapter, { updateUser: () => Promise.reject(rollBack()) });
    expect(await refusal(leave(stopped))).toBe('X_AUTH_WRITE_FAILED');
    expect(await adapter.findUserById(id)).toMatchObject({ orgId: null, roles: [] });
    expect(await reach(here)).toBe('refused');
    await leave(adapter);
    expect(await adapter.findUserById(id)).toMatchObject({ orgId: null, roles: ['owner'] });
    expect(await reach(here)).toBe('refused');
    expect(await reach(orgs)).toBe(`${acme} [${SCOPES}]`);
  });

  test('moved by a sign-in and then removed there: no key of the first org is left either', async () => {
    const first = await issue({ userId: id, orgId: acme });
    await adapter.updateUser(id, { emailVerifiedAt: new Date() });
    await signInWithOAuth(auth, {
      profile: profile({ providerAccountId: id, email }),
      tokens: tokens(),
      grants: { orgId: own, roles: ['member'] },
    });
    expect(await reach(first)).toBe('refused');
    expect(await adapter.removeFromOrg?.(id, own, new Date())).toBe(true);
    await updatePrivileges(auth, id, { roles: ['member'] });
    expect(await reach(first)).toBe('refused');
  });

  test('two sign-ins at once that move a person both leave the old org behind', async () => {
    await adapter.updateUser(id, { permissions: ['billing:refund'], emailVerifiedAt: new Date() });
    const signIn = () =>
      signInWithOAuth(auth, {
        profile: profile({ providerAccountId: id, email }),
        tokens: tokens(),
        grants: { orgId: own },
      });
    for (const { actor } of await Promise.all([signIn(), signIn()])) {
      expect(actor).toMatchObject({ orgId: own, roles: [], permissions: [], scopes: [] });
    }
  });
});
