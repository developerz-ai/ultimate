// Single responsibility: one OIDC issuer, discovered LAZILY and once — the registered provider and
// the key set its id tokens verify against.
//
// Nothing is fetched at construction (the boot scan and `x build` import an app with no network);
// the first caller starts the one discovery, concurrent callers join it, and an issuer that keeps
// failing is asked less and less often: it costs sign-ins, never a restart, and never a request per
// visitor.
//
// The key set's own TTL, single-flight and refresh-once-on-unknown-`kid` are `jwks.ts`'s.

import type { Clock } from '@ultimat3/core';
import {
  backoffDelay,
  ConfigInvalidError,
  liveClock,
  renderFixShellArg,
  runToCompletion,
  trimTrailingSlashes,
} from '@ultimat3/core';
import { type JwksKeySource, providerJwks } from './jwks';
import type { OAuthProvider, TokenEndpointAuth } from './oauth';
import { discoverOAuthProvider, oauthEnvPrefix } from './oauth-discovery';
import type { OAuthFetch } from './oauth-exchange';
import {
  hasOAuthProvider,
  oauthEmailDomains,
  oauthProviderDuplicate,
  providerFor,
  registerOAuthProvider,
  stateEmailDomains,
} from './oauth-registry';

/** The longest an issuer that keeps failing is left alone (`JWKS_FAILURE_COOLDOWN_MS`, for keys). */
export const OIDC_DISCOVERY_COOLDOWN_MS = 30 * 1000;
/**
 * One dropped connection is no outage: the sign-in after it, and the one after that, ask again at
 * once. A page nobody could sign in from for 30 seconds over one 503 is worse than two requests.
 */
const ASKED_AGAIN_AT_ONCE = 2;

/** How long the issuer is left alone after `failures` in a row: 0, 0, 1 s, 2 s, 4 s … 30 s. */
const cooldownAfter = (failures: number): number =>
  failures <= ASKED_AGAIN_AT_ONCE
    ? 0
    : backoffDelay({
        attempt: failures - ASKED_AGAIN_AT_ONCE,
        base: 1000,
        max: OIDC_DISCOVERY_COOLDOWN_MS,
      });

export interface OidcDiscoveryOptions {
  /** The registry id and the URL segment: `/auth/sso/<id>`. Also names the two env vars. */
  readonly id: string;
  readonly issuer: string;
  readonly scopes?: readonly string[] | undefined;
  /** `'none'` for a public client. Absent: `client_secret_post`. */
  readonly tokenEndpointAuth?: TokenEndpointAuth | undefined;
  /** The domains this issuer may vouch for (`OAuthProvider.emailDomains`). */
  readonly emailDomains?: readonly string[] | undefined;
  /** Injected in tests and by `oidcDevIdp`; production uses the global. */
  readonly fetch?: OAuthFetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly clock?: Clock | undefined;
  /** How long a fetched key set answers before it is read again. Default: `jwks.ts`'s. */
  readonly jwksTtlMs?: number | undefined;
}

/** What a sign-in leg needs once the issuer answered. */
export interface DiscoveredIssuer {
  readonly provider: OAuthProvider;
  /** One client for the life of the process: its cache is the point. */
  readonly keys: JwksKeySource;
}

export interface OidcDiscovery {
  /** Throws `X_CONFIG_INVALID` for an unset issuer or a bad `emailDomains`. No network: a boot guard. */
  assertConfigured(): void;
  /**
   * The one discovery, shared by every concurrent caller. A failed one is asked again by the next;
   * from the third in a row its failure answers every caller for a while first, a second and then
   * twice as long each time, `OIDC_DISCOVERY_COOLDOWN_MS` at most.
   */
  ready(): Promise<DiscoveredIssuer>;
}

const envKey = (id: string): string => `${oauthEnvPrefix(id)}_ISSUER`;

