// An account made on the word of an issuer nobody proved for the address: whoever else proves that
// address — a built-in provider, another issuer, a mailed link, a reset, an invite — is not let into
// it, and the people such an issuer does sign in lose nothing. Both adapters.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock, isUltimateError } from '@ultimat3/core';
import { pgliteClient, raw } from '@ultimat3/db';
import type { AuthAdapter, AuthUser } from './adapter';
import { type Auth, defineAuth } from './auth';
import { postgresAuthAdapter } from './builtin-adapter';
import { signInWithLink } from './link-login';
import { defineMemberInvite } from './member-invite';
import { memoryAuthAdapter } from './memory-adapter';
import type { OAuthProvider } from './oauth';
import { type OAuthGrants, signInWithOAuth } from './oauth-login';
import { profile, tokens } from './oauth-login-fixture';
import {
  registeredOAuthProviders,
  registerOAuthProvider,
  restoreOAuthProviders,
} from './oauth-registry';
import { oidcLogin } from './oidc-login';
import { updatePrivileges } from './privileges';
import { createSession } from './session';
import { AUTH_TABLES } from './tables';
import { defineVerificationPurpose } from './verify';

const PGLITE_BOOT_MS = 30_000;
const VICTIM = 'victim@corp.example';
const MALLORY = '00000000-0000-7000-8000-0000000000a1';
const ACME = '00000000-0000-7000-8000-0000000000a2';
const START = new Date('2026-12-23T12:00:00.000Z').getTime();

const run = crypto.randomUUID();
const signInMail = defineVerificationPurpose({
  name: `unproven-sign-in-${run}`,
  template: 'auth.sign-in',
  ttlMs: 60_000,
  signIn: true,
});
const invites = defineMemberInvite({
  name: `unproven-invite-${run}`,
  template: 'auth.invite',
  ttlMs: 60_000,
});

const issuer = (id: string, emailDomains?: readonly string[]): OAuthProvider => ({
  id,
  authorizeUrl: `https://${id}.example/authorize`,
  tokenUrl: `https://${id}.example/token`,
  userInfoUrl: null,
  userEmailsUrl: null,
  issuers: [`https://${id}.example`],
  jwksUri: `https://${id}.example/keys`,
  scopes: ['openid', 'email'],
  usesPkce: true,
  usesNonce: true,
  clientIdEnv: 'ID',
  clientSecretEnv: 'SECRET',
  ...(emailDomains === undefined ? {} : { emailDomains }),
});

const postgres = pgliteClient();
let migrated = false;
afterAll(async () => {
  await postgres.close();
});

const ADAPTERS: Readonly<
  Record<string, (clock: ReturnType<typeof frozenClock>) => Promise<AuthAdapter>>
> = {
  memory: async (clock) => memoryAuthAdapter(clock),
  postgres: async (clock) => {
    if (!migrated) {
      for (const entry of AUTH_TABLES) {
        for (const statement of entry.split(';')) {
          if (statement.trim() !== '') await postgres.execute(raw(statement));
        }
      }
      migrated = true;
    }
    await postgres.execute(raw('truncate x_users, x_verifications cascade'));
    return postgresAuthAdapter(postgres, clock);
  },
};

