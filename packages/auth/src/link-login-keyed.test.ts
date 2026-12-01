// A sign-in purpose keyed by more than the address — a link id and the address — so a second
// link for one inbox never ends a live one. `addressOf` names the address inside the key: the
// inbox the mail goes to and the account the link signs in, one function for both.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { caught } from './auth-fixture';
import { normaliseEmail } from './email';
import { signInWithLink } from './link-login';
import { EMAIL, freshName, SECRET, TTL_MS, verifiedUser, world } from './link-login-fixture';
import { saveTotpSecret } from './mfa-secret';
import { sha256Hex } from './tokens';
import { defineVerificationPurpose } from './verify';

const addressIn = (key: string): string => key.slice(key.indexOf('|') + 1);

const perLink = defineVerificationPurpose({
  name: freshName('link-login-test-per-link'),
  template: 'auth.sign-in-link',
  ttlMs: TTL_MS,
  signIn: true,
  identifier: (raw) => `${raw.slice(0, raw.indexOf('|'))}|${normaliseEmail(addressIn(raw))}`,
  addressOf: addressIn,
});

describe('signInWithLink over a purpose keyed per link', () => {
  test('two live links for one address: each signs in, and the mail went to the address', async () => {
    const w = world();
    const sent: string[] = [];
    const runtime = {
      ...w.runtime,
      mail: { send: async (_t: string, to: string) => void sent.push(to) },
    };
    const userId = await verifiedUser(w);
    const first = await perLink.issue(runtime, { identifier: `l1|${EMAIL}`, locale: 'en' });
    const second = await perLink.issue(runtime, { identifier: `l2|Ada@Corp.test`, locale: 'en' });
    expect(sent).toEqual([EMAIL, EMAIL]);

    const a = await signInWithLink(w.auth, {
      purpose: perLink.name,
      identifier: `l1|${EMAIL}`,
      token: first.token,
    });
    const b = await signInWithLink(w.auth, {
      purpose: perLink.name,
      identifier: `l2|${EMAIL}`,
      token: second.token,
    });
    expect([a.session.userId, b.session.userId]).toEqual([userId, userId]);
  });

  test('with TOTP on, the same link answers the challenge and writes no session', async () => {
    const w = world();
    const userId = await verifiedUser(w);
    await saveTotpSecret(w.auth, userId, SECRET);
    const { token } = await perLink.issue(w.runtime, { identifier: `l1|${EMAIL}`, locale: 'en' });
    const error = await caught(() =>
      signInWithLink(w.auth, { purpose: perLink.name, identifier: `l1|${EMAIL}`, token }),
    );
    expect(error?.code).toBe('X_MFA_REQUIRED');
    expect(await w.adapter.listSessions(userId)).toHaveLength(0);
  });

  test('an addressOf that answers no address is X_CONFIG_INVALID, and no account is made', async () => {
    const w = world();
    const blank = defineVerificationPurpose({
      name: freshName('link-login-test-blank'),
      template: 'auth.sign-in-link',
      ttlMs: TTL_MS,
      signIn: true,
      identifier: (raw) => raw,
      addressOf: () => '',
    });
    // Issue refuses a blank inbox before it writes, so the row is written as issue would.
    const token = 'keyed-link-token';
    await w.adapter.putVerification({
      id: 'v1',
      purpose: blank.name,
      identifier: 'k',
      // The digest a keyed sign-in purpose writes: the token bound to the inbox (`addressOf`), here none.
      tokenHash: `addr1s:${sha256Hex(`${token}\n`)}`,
      expiresAt: new Date(w.clock.now().getTime() + TTL_MS),
      consumedAt: null,
      createdAt: w.clock.now(),
    });
    let thrown: unknown;
    try {
      await signInWithLink(w.auth, { purpose: blank.name, identifier: 'k', token, signUp: {} });
    } catch (error) {
      thrown = error;
    }
    expect(isUltimateError(thrown) ? thrown.code : undefined).toBe('X_CONFIG_INVALID');
    expect(isUltimateError(thrown) ? thrown.fix : '').toContain('addressOf');
    expect(await w.adapter.findUserByEmail('')).toBeNull();
  });

  test('addressOf beside recipient: explicit is refused at declaration', () => {
    expect(() =>
      defineVerificationPurpose({
        name: freshName('link-login-test-both'),
        template: 'auth.sign-in-link',
        ttlMs: TTL_MS,
        signIn: true,
        identifier: (raw) => raw,
        addressOf: addressIn,
        recipient: 'explicit',
      }),
    ).toThrow(/addressOf and recipient/);
  });

  // A live link from before the purpose took `addressOf` (mailed to an explicit `to`, or keyed
  // differently): its digest is the bare token's, so it proves no address under the new mapping.
  test('a record written without the address binding is refused, and signs nobody in', async () => {
    const w = world();
    const userId = await verifiedUser(w);
    const token = 'link-from-before';
    await w.adapter.putVerification({
      id: 'v-old',
      purpose: perLink.name,
      identifier: `l9|${EMAIL}`,
      tokenHash: sha256Hex(token),
      expiresAt: new Date(w.clock.now().getTime() + TTL_MS),
      consumedAt: null,
      createdAt: w.clock.now(),
    });
    const error = await caught(() =>
      signInWithLink(w.auth, { purpose: perLink.name, identifier: `l9|${EMAIL}`, token }),
    );
    expect(error?.code).toBe('X_UNAUTHENTICATED');
    expect(await w.adapter.listSessions(userId)).toHaveLength(0);
  });

  // The other way round: `addressOf` removed while bound links are live. The plain branch digests
  // whatever string it is handed, and a tagged digest is never one it can produce.
  test('a bound record is refused by a purpose with no addressOf, whatever token string is sent', async () => {
    const w = world();
    const plain = defineVerificationPurpose({
      name: freshName('link-login-test-plain'),
      template: 'auth.sign-in-link',
      ttlMs: TTL_MS,
      signIn: true,
    });
    await verifiedUser(w);
    const token = 'bound-token';
    await w.adapter.putVerification({
      id: 'v-bound',
      purpose: plain.name,
      identifier: EMAIL,
      tokenHash: `addr1:${sha256Hex(`${token}\n${EMAIL}`)}`,
      expiresAt: new Date(w.clock.now().getTime() + TTL_MS),
      consumedAt: null,
      createdAt: w.clock.now(),
    });
    for (const sent of [token, `${token}\n${EMAIL}`]) {
      const error = await caught(() =>
        signInWithLink(w.auth, { purpose: plain.name, identifier: EMAIL, token: sent }),
      );
      expect(error?.code).toBe('X_UNAUTHENTICATED');
    }
  });

  // `signIn` turned on for a keyed purpose with a link live: the address is already in its normal
  // spelling, so the old digest would match. A link mailed for another job is no login credential.
  test('a bound record written before the purpose became a sign-in is refused', async () => {
    const w = world();
    const userId = await verifiedUser(w);
    const token = 'mailed-for-another-job';
    await w.adapter.putVerification({
      id: 'v-not-sign-in',
      purpose: perLink.name,
      identifier: `l7|${EMAIL}`,
      tokenHash: `addr1:${sha256Hex(`${token}\n${EMAIL}`)}`,
      expiresAt: new Date(w.clock.now().getTime() + TTL_MS),
      consumedAt: null,
      createdAt: w.clock.now(),
    });
    const error = await caught(() =>
      signInWithLink(w.auth, { purpose: perLink.name, identifier: `l7|${EMAIL}`, token }),
    );
    expect(error?.code).toBe('X_UNAUTHENTICATED');
    expect(await w.adapter.listSessions(userId)).toHaveLength(0);
  });

  // What issuance writes, not a seeded row: the tag is the separation, so a purpose that is not a
  // sign-in stores `addr1:` and one that is stores `addr1s:`. Both on one token and address, so
  // collapsing the two tags would show here.
  test('issuance tags a sign-in digest apart from a non-sign-in one', async () => {
    const w = world();
    const stored: string[] = [];
    const store = {
      ...w.adapter,
      putVerification: async (row: Parameters<typeof w.adapter.putVerification>[0]) => {
        stored.push(row.tokenHash);
        return w.adapter.putVerification(row);
      },
    };
    const runtime = { ...w.runtime, store };
    const other = defineVerificationPurpose({
      name: freshName('link-login-test-not-sign-in'),
      template: 'auth.change-address',
      ttlMs: TTL_MS,
      identifier: (raw) => `${raw.slice(0, raw.indexOf('|'))}|${normaliseEmail(addressIn(raw))}`,
      addressOf: addressIn,
    });
    await other.issue(runtime, { identifier: `l1|${EMAIL}`, locale: 'en' });
    await perLink.issue(runtime, { identifier: `l1|${EMAIL}`, locale: 'en' });
    expect(stored[0]?.startsWith('addr1:')).toBe(true);
    expect(stored[1]?.startsWith('addr1s:')).toBe(true);
  });

  // A mapping that answers differently per call (a lookup, a clock) must not split the inbox mailed,
  // the digest and the account: each side asks `addressOf` once and uses that one answer.
  test('addressOf is asked once to issue and once to sign in, and a changed answer refuses the link', async () => {
    const w = world();
    const sent: string[] = [];
    const runtime = {
      ...w.runtime,
      mail: { send: async (_t: string, to: string) => void sent.push(to) },
    };
    const userId = await verifiedUser(w);
    let answer = EMAIL;
    let calls = 0;
    const shifting = defineVerificationPurpose({
      name: freshName('link-login-test-shifting'),
      template: 'auth.sign-in-link',
      ttlMs: TTL_MS,
      signIn: true,
      identifier: (raw) => raw,
      addressOf: () => {
        calls += 1;
        return answer;
      },
    });
    const first = await shifting.issue(runtime, { identifier: 'l1', locale: 'en' });
    expect([calls, sent]).toEqual([1, [EMAIL]]);
    const signedIn = await signInWithLink(w.auth, {
      purpose: shifting.name,
      identifier: 'l1',
      token: first.token,
    });
    expect([calls, signedIn.session.userId]).toEqual([2, userId]);

    const second = await shifting.issue(runtime, { identifier: 'l2', locale: 'en' });
    answer = 'someone-else@corp.test';
    const error = await caught(() =>
      signInWithLink(w.auth, {
        purpose: shifting.name,
        identifier: 'l2',
        token: second.token,
        signUp: {},
      }),
    );
    expect(error?.code).toBe('X_UNAUTHENTICATED');
    expect(await w.adapter.findUserByEmail('someone-else@corp.test')).toBeNull();
  });

  // Mailed, bound and signed in are one spelling: a mixed-case answer is normalised before any of
  // them, so it never mails `Ada@…` and signs in the account keyed `ada@…` as another inbox.
  test('a mixed-case addressOf mails, binds and signs in the normalised address', async () => {
    const w = world();
    const sent: string[] = [];
    const runtime = {
      ...w.runtime,
      mail: { send: async (_t: string, to: string) => void sent.push(to) },
    };
    const userId = await verifiedUser(w);
    const mixed = defineVerificationPurpose({
      name: freshName('link-login-test-mixed'),
      template: 'auth.sign-in-link',
      ttlMs: TTL_MS,
      signIn: true,
      identifier: (raw) => raw,
      addressOf: () => ' Ada@Corp.TEST ',
    });
    const { token } = await mixed.issue(runtime, { identifier: 'l1', locale: 'en' });
    expect(sent).toEqual([EMAIL]);
    const result = await signInWithLink(w.auth, { purpose: mixed.name, identifier: 'l1', token });
    expect(result.session.userId).toBe(userId);
  });

  // Only a sign-in looks an account up by the address; any other purpose mails the exact mailbox
  // `addressOf` names, and its record is bound to that spelling.
  test('a purpose that is not a sign-in mails and binds the exact address addressOf answers', async () => {
    const w = world();
    const sent: string[] = [];
    const runtime = {
      ...w.runtime,
      mail: { send: async (_t: string, to: string) => void sent.push(to) },
    };
    const exact = defineVerificationPurpose({
      name: freshName('link-login-test-exact'),
      template: 'auth.change-address',
      ttlMs: TTL_MS,
      identifier: (raw) => raw,
      addressOf: () => 'Ada@Corp.test',
    });
    const { token } = await exact.issue(runtime, { identifier: 'k1', locale: 'en' });
    expect(sent).toEqual(['Ada@Corp.test']);
    expect((await exact.consume(runtime, { identifier: 'k1', token })).identifier).toBe('k1');
  });
});
