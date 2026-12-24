// Single responsibility: turning an OIDC issuer URL into an `OAuthProvider`, by reading the
// discovery document every conforming OP publishes (OIDC Discovery 1.0, §4). One `fetch`, at
// boot, no dependency — an enterprise IdP is then three lines instead of a hand-copied table of
// four endpoints that nobody re-checks when the vendor moves one.

import {
  isJsonObject,
  renderCauseValue,
  renderFixLiteral,
  renderFixShellArg,
  renderThrowable,
  trimTrailingSlashes,
} from '@ultimat3/core';
import { outboundResponse } from '@ultimat3/core/outbound';
import type { OAuthProvider, TokenEndpointAuth } from './oauth';
import { oauthExchangeFailed } from './oauth-errors';
import type { OAuthFetch } from './oauth-exchange';
import { oauthEmailDomains } from './oauth-registry';
import { assertFiniteAuthCount } from './policy-numbers';

/** Named in the refusal above the one `fetch` this file makes. */
const TIMEOUT_CONSEQUENCE =
  'AbortSignal.timeout throws a bare TypeError on it, several frames below the option that set it, so the leg fails with an error that names neither this package nor the option';

const DEFAULT_TIMEOUT_MS = 10_000;

/** An issuer as it is compared and built on: its trailing slashes are not part of its identity. */
const bareIssuer = (issuer: string): string => trimTrailingSlashes(issuer);

/** The document lives at a fixed suffix off the issuer; the issuer keeps its own path. */
export const discoveryUrl = (issuer: string): string =>
  `${bareIssuer(issuer)}/.well-known/openid-configuration`;

export interface DiscoverOAuthProviderInput {
  /** The id the URL segment carries: `/auth/sso/<id>`. Also names the two env vars. */
  readonly id: string;
  readonly issuer: string;
  /** Defaults to the OIDC minimum this package needs to identify somebody. */
  readonly scopes?: readonly string[] | undefined;
  readonly clientIdEnv?: string | undefined;
  readonly clientSecretEnv?: string | undefined;
  /** `'none'` for a public client (no secret read, none sent). Absent: `client_secret_post`. */
  readonly tokenEndpointAuth?: TokenEndpointAuth | undefined;
  /** The domains this issuer may vouch for (`OAuthProvider.emailDomains`). */
  readonly emailDomains?: readonly string[] | undefined;
  /** Injected in tests; production uses the global. */
  readonly fetch?: OAuthFetch | undefined;
  readonly timeoutMs?: number | undefined;
}

const stringOrNull = (body: Record<string, unknown>, key: string): string | null => {
  const value = body[key];
  return typeof value === 'string' && value !== '' ? value : null;
};

/** `bigco-sso` → `BIGCO_SSO_CLIENT_ID`, the same shape the two built-ins use. */
export const oauthEnvPrefix = (id: string): string => id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/**
 * Reads the issuer's discovery document and returns the provider. It does **not** register:
 * `registerOAuthProvider(await discoverOAuthProvider({ id, issuer }))` keeps one install point,
 * and an app that wants to override one endpoint spreads the result before registering it.
 *
 * A document that declares a different issuer than the one asked for is answering for somebody
 * else and is refused (OIDC Discovery 1.0 §4.3). `issuers` then carries the document's own
 * spelling, which is what its id tokens put in `iss`; only a trailing slash may differ.
 */