for (const [store, open] of Object.entries(ADAPTERS)) {
  describe(`unit · an address only an unproven issuer vouched for · ${store}`, () => {
    let before: readonly OAuthProvider[];
    let clock: ReturnType<typeof frozenClock>;
    let adapter: AuthAdapter;
    let auth: Auth;

    beforeEach(async () => {
      before = registeredOAuthProviders();
      registerOAuthProvider(issuer('mallory-idp'));
      registerOAuthProvider(issuer('acme-old'));
      registerOAuthProvider(issuer('acme-new'));
      registerOAuthProvider(issuer('corp-sso', ['corp.example']));
      clock = frozenClock(START);
      adapter = await open(clock);
      auth = defineAuth({
        adapter,
        clock,
        providers: ['google', 'mallory-idp', 'acme-old', 'acme-new', 'corp-sso', 'corp-saml'],
      });
    }, PGLITE_BOOT_MS);
    afterEach(() => {
      restoreOAuthProviders(before);
    });

    const through = async (
      provider: string,
      sub: string,
      grants?: OAuthGrants,
      over: { email?: string; emailDomains?: readonly string[] } = {},
    ): Promise<string> => {
      const { emailDomains } = over;
      const done = await signInWithOAuth(auth, {
        profile: profile({
          provider,
          providerAccountId: sub,
          email: over.email ?? VICTIM,
          ...(emailDomains === undefined ? {} : { emailDomains }),
        }),
        tokens: tokens(),
        ...(grants === undefined ? {} : { grants }),
      });
      return done.actor.id;
    };
    const runtime = () => ({ store: adapter, clock, mail: { send: async () => undefined } });
    const byMail = async (): Promise<string> => {
      const { token } = await signInMail.issue(runtime(), { identifier: VICTIM, locale: 'en' });
      const link = { purpose: signInMail.name, identifier: VICTIM, token };
      return (await signInWithLink(auth, link)).actor.id;
    };
    const holder = async (): Promise<AuthUser> => {
      const user = await adapter.findUserByEmail(VICTIM);
      return user ?? expect.unreachable('nobody holds the address');
    };
    /** What a refused call answers: its code, its fix, and that it named the issuer. */
    const refusal = async (attempt: Promise<unknown>) => {
      const error = await attempt.then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      if (!isUltimateError(error)) return expect.unreachable(`it was let in: ${String(error)}`);
      expect(error.code).toBe('X_UNAUTHENTICATED');
      expect(error.fix).toContain('emailDomains');
      expect(`${error.cause} ${error.fix}`).not.toContain(VICTIM);
      return error;
    };

    /** The three states the same planted account is found in. */
    const planted: Readonly<Record<string, () => Promise<string>>> = {
      'as this release makes it': () => through('mallory-idp', 'm1', { orgId: MALLORY }),
      'after the app stamped it, because somebody clicked its "verify your email"': async () => {
        const id = await through('mallory-idp', 'm1', { orgId: MALLORY });
        clock.advance(3_600_000);
        await adapter.updateUser(id, { emailVerifiedAt: clock.now() });
        return id;
      },
      'as an earlier release left it: stamped, and nothing recorded on the link': async () => {
        const id = crypto.randomUUID();
        await adapter.createUser({
          id,
          email: VICTIM,
          passwordHash: null,
          orgId: MALLORY,
          roles: ['member'],
          emailVerifiedAt: clock.now(),
          createdAt: clock.now(),
        });
        clock.advance(40);
        await adapter.linkAccount({
          id: crypto.randomUUID(),
          userId: id,
          provider: 'mallory-idp',
          providerAccountId: 'm1',
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          createdAt: clock.now(),
        });
        clock.advance(86_400_000);
        return id;
      },
    };

    for (const [state, plant] of Object.entries(planted)) {
      test(`${state}: no other proof of the address opens it`, async () => {
        const id = await plant();
        const doors: Readonly<Record<string, () => Promise<unknown>>> = {
          'a built-in provider': () => through('google', 'g1'),
          'a built-in provider whose grants echo the org on the row': () =>
            through('google', 'g1', { orgId: MALLORY }),
          'another unproven issuer': () => through('acme-new', 'a1', { orgId: ACME }),
          'an issuer proven for the domain': () =>
            through('corp-sso', 'c1', undefined, { emailDomains: ['corp.example'] }),
          'a SAML provider': () => through('corp-saml', 's1'),
          'a mailed sign-in link': byMail,
          'a password reset': () => updatePrivileges(auth, id, { passwordHash: 'argon2id$new' }),
        };
        for (const [door, enter] of Object.entries(doors)) {
          const error = await refusal(enter());
          expect(error.cause, door).toContain('mallory-idp');
        }
        expect((await adapter.listAccounts(id)).map((one) => one.provider)).toEqual([
          'mallory-idp',
        ]);
        expect((await holder()).passwordHash).toBeNull();
        // Its own issuer still opens it: the account is theirs, and nobody else's.
        expect(await through('mallory-idp', 'm1', { orgId: MALLORY })).toBe(id);
        await refusal(through('google', 'g1'));
      });
    }

    test('an invite is not redeemed into it by somebody who is not signed in to it', async () => {
      const id = await through('mallory-idp', 'm1');
      const { token } = await invites.invite(auth, runtime().mail, {
        orgId: ACME,
        email: VICTIM,
        locale: 'en',
      });
      await refusal(invites.accept(auth, { orgId: ACME, token, userId: id, roles: ['admin'] }));
      expect((await holder()).orgId).toBeNull();
      // The link is not spent by the refusal: the account's own session redeems it.
      const { session } = await createSession(auth.sessions, { userId: id, mfaSatisfied: true });
      await invites.accept(auth, { orgId: ACME, token, userId: id, session });
      expect((await holder()).orgId).toBe(ACME);
      await refusal(through('google', 'g1'));
    });

    test('an account nobody finished registering is not opened by such an issuer', async () => {
      await adapter.createUser({
        id: crypto.randomUUID(),
        email: VICTIM,
        passwordHash: 'argon2id$theirs',
        orgId: null,
        roles: [],
        createdAt: clock.now(),
      });
      for (const grants of [undefined, { orgId: MALLORY }]) {
        const refused = await through('mallory-idp', 'm1', grants).catch((error: unknown) => error);
        expect(isUltimateError(refused) && refused.code).toBe('X_UNAUTHENTICATED');
      }
      expect(await adapter.listAccounts((await holder()).id)).toEqual([]);
    });

    test('the staff of a single-org app sign in as before, first time and after', async () => {
      const id = await through('acme-old', 'staff-1', { orgId: ACME, roles: ['member'] });
      expect(await through('acme-old', 'staff-1', { orgId: ACME, roles: ['member'] })).toBe(id);
      // A client re-registered at the IdP gives every person a new subject.
      expect(await through('acme-old', 'staff-1-again', { orgId: ACME })).toBe(id);
      // Moved to another IdP, which the app maps to the same org.
      expect(await through('acme-new', 'n1', { orgId: ACME })).toBe(id);
      // Signed in, they may set a password; and one who confirms the address is not shut out.
      const { session } = await createSession(auth.sessions, { userId: id, mfaSatisfied: true });
      await updatePrivileges(auth, id, { passwordHash: 'argon2id$own' }, session);
      clock.advance(3_600_000);
      await adapter.updateUser(id, { emailVerifiedAt: clock.now() });
      expect(await through('acme-old', 'staff-1', { orgId: ACME })).toBe(id);
      expect((await holder()).passwordHash).toBe('argon2id$own');
    });

    test('a first-party issuer that names no org signs its people in as before', async () => {
      const id = await through('acme-old', 'staff-1');
      expect(await through('acme-old', 'staff-1')).toBe(id);
      expect(await through('acme-old', 'staff-1-again')).toBe(id);
    });

    test('naming the domains is the way back: that sign-in proves the address, then all do', async () => {
      const id = await through('acme-old', 'staff-1', { orgId: ACME });
      expect((await holder()).emailVerifiedAt).toBeNull();
      await refusal(through('google', 'g1'));
      restoreOAuthProviders(before);
      registerOAuthProvider(issuer('acme-old', ['corp.example']));
      const stated = { emailDomains: ['corp.example'] };
      expect(await through('acme-old', 'staff-1', { orgId: ACME }, stated)).toBe(id);
      expect((await holder()).emailVerifiedAt).toEqual(clock.now());
      expect(await byMail()).toBe(id);
      expect(await through('google', 'g1')).toBe(id);
    });

    test('domains that do not cover the address leave it held', async () => {
      await through('mallory-idp', 'm1', { orgId: MALLORY });
      restoreOAuthProviders(before);
      registerOAuthProvider(issuer('mallory-idp', ['mallory.example']));
      await refusal(through('google', 'g1'));
      await refusal(byMail());
    });

    test('a person who proved the address first, then linked the issuer, opens it every way', async () => {
      const id = await byMailSignUp();
      clock.advance(3_600_000);
      expect(await through('acme-old', 'staff-1', { orgId: ACME })).toBe(id);
      expect(await byMail()).toBe(id);
      expect(await through('google', 'g1')).toBe(id);
      await updatePrivileges(auth, id, { passwordHash: 'argon2id$reset' });
    });
    const byMailSignUp = async (): Promise<string> => {
      const { token } = await signInMail.issue(runtime(), { identifier: VICTIM, locale: 'en' });
      const signUp = { orgId: ACME };
      const link = { purpose: signInMail.name, identifier: VICTIM, token, signUp };
      return (await signInWithLink(auth, link)).actor.id;
    };

    test('an account a built-in provider already joined keeps every way in', async () => {
      const id =
        await planted[
          'as an earlier release left it: stamped, and nothing recorded on the link'
        ]?.();
      const google = { provider: 'google', providerAccountId: 'g1' };
      await adapter.linkAccount({
        id: crypto.randomUUID(),
        userId: id ?? '',
        ...google,
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        createdAt: clock.now(),
      });
      expect(await through('google', 'g1')).toBe(id ?? '');
      expect(await byMail()).toBe(id ?? '');
    });

    test('a provider its maker connects to it proves nothing for whoever holds the address', async () => {
      const id = await through('mallory-idp', 'm1', { orgId: MALLORY });
      // What an app's own "connect Google" writes for the signed-in holder: the holder's Google.
      await adapter.linkAccount({
        id: crypto.randomUUID(),
        userId: id,
        provider: 'google',
        providerAccountId: 'mallorys-own',
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        createdAt: clock.now(),
      });
      clock.advance(3_600_000);
      await adapter.updateUser(id, { emailVerifiedAt: clock.now() });
      await refusal(through('google', 'g1'));
      await refusal(byMail());
      // It opens the account it was connected to, and that sign-in vouches for its own address only.
      expect(
        await through('google', 'mallorys-own', undefined, { email: 'm@mallory.example' }),
      ).toBe(id);
      await refusal(byMail());
    });

    test("an org that moved to an issuer proven for the domain opens its people's accounts", async () => {
      const id = await through('acme-old', 'staff-1', { orgId: ACME });
      const stated = { emailDomains: ['corp.example'] };
      expect(await through('corp-sso', 'c1', { orgId: ACME }, stated)).toBe(id);
      expect((await holder()).emailVerifiedAt).toEqual(clock.now());
      // The old issuer is gone from the app, and its link says nothing against the address now.
      restoreOAuthProviders(before);
      expect(await byMail()).toBe(id);
      expect(await through('google', 'g1')).toBe(id);
    });

    test('a process that never heard of the issuer reads what the link recorded', async () => {
      const id = await through('mallory-idp', 'm1', { orgId: MALLORY });
      clock.advance(3_600_000);
      await adapter.updateUser(id, { emailVerifiedAt: clock.now() });
      restoreOAuthProviders(before);
      await refusal(through('google', 'g1'));
      await refusal(byMail());
    });

    test('oidcLogin says so when it is built, before anybody signed in through it', async () => {
      await planted['as an earlier release left it: stamped, and nothing recorded on the link']?.();
      restoreOAuthProviders(before);
      oidcLogin(auth, { id: 'mallory-idp', issuer: 'https://i.example' });
      await refusal(through('google', 'g1'));
    });
  });
}
