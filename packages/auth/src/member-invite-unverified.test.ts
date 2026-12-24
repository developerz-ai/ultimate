// An invite proves the inbox, not that the account at it is the reader's. One that never verified its
// address and can already be signed in to joins only for somebody signed in to it; every other account
// joins as before, and the refusal says what to do and leaves the link good for it.

import { describe, expect, test } from 'bun:test';
import {
  type Actor,
  agentActor,
  installLogSink,
  userActor,
  withChildContext,
} from '@ultimat3/core';
import { issueApiKey } from './api-keys';
import { defineAuth, login, register } from './auth';
import { caught, FAST_PARAMS } from './auth-fixture';
import { defineMemberInvite } from './member-invite';
import {
  flow,
  freshName,
  inRequest,
  inviteToken,
  mailbox,
  type World,
  world,
} from './member-invite-fixture';
import { hashPassword } from './password';
import { updatePrivileges } from './privileges';
import { createSession } from './session';

/** Each way into an account, added to `ada`, whom nothing else opens. */
const WAYS_IN: Readonly<Record<string, (w: World) => Promise<unknown>>> = {
  'a password': (w) => w.adapter.updateUser('ada', { passwordHash: 'argon2id$set' }),
  'a passkey': (w) =>
    w.adapter.putPasskey({
      id: 'pk-1',
      userId: 'ada',
      publicKey: 'key',
      algorithm: -7,
      signCount: 0,
      transports: [],
      createdAt: w.clock.now(),
      lastUsedAt: null,
    }),
  'a linked provider': (w) =>
    w.adapter.linkAccount({
      id: 'acc-1',
      userId: 'ada',
      provider: 'github',
      providerAccountId: 'gh-1',
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      createdAt: w.clock.now(),
    }),
  'a live session': (w) => createSession(w.auth.sessions, { userId: 'ada' }),
  'an api key': (w) =>
    w.adapter.putApiKey(
      issueApiKey({ env: 'live', scopes: ['a:read'], userId: 'ada', clock: w.clock }).record,
    ),
};

/** A request nobody signed in to: what the mailed link opens on a new device. */
const signedOut = <T>(fn: () => T): T => inRequest(fn);