export async function discoverOAuthProvider(
  input: DiscoverOAuthProviderInput,
): Promise<OAuthProvider> {
  // Before the fetch: a list the app got wrong is not the issuer's failure.
  const emailDomains =
    input.emailDomains === undefined ? undefined : oauthEmailDomains(input.id, input.emailDomains);
  const url = discoveryUrl(input.issuer);
  // Every `fix:` below puts this URL in a COMMAND position, and `new URL()` keeps `$`, `(`, `)`
  // and backticks in a path — so an issuer one boot mistake away from hostile composes the shell
  // line the framework tells its reader to paste. `renderFixShellArg` passes an ordinary issuer
  // through untouched and substitutes the shape to fill in for anything a shell would read;
  // `renderFixLiteral` is the wrong tool for a command, because its double quotes leave `$(…)`
  // live.
  const target = renderFixShellArg(url, '<issuer>/.well-known/openid-configuration');
  const doFetch: OAuthFetch =
    input.fetch ??
    ((target, init) => globalThis.fetch(target, { ...init, signal: init.signal ?? null }));
  // Screened OUTSIDE the try below, deliberately: `AbortSignal.timeout(NaN)` throws, and the
  // catch around this fetch renders every throw as a provider failure — so a typo in the app's
  // own config read as the identity provider being unreachable.
  const timeoutMs = assertFiniteAuthCount(
    'oauth.discovery.timeoutMs',
    input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    TIMEOUT_CONSEQUENCE,
    1,
  );

  let response: Response;
  try {
    // Through core's `outbound()`: `timeoutMs` bounds the whole call, the ambient request's signal
    // ends it, a GET's 5xx is retried inside that bound (a POST never is), a 3xx is never followed.
    response = await outboundResponse(
      {
        url: url,
        vendor: input.id,
        dial: 'named',
        deadlineMs: timeoutMs,
        method: 'GET',
        headers: { Accept: 'application/json' },
      },
      { fetch: doFetch },
    );
  } catch (error) {
    throw oauthExchangeFailed({
      provider: input.id,
      stage: 'discovery',
      // `renderThrowable`: an injected `fetch` may reject with anything, `instanceof` throws on a
      // value that traps `getPrototypeOf`, and a bare `TypeError` here is an uncoded crash.
      detail: renderThrowable(error),
      fix: `curl -sS -m 5 ${target}`,
    });
  }

  if (!response.ok) {
    throw oauthExchangeFailed({
      provider: input.id,
      stage: 'discovery',
      detail: 'the issuer published no discovery document at the well-known path',
      status: response.status,
      fix: `curl -sS -m 5 ${target}   # then pass the real issuer URL to discoverOAuthProvider({ issuer })`,
    });
  }

  const body: unknown = await response.json().catch(() => undefined);
  if (!isJsonObject(body)) {
    throw oauthExchangeFailed({
      provider: input.id,
      stage: 'discovery',
      detail: 'the discovery document is not a JSON object',
      fix: `curl -sS -m 5 -i ${target}   # the OP's own discovery document is JSON; a login page means the issuer is wrong — pass the real one to discoverOAuthProvider({ issuer })`,
    });
  }

  const issuer = stringOrNull(body, 'issuer');
  const authorizeUrl = stringOrNull(body, 'authorization_endpoint');
  const tokenUrl = stringOrNull(body, 'token_endpoint');
  if (issuer === null || authorizeUrl === null || tokenUrl === null) {
    throw oauthExchangeFailed({
      provider: input.id,
      stage: 'discovery',
      detail:
        'the discovery document is missing issuer, authorization_endpoint or token_endpoint, ' +
        'so no handshake can be built from it',
      fix: `curl -sS -m 5 ${target} | jq '{issuer, authorization_endpoint, token_endpoint}'`,
    });
  }

  if (bareIssuer(issuer) !== bareIssuer(input.issuer)) {
    throw oauthExchangeFailed({
      provider: input.id,
      stage: 'discovery',
      detail:
        `the discovery document declares issuer ${renderCauseValue(issuer)}, and it was fetched ` +
        `for ${renderCauseValue(input.issuer)}, so it is answering for another issuer`,
      fix: `curl -sS -m 5 ${renderFixShellArg(url, '<issuer>/.well-known/openid-configuration')} | jq .issuer`,
    });
  }

  const jwksUri = stringOrNull(body, 'jwks_uri');
  if (jwksUri === null) {
    // Without a key set there is nothing to verify an id token against, and the only remaining
    // trust is the TLS channel to the token endpoint — which is the exemption, not a default.
    throw oauthExchangeFailed({
      provider: input.id,
      stage: 'discovery',
      detail:
        'the discovery document publishes no jwks_uri, so no id token from it can be verified',
      // `renderFixLiteral` and not the shell renderer: this fix is a JS call, where quoting IS
      // the escape. A bare interpolation inside the single quotes it used to carry meant an id
      // holding an apostrophe closed the literal and printed a fix that does not parse.
      fix: `registerOAuthProvider({ id: ${renderFixLiteral(input.id, "'<id>'")}, jwksUri: '<the provider jwks_uri>', ... })   // register this provider by hand, with an explicit jwksUri`,
    });
  }

  const prefix = oauthEnvPrefix(input.id);
  return {
    id: input.id,
    authorizeUrl,
    tokenUrl,
    userInfoUrl: stringOrNull(body, 'userinfo_endpoint'),
    userEmailsUrl: null,
    issuers: [issuer],
    jwksUri,
    scopes: input.scopes ?? ['openid', 'email', 'profile'],
    usesPkce: true,
    usesNonce: true,
    clientIdEnv: input.clientIdEnv ?? `${prefix}_CLIENT_ID`,
    clientSecretEnv: input.clientSecretEnv ?? `${prefix}_CLIENT_SECRET`,
    ...(input.tokenEndpointAuth === undefined
      ? {}
      : { tokenEndpointAuth: input.tokenEndpointAuth }),
    ...(emailDomains === undefined ? {} : { emailDomains }),
  };
}
