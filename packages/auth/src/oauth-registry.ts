// Single responsibility: which OAuth providers this process knows about.
//
// A closed union of three consumer IdPs made an enterprise OP — Okta, Entra, Ping, an in-house OP —
// *unrepresentable*: the constraint was a type, so there was no runtime escape and the only ways
// out were forking the package or bypassing the whole subsystem, losing PKCE, the sealed handshake,
// issuer pinning and account linking with it. The two built-ins register through the same call an
// app uses, so the opening does not create a second path.

import { renderCauseValue, renderFixLiteral } from '@ultimat3/core';
import { isTrustedAddress, trustedEmailDomains } from './email-domain-trust';
import { AuthError } from './errors';
import type { OAuthProvider } from './oauth';
import { BUILTIN_OAUTH_PROVIDER_IDS, BUILTIN_OAUTH_PROVIDERS } from './oauth-builtins';
import { oauthProviderUnknown } from './oauth-errors';

/**
 * Two `registerOAuthProvider` calls claiming one id. A silent replacement would let whichever
 * module imported second decide where every login for that id goes — including which `issuers`
 * an id token may claim — so the second registration refuses at boot instead.
 */
export const oauthProviderDuplicate = (provider: string): AuthError =>
  new AuthError({
    code: 'X_OAUTH_PROVIDER_DUPLICATE',
    cause: `an oauth provider is already registered as ${renderCauseValue(provider)}, so the second registration would silently replace the first`,
    fix: `grep -rn registerOAuthProvider apps packages   # give one of the two calls claiming ${renderFixLiteral(provider, '<id>')} a different id, or delete the duplicate — github and google are registered by @ultimat3/auth itself`,
    meta: { provider },
  });

/** An OpenID Connect issuer's `emailDomains`, screened and lower-cased: `X_CONFIG_INVALID`. */
export const oauthEmailDomains = (
  provider: string,
  domains: readonly string[],
): readonly string[] =>
  Object.freeze([
    ...trustedEmailDomains({
      call: 'the OpenID Connect issuer',
      provider,
      domains,
      fix: "oidcLogin(auth, { issuer, emailDomains: ['corp.example'] })   // the exact domains this issuer owns, or leave the option out",
    }),
  ]);

const registry = new Map<string, OAuthProvider>();

/**
 * Frozen on the way in, arrays included: a registered provider is read on every login of its
 * kind, and a caller that kept a reference to the object it passed could otherwise repoint
 * `tokenUrl` or widen `issuers` after boot.
 */
const seal = (provider: OAuthProvider): OAuthProvider =>
  Object.freeze({
    ...provider,
    issuers: Object.freeze([...provider.issuers]),
    scopes: Object.freeze([...provider.scopes]),
    ...(provider.emailDomains === undefined
      ? {}
      : { emailDomains: oauthEmailDomains(provider.id, provider.emailDomains) }),
  });

/**
 * Add an IdP. The one extension point, and the same one `oauth-builtins.ts` goes through.
 *
 * `usesPkce` stays the literal `true` on `OAuthProvider`, so this opening cannot be used to
 * register a PKCE-less provider: the mechanism the package exists to own survives the widening.
 *
 * A duplicate id is `X_OAUTH_PROVIDER_DUPLICATE` rather than a silent replacement — two modules
 * each registering `'okta'` is one of them quietly deciding where every okta login goes.
 */
export function registerOAuthProvider(provider: OAuthProvider): OAuthProvider {
  if (registry.has(provider.id)) throw oauthProviderDuplicate(provider.id);
  const sealed = seal(provider);
  registry.set(sealed.id, sealed);
  return sealed;
}

for (const provider of BUILTIN_OAUTH_PROVIDERS) registerOAuthProvider(provider);

export function hasOAuthProvider(id: string): boolean {
  return registry.has(id);
}

/**
 * The one lookup. Throws rather than answering `undefined`, because every caller in this package
 * would otherwise have to decide what an unknown provider means — and one of them would decide
 * wrong. `X_OAUTH_PROVIDER_UNKNOWN` already existed for exactly this.
 */
export function providerFor(id: string): OAuthProvider {
  const provider = registry.get(id);
  if (provider === undefined) throw oauthProviderUnknown(id, oauthProviderIds());
  return provider;
}

/**
 * Live, never a snapshot taken at import: `defineAuth({ providers })` defaults to this, and a
 * frozen copy would leave an IdP registered after this module loaded enabled nowhere.
 */
export function oauthProviderIds(): readonly string[] {
  return [...registry.keys()];
}

/**
 * What a sign-in's own wiring says of an issuer's domains, over what it was registered with. Said
 * when the wiring is BUILT, never at its first sign-in: an account another issuer made is judged by
 * a process that may not have discovered that issuer yet. A wiring that names no domains says the id
 * is an issuer's and takes back nothing another one named, as a registration keeps its own.
 */
const stated = new Map<string, readonly string[] | undefined>();

export function stateEmailDomains(id: string, domains: readonly string[] | undefined): void {
  if (domains === undefined && stated.has(id)) return;
  // As written: a bad list is refused where the wiring screens it, and vouches for nothing here.
  stated.set(
    id,
    domains?.map((domain) => domain.trim().toLowerCase()),
  );
}

/**
 * Whether the issuer `id` is proven for `email`: a built-in for any, one the app registered only
 * inside its `emailDomains`. `undefined` for a provider this process was never told of, a SAML one
 * included: its statement is made in its own configuration, before a profile exists.
 */
export function issuerProvenFor(id: string, email: string): boolean | undefined {
  if (BUILTIN_OAUTH_PROVIDER_IDS.includes(id)) return true;
  if (!stated.has(id) && !registry.has(id)) return undefined;
  return isTrustedAddress(email, new Set(stated.get(id) ?? registry.get(id)?.emailDomains ?? []));
}

/** Test-only: every registered provider, the built-ins included — a copy, never the live map. */
export function registeredOAuthProviders(): readonly OAuthProvider[] {
  return [...registry.values()];
}

/**
 * Test-only: the registry becomes exactly `providers`, each sealed again on the way in. There is
 * no unregister for an app to reach: `@ultimat3/testing`'s rerun seam forgets one test file's ids
 * with this when that file loads again, and puts back what it did not declare a second time.
 */
export function restoreOAuthProviders(providers: readonly OAuthProvider[]): void {
  registry.clear();
  stated.clear();
  for (const provider of providers) registry.set(provider.id, seal(provider));
}
