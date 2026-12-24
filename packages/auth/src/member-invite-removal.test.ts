// What a person held in an org ends with their membership, over both adapter shapes: one that removes a
// member in one step, one written before that member of the seam. On a real server and two connections:
// `org-membership.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { AuthAdapter } from './adapter';
import { issueApiKey, verifyApiKey } from './api-keys';
import { defineAuth } from './auth';
import { adapterWith, caught } from './auth-fixture';
import { flow, inviteToken, world } from './member-invite-fixture';
import { signInWithOAuth } from './oauth-login';
import { profile, tokens } from './oauth-login-fixture';
import { createSession } from './session';

const HELD = { roles: ['owner'], permissions: ['billing:refund'], scopes: ['export:all'] };
const NOTHING = { roles: [], permissions: [], scopes: [] };

const SHAPES: readonly (readonly [string, (adapter: AuthAdapter) => AuthAdapter])[] = [
  ['an adapter that removes a member in one step', (adapter) => adapter],
  [
    'an adapter written before that',
    (adapter) => adapterWith(adapter, { removeFromOrg: undefined }),
  ],
];

describe.each(SHAPES)('a member taken out of an org, on %s', (_name, shape) => {
  /** Ada, who joined `org-x` by an invite and then held one of everything there. */
  const joined = async () => {
    const w = await world([['ada', null]]);
    const auth = defineAuth({ adapter: shape(w.adapter), clock: w.clock });
    const invites = flow();
    const token = await inviteToken(w, invites, 'org-x', 'ada@corp.test');
    await invites.accept(auth, { orgId: 'org-x', userId: 'ada', token });
    await w.adapter.updateUser('ada', HELD);
    const key = async (of: { userId?: string; orgId?: string }) => {
      const issued = issueApiKey({ env: 'prod', scopes: ['a:b'], clock: w.clock, ...of });
      await w.adapter.putApiKey(issued.record);
      return async (): Promise<boolean> =>
        (await caught(() => verifyApiKey(w.adapter, issued.plaintext, w.clock))) === undefined;
    };
    const revoke = () =>
      invites.revoke(auth, { orgId: 'org-x', email: 'ada@corp.test', reason: 'left' });
    return { ...w, auth, invites, key, revoke };
  };

  test('nothing held there is left, and their keys for an org end; every other key works', async () => {
    const { adapter, auth, key, revoke } = await joined();
    const theirs = await key({ userId: 'ada', orgId: 'org-x' });
    // Of an org they were in before: refused while they were in this one, and nothing would refuse it
    // from an account in none.
    const earlier = await key({ userId: 'ada', orgId: 'org-y' });
    const others = [await key({ userId: 'ada' }), await key({ orgId: 'org-x' })];
    expect([await theirs(), await earlier()]).toEqual([true, false]);
    await createSession(auth.sessions, { userId: 'ada' });
    expect(await revoke()).toEqual({ memberRemoved: true, sessionsRevoked: 1 });
    expect(await adapter.findUserById('ada')).toMatchObject({ orgId: null, ...NOTHING });
    for (const opens of others) expect(await opens()).toBe(true);
    // With a role that names no org, or on return: revoked, not merely refused while they were away.
    for (const orgId of [null, 'org-x', 'org-y']) {
      await adapter.updateUser('ada', { orgId, ...HELD });
      expect([await theirs(), await earlier()]).toEqual([false, false]);
    }
  });

  test('a sign-in that answers no org ends the keys of the one it left, whatever role it names', async () => {
    const { adapter, auth, key } = await joined();
    const theirs = await key({ userId: 'ada', orgId: 'org-x' });
    const orgs = await key({ orgId: 'org-x' });
    const sso = defineAuth({ adapter: auth.adapter, clock: auth.clock, providers: ['github'] });
    const { actor } = await signInWithOAuth(sso, {
      profile: profile({ email: 'ada@corp.test' }),
      tokens: tokens(),
      grants: { orgId: null, roles: ['owner'] },
    });
    expect(actor).toMatchObject({ ...NOTHING, roles: ['owner'] });
    expect(await adapter.findUserById('ada')).toMatchObject({
      orgId: null,
      ...NOTHING,
      roles: ['owner'],
    });
    expect([await theirs(), await orgs()]).toEqual([false, true]);
  });

  test('a person who moves on while the removal is half way stays where they went', async () => {
    const { adapter, clock, invites, key } = await joined();
    const theirs = await key({ userId: 'ada', orgId: 'org-x' });
    let moved = false;
    const move = async (): Promise<void> => {
      if (moved) return;
      moved = true;
      await adapter.updateUser('ada', { orgId: 'org-y', roles: ['member'] });
    };
    // As the write is sent, after whatever was read to decide it.
    const before = (member: 'updateUser' | 'removeFromOrg') => {
      const call = Reflect.get(shape(adapter), member) as unknown;
      if (typeof call !== 'function') return {};
      return {
        [member]: async (...args: unknown[]) => {
          await move();
          return await Reflect.apply(call, adapter, args);
        },
      };
    };
    const raced = adapterWith(shape(adapter), {
      ...before('updateUser'),
      ...before('removeFromOrg'),
    });
    const revoked = await invites.revoke(defineAuth({ adapter: raced, clock }), {
      orgId: 'org-x',
      email: 'ada@corp.test',
      reason: 'left',
    });
    expect(moved).toBe(true);
    expect(revoked).toEqual({ memberRemoved: false, sessionsRevoked: 0 });
    expect(await adapter.findUserById('ada')).toMatchObject({ orgId: 'org-y', roles: ['member'] });
    await adapter.updateUser('ada', { orgId: 'org-x' });
    expect(await theirs()).toBe(false);
  });

  test('somebody who moved on since keeps what they have, and loses the key of the org they left', async () => {
    const { adapter, auth, key, revoke } = await joined();
    const theirs = await key({ userId: 'ada', orgId: 'org-x' });
    await adapter.updateUser('ada', { orgId: 'org-y' });
    await createSession(auth.sessions, { userId: 'ada' });
    expect(await revoke()).toEqual({ memberRemoved: false, sessionsRevoked: 0 });
    expect(await adapter.findUserById('ada')).toMatchObject({ orgId: 'org-y', ...HELD });
    expect(await adapter.listSessions('ada')).toHaveLength(1);
    await adapter.updateUser('ada', { orgId: 'org-x' });
    expect(await theirs()).toBe(false);
  });
});

test('an accepted invite grants what it names and nothing held before it, scopes included', async () => {
  const w = await world([['ada', null]]);
  await w.adapter.updateUser('ada', HELD);
  const invites = flow();
  const token = await inviteToken(w, invites, 'org-x', 'ada@corp.test');
  const { user } = await invites.accept(w.auth, {
    orgId: 'org-x',
    userId: 'ada',
    token,
    roles: ['member'],
  });
  expect(user).toMatchObject({ orgId: 'org-x', ...NOTHING, roles: ['member'] });
});

test('an adapter that loses the removal is a failed write, never a removal reported', async () => {
  const w = await world([['ada', null]]);
  const invites = flow();
  const token = await inviteToken(w, invites, 'org-x', 'ada@corp.test');
  await invites.accept(w.auth, { orgId: 'org-x', userId: 'ada', token });
  const adapter = adapterWith(w.adapter, {
    removeFromOrg: undefined,
    updateUser: async () => null,
  });
  const refused = await caught(() =>
    invites.revoke(defineAuth({ adapter, clock: w.clock }), {
      orgId: 'org-x',
      email: 'ada@corp.test',
      reason: 'left',
    }),
  );
  expect(refused?.code).toBe('X_AUTH_WRITE_FAILED');
});
