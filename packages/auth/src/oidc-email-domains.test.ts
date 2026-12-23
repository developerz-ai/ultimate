// `emailDomains` on an OpenID Connect issuer: which addresses it may vouch for, stated once per
// issuer with SAML's words — and what an issuer that states nothing may still do.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock, installLogSink } from '@ultimat3/core';
import type { CreateUserInput } from './adapter';
import { type Auth, defineAuth } from './auth';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import type { OAuthProvider } from './oauth';
import { discoverOAuthProvider } from './oauth-discovery';
import { type OAuthGrants, signInWithOAuth } from './oauth-login';
import { codeOf, profile, tokens } from './oauth-login-fixture';
import {
  registeredOAuthProviders,
  registerOAuthProvider,
  restoreOAuthProviders,
} from './oauth-registry';
import { type OidcDevUser, oidcDevIdp } from './oidc-dev-idp';
import { type OidcLoginOptions, oidcLogin } from './oidc-login';

const ORIGIN = 'https://app.test';
const LOCAL = { ULTIMATE_ENV: 'test' };
const clock = frozenClock('2026-12-23T12:00:00.000Z');

let before: readonly OAuthProvider[];
let adapter: MemoryAuthAdapter;
let auth: Auth;
let user: OidcDevUser;
let logged: string[];
let releaseLogSink: () => void;

beforeEach(() => {
  before = registeredOAuthProviders();
  adapter = memoryAuthAdapter(clock);
  auth = defineAuth({ adapter, clock });
  user = { sub: 'person-1', email: 'cfo@corp.test' };
  logged = [];
  releaseLogSink = installLogSink((line) => {
    logged.push(line);
  });
});

afterEach(() => {
  releaseLogSink();
  restoreOAuthProviders(before);
});

/** An account at `email`, verified, as a password sign-up leaves one. */
const holds = async (overrides: Partial<CreateUserInput> = {}): Promise<void> => {
  await adapter.createUser({
    id: 'holder',
    email: 'cfo@corp.test',
    passwordHash: 'argon2id$…',
    orgId: null,
    roles: ['owner'],
    createdAt: clock.now(),
    emailVerifiedAt: clock.now(),
    ...overrides,
  });
};

const linkedTo = async (provider: string, providerAccountId: string): Promise<void> => {
  await adapter.linkAccount({
    id: `account-${provider}`,
    userId: 'holder',
    provider,
    providerAccountId,
    accessToken: null,
    refreshToken: null,
    expiresAt: null,
    createdAt: clock.now(),
  });
};

interface SignedIn {
  readonly status: number;
  readonly code: string | null;
  /** Who the identity is linked to afterwards; `null` when nothing was linked. */
  readonly userId: string | null;
}