export function oidcDiscovery(options: OidcDiscoveryOptions): OidcDiscovery {
  const { id } = options;
  const issuer = options.issuer.trim();
  const clock = options.clock ?? liveClock;
  // Now, not once discovered: an account this issuer made is judged at every other door, and the
  // first request of a new process may be at one of those.
  stateEmailDomains(id, options.emailDomains);

  const assertConfigured = (): void => {
    if (options.emailDomains !== undefined) oauthEmailDomains(id, options.emailDomains);
    if (issuer !== '') return;
    throw new ConfigInvalidError({
      cause: `the OIDC sign-in ${id} was given an empty issuer, so there is no discovery document to read and every sign-in through it would fail`,
      fix: `export ${renderFixShellArg(envKey(id), '<ID>_ISSUER')}='https://<the issuer URL>'   # the value passed as oidcLogin(auth, { issuer }), in this role's environment; then restart it`,
      meta: { provider: id, option: 'issuer' },
    });
  };

  /** A registered provider of this id is this issuer's, or the id is taken. */
  const held = (): OAuthProvider | undefined => {
    if (!hasOAuthProvider(id)) return undefined;
    const provider = providerFor(id);
    const same = provider.issuers.some(
      (one) => trimTrailingSlashes(one) === trimTrailingSlashes(issuer),
    );
    // Reusing it would send this issuer's sign-ins to whoever registered the id first.
    if (!same) throw oauthProviderDuplicate(id);
    return provider;
  };

  /**
   * The provider as THIS call asked for it: the registry keeps the first registration of the id,
   * so a later call's own scopes and token endpoint method are laid over it, never dropped. An
   * omitted method is the default (`client_secret_post`, the field absent), never the first's.
   */
  const asAsked = (provider: OAuthProvider): OAuthProvider => {
    const { scopes, tokenEndpointAuth, emailDomains } = options;
    if (
      scopes === undefined &&
      emailDomains === undefined &&
      tokenEndpointAuth === provider.tokenEndpointAuth
    ) {
      return provider;
    }
    const { tokenEndpointAuth: _registered, ...rest } = provider;
    return Object.freeze({
      ...rest,
      ...(scopes === undefined ? {} : { scopes: Object.freeze([...scopes]) }),
      ...(tokenEndpointAuth === undefined ? {} : { tokenEndpointAuth }),
      ...(emailDomains === undefined ? {} : { emailDomains: oauthEmailDomains(id, emailDomains) }),
    });
  };

  let failed: { readonly at: number; readonly error: unknown; readonly times: number } | undefined;

  /**
   * The document, or the failure a recent caller already met: both legs are public, so unrated an
   * issuer that is down or throttling was dialled again by every anonymous visitor. Run to its end
   * whatever the caller does (`timeoutMs` bounds it): everyone waiting shares it, so one browser
   * that hangs up must not fail the others, let alone start their cooldown.
   */
  const fetchIssuer = async (): Promise<OAuthProvider> => {
    if (failed !== undefined && clock.monotonic() < failed.at + cooldownAfter(failed.times)) {
      throw failed.error;
    }
    try {
      const provider = await runToCompletion(() =>
        discoverOAuthProvider({
          id,
          issuer,
          scopes: options.scopes,
          tokenEndpointAuth: options.tokenEndpointAuth,
          emailDomains: options.emailDomains,
          fetch: options.fetch,
          timeoutMs: options.timeoutMs,
        }),
      );
      failed = undefined;
      return provider;
    } catch (error) {
      failed = { at: clock.monotonic(), error, times: (failed?.times ?? 0) + 1 };
      throw error;
    }
  };

  const discover = async (): Promise<DiscoveredIssuer> => {
    assertConfigured();
    const registered =
      held() ??
      (await (async () => {
        const discovered = await fetchIssuer();
        // Asked again after the await: another flow of this id may have registered meanwhile.
        return held() ?? registerOAuthProvider(discovered);
      })());
    const provider = asAsked(registered);
    const keys = providerJwks(provider, {
      fetch: options.fetch,
      clock: options.clock,
      ttlMs: options.jwksTtlMs,
      timeoutMs: options.timeoutMs,
    });
    return Object.freeze({ provider, keys });
  };

  let pending: Promise<DiscoveredIssuer> | undefined;
  return Object.freeze({
    assertConfigured,
    ready(): Promise<DiscoveredIssuer> {
      if (pending !== undefined) return pending;
      const flight: Promise<DiscoveredIssuer> = discover().catch((error: unknown) => {
        if (pending === flight) pending = undefined;
        throw error;
      });
      pending = flight;
      return flight;
    },
  });
}
