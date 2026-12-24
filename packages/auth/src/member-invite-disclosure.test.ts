// Somebody without the mailed link learns nothing about an account from `accept`: whatever state it is
// in, the answer is the one an account that does not exist gets, word for word, and the store is asked
// the same things for it. Somebody holding the link is still told what to do, and it still works.

import { describe, expect, test } from 'bun:test';
import { type Auth, defineAuth } from './auth';
import { caught } from './auth-fixture';
import type { MemberInviteFlow } from './member-invite';
import { flow, inRequest, inviteToken, TTL, type World, world } from './member-invite-fixture';
import type { MemoryAuthAdapter } from './memory-adapter';

const JUNK = 'x'.repeat(43);

/** Every state of the account at the address that `accept` tells apart, and what a holder is told. */
const STATES: Readonly<Record<string, (w: World) => Promise<unknown>>> = {
  'cannot be signed in to': async () => undefined,
  'verified its address': (w) =>
    w.adapter.updateUser('ada', { emailVerifiedAt: w.clock.now(), passwordHash: 'argon2id$set' }),
  'never verified it and has a password': (w) =>
    w.adapter.updateUser('ada', { passwordHash: 'argon2id$set' }),
  'was made by an issuer that proves no address': (w) =>
    w.adapter.linkAccount({
      id: 'acc-1',
      userId: 'ada',
      provider: 'corp',
      providerAccountId: 'sub-1',
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      createdAt: w.clock.now(),
      unprovenEmail: 'ada@corp.test',
    }),
  'is a member of another tenant': (w) => w.adapter.updateUser('ada', { orgId: 'org-y' }),
  'is a member already': (w) => w.adapter.updateUser('ada', { orgId: 'org-x' }),
  'is disabled': (w) => w.adapter.updateUser('ada', { disabledAt: w.clock.now() }),
};

/** `adapter` with some members replaced (`undefined` removes one), every other its own. */
const withMembers = (
  adapter: MemoryAuthAdapter,
  members: Readonly<Record<string, unknown>>,
  asked: (member: string) => void = () => {},
): MemoryAuthAdapter =>
  new Proxy(adapter, {
    get(target, property) {
      if (typeof property === 'string' && property in members) return members[property];
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: readonly unknown[]): unknown => {
        asked(String(property));
        return Reflect.apply(value, target, args);
      };
    },
  });

const accept = (f: MemberInviteFlow, auth: Auth, userId: string, token: string) =>
  inRequest(() => f.accept(auth, { orgId: 'org-x', userId, token }));

describe('defineMemberInvite — what an answer gives away', () => {
  for (const [state, put] of Object.entries(STATES)) {
    test(`an account that ${state} is answered like no account at all`, async () => {
      const w = await world([['ada', null]]);
      const f = flow();
      const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
      await put(w);
      const answer = async (userId: string, presented: string) => {
        const asked: string[] = [];
        const auth = defineAuth({
          adapter: withMembers(w.adapter, {}, (member) => asked.push(member)),
          clock: w.clock,
        });
        const error = await caught(() => accept(f, auth, userId, presented));
        const { code, cause, fix, callerFix } = error ?? expect.unreachable('it was accepted');
        return { code, cause, fix, callerFix, asked };
      };
      const nobody = await answer('nobody', JUNK);
      expect(nobody.code).toBe('X_UNAUTHENTICATED');
      expect(await answer('ada', JUNK)).toEqual(nobody);
      // The link itself, once it has expired, is no better than one made up.
      w.clock.advance(TTL);
      const { asked: _, ...told } = nobody;
      expect(await answer('ada', token)).toMatchObject(told);
    });
  }

  test('a guess spends nothing: the link still works after it', async () => {
    const w = await world([['ada', null]]);
    const f = flow();
    const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
    await caught(() => accept(f, w.auth, 'ada', JUNK));
    expect((await accept(f, w.auth, 'ada', token)).user.orgId).toBe('org-x');
  });
});

describe('defineMemberInvite — an adapter written before `findVerification`', () => {
  test('without it, invites join, and a refusal still leaves the link good', async () => {
    const w = await world([
      ['ada', null],
      ['bob', 'org-y'],
    ]);
    const f = flow();
    const auth = defineAuth({
      adapter: withMembers(w.adapter, { findVerification: undefined }),
      clock: w.clock,
    });
    const token = await inviteToken(w, f, 'org-x', 'ada@corp.test');
    expect((await accept(f, auth, 'ada', token)).user.orgId).toBe('org-x');

    const moved = await inviteToken(w, f, 'org-x', 'bob@corp.test');
    expect((await caught(() => accept(f, auth, 'bob', moved)))?.code).toBe('X_FORBIDDEN');
    await w.adapter.updateUser('bob', { orgId: null });
    expect((await accept(f, auth, 'bob', moved)).user.orgId).toBe('org-x');
  });

  test('one that wraps ours and keeps the links elsewhere still redeems them', async () => {
    const [w, links] = [await world([['ada', null]]), await world()];
    const f = flow();
    const auth = defineAuth({
      adapter: withMembers(w.adapter, {
        putVerification: links.adapter.putVerification.bind(links.adapter),
        takeVerification: links.adapter.takeVerification.bind(links.adapter),
      }),
      clock: w.clock,
    });
    const token = await inviteToken({ ...w, auth }, f, 'org-x', 'ada@corp.test');
    expect((await accept(f, auth, 'ada', token)).user.orgId).toBe('org-x');
  });

  test('that one spends the link before it can refuse, and never says the link is still valid', async () => {
    const [w, links] = [await world([['ada', null]]), await world()];
    const f = flow();
    const auth = defineAuth({
      adapter: withMembers(w.adapter, {
        putVerification: links.adapter.putVerification.bind(links.adapter),
        takeVerification: links.adapter.takeVerification.bind(links.adapter),
      }),
      clock: w.clock,
    });
    const token = await inviteToken({ ...w, auth }, f, 'org-x', 'ada@corp.test');
    await w.adapter.updateUser('ada', { passwordHash: 'argon2id$set' });
    const refused = await caught(() => accept(f, auth, 'ada', token));
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
    expect(refused?.callerFix).toContain('ask for a new invite');
    expect(refused?.fix).toContain('findVerification');
    await w.adapter.updateUser('ada', { passwordHash: null });
    expect((await caught(() => accept(f, auth, 'ada', token)))?.cause).toContain('already used');
  });
});