/** One browser, start to callback, through a real issuer. */
async function signIn(
  options: Partial<OidcLoginOptions> = {},
  grants: OAuthGrants = {},
): Promise<SignedIn> {
  const idp = oidcDevIdp({ origin: ORIGIN, clock, user: () => user, env: LOCAL });
  const login = oidcLogin(auth, {
    id: 'corp',
    ...idp.loginOptions,
    clock,
    toActor: () => grants,
    ...options,
  });
  const started = await login.start.handle(new Request(`${ORIGIN}${login.start.path}`));
  const cookie = (started.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '';
  const consented = await idp.authorize.handle(new Request(started.headers.get('location') ?? ''));
  const answer = await login.callback.handle(
    new Request(consented.headers.get('location') ?? '', { headers: { cookie } }),
  );
  const account = await adapter.findAccount('corp', user.sub);
  return {
    status: answer.status,
    code: answer.status < 400 ? null : ((await answer.json()) as { code: string }).code,
    userId: account?.userId ?? null,
  };
}

const refusal = (): string => logged.findLast((line) => line.includes('auth.oauth.refused')) ?? '';

describe('unit · an issuer that states no emailDomains', () => {
  test('does not become a user of another org who holds the address', async () => {
    await holds({ orgId: 'org-a' });
    expect(await signIn()).toEqual({ status: 401, code: 'X_UNAUTHENTICATED', userId: null });
    expect(refusal()).toContain('emailDomains');
    // The address is `meta`, never part of a logged sentence.
    expect(refusal()).not.toContain('cfo@corp.test');

    // Naming ANOTHER org is no better than naming none.
    expect((await signIn({}, { orgId: 'org-b' })).userId).toBeNull();
    expect((await signIn({}, { orgId: null })).userId).toBeNull();
    expect((await adapter.findUserByEmail('cfo@corp.test'))?.orgId).toBe('org-a');
  });

  test('does not become a user another issuer already signs in', async () => {
    await holds({ passwordHash: null });
    await linkedTo('google', 'g-1');
    expect(await signIn()).toEqual({ status: 401, code: 'X_UNAUTHENTICATED', userId: null });
    expect(refusal()).toContain('emailDomains');
  });

  test('still signs in the org it is mapped to, whoever else the member signs in with', async () => {
    await holds({ orgId: 'org-a' });
    await linkedTo('google', 'g-1');
    const done = await signIn({}, { orgId: 'org-a' });
    expect([done.status, done.userId]).toEqual([303, 'holder']);
  });

  test('still signs in a new person, and the same person again', async () => {
    const first = await signIn({}, { orgId: 'org-a' });
    expect(first.status).toBe(303);
    expect((await signIn({}, { orgId: 'org-a' })).userId).toBe(first.userId);
    // An identity already linked is never asked again, whatever org the row moved to since.
    await adapter.updateUser(first.userId ?? '', { orgId: 'org-z' });
    expect((await signIn()).userId).toBe(first.userId);
  });

  test('a second subject of an issuer already linked to the account is not refused', async () => {
    await holds({ orgId: 'org-a' });
    await linkedTo('corp', 'an-older-subject');
    expect((await signIn()).userId).toBe('holder');
  });

  test('signing in to an org does not reach an account outside every org', async () => {
    await holds();
    expect(await signIn({}, { orgId: 'org-a' })).toEqual({
      status: 401,
      code: 'X_UNAUTHENTICATED',
      userId: null,
    });
    expect(refusal()).toContain('emailDomains');
    expect((await adapter.findUserByEmail('cfo@corp.test'))?.orgId).toBeNull();
    // The app says which addresses the org's issuer owns, and the same person links.
    const stated = { emailDomains: ['corp.test'] };
    expect((await signIn(stated, { orgId: 'org-a' })).userId).toBe('holder');
  });

  test('links an account no org and no other issuer holds, and says so in the log', async () => {
    await holds();
    const done = await signIn();
    expect([done.status, done.userId]).toEqual([303, 'holder']);
    const line = logged.find((one) => one.includes('auth.oauth.linked_without_email_domains'));
    expect(line).toContain('corp');
    expect(line).not.toContain('cfo@corp.test');
  });

  test('a built-in provider links as it always did', async () => {
    await holds({ orgId: 'org-a' });
    await linkedTo('corp', 'person-1');
    const strict = defineAuth({ adapter, clock, providers: ['github'] });
    const result = await signInWithOAuth(strict, {
      profile: profile({ email: 'cfo@corp.test' }),
      tokens: tokens(),
    });
    expect(result.actor.id).toBe('holder');
  });
});

describe('unit · an issuer that states its emailDomains', () => {
  test('links any account inside them, whatever org or issuer holds it', async () => {
    await holds({ orgId: 'org-a' });
    await linkedTo('google', 'g-1');
    const done = await signIn({ emailDomains: ['Corp.test '] });
    expect([done.status, done.userId]).toEqual([303, 'holder']);
    expect(logged.join('\n')).not.toContain('linked_without_email_domains');
  });

  test('neither links nor creates an account outside them', async () => {
    const outside = { emailDomains: ['other.test'] };
    expect(await signIn(outside)).toEqual({ status: 401, code: 'X_UNAUTHENTICATED', userId: null });
    expect(await adapter.findUserByEmail('cfo@corp.test')).toBeNull();
    await holds();
    expect((await signIn(outside)).userId).toBeNull();
    // A subdomain is another domain, and only what follows the last @ is one.
    user = { sub: 'person-2', email: 'cfo@eu.other.test' };
    expect((await signIn(outside)).status).toBe(401);
    user = { sub: 'person-3', email: 'cfo@other.test@corp.test' };
    expect((await signIn(outside)).status).toBe(401);
  });

  test('narrows what the issuer verified, never widens it', async () => {
    user = { ...user, emailVerified: false };
    expect((await signIn({ emailDomains: ['corp.test'] })).status).toBe(401);
  });

  test('toActor reads the address as the statement left it', async () => {
    const seen: boolean[] = [];
    await signIn({
      emailDomains: ['other.test'],
      toActor: (_claims, context) => {
        seen.push(context.profile.emailVerified);
        return {};
      },
    });
    expect(seen).toEqual([false]);
  });

  test("a later oidcLogin's statement is its own, not the first registration's", async () => {
    expect((await signIn()).status).toBe(303);
    user = { sub: 'person-2', email: 'new@corp.test' };
    expect((await signIn({ emailDomains: ['other.test'] })).status).toBe(401);
  });

  test('an empty list or a non-domain is X_CONFIG_INVALID, never at the call', async () => {
    for (const emailDomains of [[], [''], ['*.corp.test'], ['@corp.test']]) {
      const idp = oidcDevIdp({ origin: ORIGIN, clock, env: LOCAL });
      const login = oidcLogin(auth, { id: 'corp', ...idp.loginOptions, emailDomains });
      expect(await codeOf(Promise.resolve().then(() => login.assertConfigured()))).toBe(
        'X_CONFIG_INVALID',
      );
      const answer = await login.start.handle(new Request(`${ORIGIN}${login.start.path}`));
      expect(answer.status).toBe(500);
    }
  });
});

describe('unit · emailDomains below oidcLogin', () => {
  const document = {
    issuer: 'https://sso.corp.test',
    authorization_endpoint: 'https://sso.corp.test/authorize',
    token_endpoint: 'https://sso.corp.test/token',
    jwks_uri: 'https://sso.corp.test/jwks',
  };
  const discover = (emailDomains?: readonly string[]) => {
    let fetched = 0;
    const provider = discoverOAuthProvider({
      id: 'corp',
      issuer: document.issuer,
      emailDomains,
      fetch: async () => {
        fetched += 1;
        return Response.json(document);
      },
    });
    return { provider, fetched: () => fetched };
  };

  test('discoverOAuthProvider carries it to the registry, screened', async () => {
    const registered = registerOAuthProvider(await discover(['Corp.Test']).provider);
    expect(registered.emailDomains).toEqual(['corp.test']);
    expect(Object.isFrozen(registered.emailDomains)).toBe(true);
    expect((await discover().provider).emailDomains).toBeUndefined();
  });

  test('a bad list is refused before anything is fetched, and at registration', async () => {
    const refused = discover([]);
    expect(await codeOf(refused.provider)).toBe('X_CONFIG_INVALID');
    expect(refused.fetched()).toBe(0);
    const provider = await discover().provider;
    const register = async () => registerOAuthProvider({ ...provider, emailDomains: ['*'] });
    expect(await codeOf(register())).toBe('X_CONFIG_INVALID');
  });

  test('a profile that carries no statement is an issuer that made none', async () => {
    registerOAuthProvider(await discover().provider);
    await holds({ orgId: 'org-a' });
    const custom = defineAuth({ adapter, clock, providers: ['corp'] });
    const refused = signInWithOAuth(custom, {
      profile: profile({ provider: 'corp', email: 'cfo@corp.test' }),
      tokens: tokens(),
    });
    expect(await codeOf(refused)).toBe('X_UNAUTHENTICATED');
    await expect(refused).rejects.toThrow(/emailDomains/);
  });
});