describe('defineMemberInvite — accept with no session on an account that never verified', () => {
  for (const [way, open] of Object.entries(WAYS_IN)) {
    test(`one that ${way} opens is refused, and joins from its own session with the same link`, async () => {
      const w = await world([['ada', null]]);
      const f = flow();
      const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
      await open(w);
      const accept = { orgId: 'org-x', userId: 'ada', token, roles: ['editor'] };
      const error = await caught(() => signedOut(() => f.accept(w.auth, accept)));
      expect(error?.code).toBe('X_UNAUTHENTICATED');
      expect(error?.fix).toContain('session');
      // What the person at the page reads: what to do, and that the link still works.
      expect(error?.callerFix).toMatch(/sign in.*reset its password.*still valid/i);
      expect(await w.adapter.findUserById('ada')).toMatchObject({
        orgId: null,
        roles: [],
        emailVerifiedAt: null,
      });
      const { session } = await createSession(w.auth.sessions, { userId: 'ada' });
      const { user } = await f.accept(w.auth, { ...accept, session });
      expect(user).toMatchObject({ orgId: 'org-x', roles: ['editor'] });
      expect(user.emailVerifiedAt).not.toBeNull();
    });
  }

  test('a session of somebody else is not one on the account', async () => {
    const w = await world([
      ['ada', null],
      ['bob', null],
    ]);
    const f = flow();
    const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
    await w.adapter.updateUser('ada', { passwordHash: 'argon2id$set' });
    const { session } = await createSession(w.auth.sessions, { userId: 'bob' });
    const error = await caught(() =>
      signedOut(() => f.accept(w.auth, { orgId: 'org-x', userId: 'ada', token, session })),
    );
    expect(error?.code).toBe('X_UNAUTHENTICATED');
    expect((await w.adapter.findUserById('ada'))?.orgId).toBeNull();
  });

  test('a request authenticated as the account needs no session; an agent of its owner is not it', async () => {
    const w = await world([['ada', null]]);
    const f = flow();
    const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
    await w.adapter.updateUser('ada', { passwordHash: 'argon2id$set' });
    const as = (actor: Actor) =>
      inRequest(() => f.accept(w.auth, { orgId: 'org-x', userId: 'ada', token }), actor);
    const agent = await caught(() => as(agentActor({ id: 'ada' })));
    expect(agent?.code).toBe('X_UNAUTHENTICATED');
    expect((await as(userActor({ id: 'ada' }))).user.orgId).toBe('org-x');
  });

  test('a scope opened inside the request is still the request', async () => {
    const w = await world([['ada', null]]);
    const f = flow();
    const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
    await w.adapter.updateUser('ada', { passwordHash: 'argon2id$set' });
    const error = await caught(() =>
      signedOut(() =>
        withChildContext({ actor: agentActor({ id: 'tool' }) }, () =>
          withChildContext({ locale: 'fr' }, () =>
            f.accept(w.auth, { orgId: 'org-x', userId: 'ada', token }),
          ),
        ),
      ),
    );
    expect(error?.code).toBe('X_UNAUTHENTICATED');
  });

  test('outside a request a seed or a script still joins it, and is told', async () => {
    const w = await world([['ada', null]]);
    const f = flow();
    const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
    await w.adapter.updateUser('ada', { passwordHash: 'argon2id$set' });
    const lines: string[] = [];
    const restore = installLogSink((line) => lines.push(line));
    try {
      const { user } = await f.accept(w.auth, { orgId: 'org-x', userId: 'ada', token });
      expect(user.orgId).toBe('org-x');
    } finally {
      restore();
    }
    const said = lines.filter((line) => line.includes('accepted_without_session'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('withChildContext({ actor: userActor({ id: userId }) }');
  });

  test('what has ended opens nothing: an expired session and a revoked key do not refuse', async () => {
    const w = await world([['ada', null]]);
    const f = defineMemberInvite({
      name: freshName('member-invite-test'),
      template: 'auth.member-invite',
      ttlMs: 10 * 365 * 24 * 60 * 60 * 1000,
    });
    const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
    await createSession(w.auth.sessions, { userId: 'ada' });
    const { record } = issueApiKey({ env: 'live', scopes: [], userId: 'ada', clock: w.clock });
    await w.adapter.putApiKey(record);
    await w.adapter.revokeApiKey(record.id, w.clock.now());
    w.clock.advance(w.auth.sessions.policy.absoluteTtlMs);
    const { user } = await signedOut(() =>
      f.accept(w.auth, { orgId: 'org-x', userId: 'ada', token }),
    );
    expect(user.orgId).toBe('org-x');
  });

  test('a verified account, and one already in the org, are asked for no session', async () => {
    const w = await world([
      ['ada', null],
      ['bob', 'org-x'],
    ]);
    const f = flow();
    await w.adapter.updateUser('ada', {
      passwordHash: 'argon2id$set',
      emailVerifiedAt: w.clock.now(),
    });
    await w.adapter.updateUser('bob', { passwordHash: 'argon2id$set' });
    for (const id of ['ada', 'bob']) {
      const token = await inviteToken(w, f, 'org-x', `${id}@corp.test`);
      const { user } = await signedOut(() =>
        f.accept(w.auth, { orgId: 'org-x', userId: id, token }),
      );
      expect(user.orgId).toBe('org-x');
    }
    // Nothing was granted to a member who was one already, their address included.
    expect((await w.adapter.findUserById('bob'))?.emailVerifiedAt).toBeNull();
  });

  test('somebody who cannot sign in resets the password, signs in and joins', async () => {
    const w = await world();
    const auth = defineAuth({
      adapter: w.adapter,
      clock: w.clock,
      password: { params: FAST_PARAMS },
    });
    const f = flow();
    const email = 'ada@corp.test';
    const { id } = await register(auth, { email, password: 'chosen by who knows whom' });
    const { token } = await f.invite(auth, mailbox().mail, {
      orgId: 'org-x',
      email,
      locale: 'en',
    });
    const accept = { orgId: 'org-x', userId: id, token };
    expect((await caught(() => signedOut(() => f.accept(auth, accept))))?.code).toBe(
      'X_UNAUTHENTICATED',
    );

    const password = 'chosen by the person at the address';
    await updatePrivileges(auth, id, { passwordHash: await hashPassword(password, FAST_PARAMS) });
    const { session } = await login(auth, { email, password });
    expect((await f.accept(auth, { ...accept, session })).user.orgId).toBe('org-x');
  });
});
