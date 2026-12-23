// The process that just started, and the app that changed its mind: an account an earlier release let
// an unproven issuer make is judged by what the app says of that issuer, which must be known before
// anybody signs in through it. Who gets in is `unproven-issuer.test.ts`'s, on both adapters.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock, isUltimateError } from '@ultimat3/core';
import { type Auth, defineAuth } from './auth';
import { signInWithLink } from './link-login';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import type { OAuthProvider } from './oauth';
import { type OAuthGrants, signInWithOAuth } from './oauth-login';
import { profile, tokens } from './oauth-login-fixture';
import type { OAuthProfile } from './oauth-profile';
import {
  registeredOAuthProviders,
  registerOAuthProvider,
  restoreOAuthProviders,
} from './oauth-registry';
import { oidcDiscovery } from './oidc-discovery';
import { oidcLogin } from './oidc-login';
import { updatePrivileges } from './privileges';
import { defineVerificationPurpose } from './verify';

const VICTIM = 'victim@corp.example';
const ACME = '00000000-0000-7000-8000-0000000000a2';
const CORP = ['corp.example'];

const signInMail = defineVerificationPurpose({
  name: `unproven-restart-${crypto.randomUUID()}`,
  template: 'auth.sign-in',
  ttlMs: 60_000,
  signIn: true,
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

let before: readonly OAuthProvider[];
let clock: ReturnType<typeof frozenClock>;
let adapter: MemoryAuthAdapter;
let auth: Auth;

beforeEach(() => {
  before = registeredOAuthProviders();
  clock = frozenClock('2026-12-23T12:00:00.000Z');
  adapter = memoryAuthAdapter(clock);
  const ids = ['mallory-idp', 'acme-old', 'acme-new', 'corp-sso', 'corp-saml'];
  auth = defineAuth({ adapter, clock, providers: ['google', ...ids] });
});
afterEach(() => {
  restoreOAuthProviders(before);
});

const through = async (
  provider: string,
  sub: string,
  grants?: OAuthGrants,
  over: Partial<OAuthProfile> = {},
): Promise<string> => {
  const done = await signInWithOAuth(auth, {
    profile: profile({ provider, providerAccountId: sub, email: VICTIM, ...over }),
    tokens: tokens(),
    ...(grants === undefined ? {} : { grants }),
  });
  return done.actor.id;
};

const byMail = async (): Promise<string> => {
  const runtime = { store: adapter, clock, mail: { send: async () => undefined } };
  const { token } = await signInMail.issue(runtime, { identifier: VICTIM, locale: 'en' });
  const link = { purpose: signInMail.name, identifier: VICTIM, token };
  return (await signInWithLink(auth, link)).actor.id;
};

/** The refusal's cause, naming the issuer: a call that let somebody in is the failure. */
const refused = async (attempt: Promise<unknown>): Promise<string> => {
  const error = await attempt.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!isUltimateError(error)) return expect.unreachable(`it was let in: ${String(error)}`);
  expect(error.code).toBe('X_UNAUTHENTICATED');
  return error.cause;
};

const link = (userId: string, provider: string, providerAccountId: string) =>
  adapter.linkAccount({
    id: crypto.randomUUID(),
    userId,
    provider,
    providerAccountId,
    accessToken: null,
    refreshToken: null,
    expiresAt: null,
    createdAt: clock.now(),
  });

/** An account an earlier release let `provider` make: stamped, and nothing recorded on the link. */
const earlier = async (provider: string): Promise<string> => {
  const id = crypto.randomUUID();
  await adapter.createUser({
    id,
    email: VICTIM,
    passwordHash: null,
    orgId: ACME,
    roles: ['member'],
    emailVerifiedAt: clock.now(),
    createdAt: clock.now(),
  });
  await link(id, provider, 'm1');
  clock.advance(86_400_000);
  return id;
};

/** The discovery half alone, for an app's own legs. The issuer is down: it answers nobody. */
const wire = (id: string, emailDomains?: readonly string[]) =>
  oidcDiscovery({
    id,
    issuer: `https://${id}.example`,
    clock,
    fetch: async () => new Response('down', { status: 503 }),
    ...(emailDomains === undefined ? {} : { emailDomains }),
  });

// `mallory-idp` is a customer's own issuer, wired with no `emailDomains`. Its admin asserted the
// victim's address and holds the account at it; the victim now proves the address another way.
describe('unit · a process nobody signed in to yet, its issuers discovered on first use', () => {
  test("the victim's first request, by any door, never opens the attacker's account", async () => {
    const id = await earlier('mallory-idp');
    const discovery = wire('mallory-idp');
    const doors: readonly (() => Promise<unknown>)[] = [
      byMail,
      () => through('google', 'g1'),
      () => updatePrivileges(auth, id, { passwordHash: 'argon2id$new' }),
    ];
    for (const enter of doors) expect(await refused(enter())).toContain('mallory-idp');
    // Nor once it was asked and did not answer: what the app said of it needs no answer from it.
    await expect(discovery.ready()).rejects.toThrow();
    for (const enter of doors) expect(await refused(enter())).toContain('mallory-idp');
    expect((await adapter.listAccounts(id)).map((one) => one.provider)).toEqual(['mallory-idp']);
    expect((await adapter.findUserById(id))?.passwordHash).toBeNull();
  });

  test('a person whose issuer is proven for the domain gets in with the first request', async () => {
    const id = await earlier('corp-sso');
    wire('corp-sso', [' Corp.Example ']);
    expect(await byMail()).toBe(id);
    expect(await through('google', 'g1')).toBe(id);
  });

  test("the account's own issuer opens it with the first request, a new subject included", async () => {
    const id = await earlier('acme-old');
    wire('acme-old');
    registerOAuthProvider(issuer('acme-old'));
    expect(await through('acme-old', 'm1-again', { orgId: ACME })).toBe(id);
    expect(await through('acme-old', 'm1', { orgId: ACME })).toBe(id);
  });

  test('a person SAML signed in gets in: that provider states its trust in its own config', async () => {
    const id = await earlier('corp-saml');
    wire('mallory-idp');
    expect(await byMail()).toBe(id);
    expect(await through('google', 'g1')).toBe(id);
  });

  test('a second wiring of an issuer that names no domains takes none back', async () => {
    const id = await earlier('corp-sso');
    const at = { id: 'corp-sso', issuer: 'https://corp-sso.example' };
    oidcLogin(auth, { ...at, emailDomains: CORP });
    // An app's own readiness probe of the same issuer.
    wire('corp-sso');
    expect(await byMail()).toBe(id);
  });
});

describe('unit · an issuer already linked to a stamped account', () => {
  const stamp = async (id: string): Promise<void> => {
    clock.advance(3_600_000);
    await adapter.updateUser(id, { emailVerifiedAt: clock.now() });
  };

  test('and proven for its address since, opens it to every other way in', async () => {
    registerOAuthProvider(issuer('acme-old'));
    registerOAuthProvider(issuer('acme-new'));
    const id = await through('acme-old', 'staff-1', { orgId: ACME });
    expect(await through('acme-new', 'n1', { orgId: ACME })).toBe(id);
    await stamp(id);
    expect(await refused(byMail())).toContain('acme-old');
    // The app names the domains of the issuer it moved to; the old one is not wired any more.
    restoreOAuthProviders(before);
    registerOAuthProvider(issuer('acme-new', CORP));
    expect(await through('acme-new', 'n1', { orgId: ACME }, { emailDomains: CORP })).toBe(id);
    expect(await byMail()).toBe(id);
    expect(await through('google', 'g1')).toBe(id);
  });

  test('and proven only for addresses that are not its own, opens it to nobody', async () => {
    registerOAuthProvider(issuer('mallory-idp'));
    registerOAuthProvider(issuer('corp-sso', ['mallory.example']));
    const id = await through('mallory-idp', 'm1');
    await link(id, 'corp-sso', 'm2');
    await stamp(id);
    const emailDomains = ['mallory.example'];
    // Her second issuer signs her in to her account: at her address, and at one it cannot vouch for.
    const own = { emailDomains, email: 'm@mallory.example' };
    expect(await through('corp-sso', 'm2', undefined, own)).toBe(id);
    const claimed = { emailDomains, emailVerified: false };
    expect(await through('corp-sso', 'm2', undefined, claimed)).toBe(id);
    // Judged with nothing but the link to go by: this process no longer wires her first issuer.
    restoreOAuthProviders(before);
    expect(await refused(byMail())).toContain('mallory-idp');
    expect(await refused(through('google', 'g1'))).toContain('mallory-idp');
  });
});
