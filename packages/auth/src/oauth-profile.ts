// Single responsibility: one normalised identity out of whichever surface the provider offers.
// The rule is single: claims from a verified id token when there is one, the userinfo endpoint
// when there is not. `emailVerified` is carried honestly rather than assumed — it is what
// decides whether this login may attach itself to an existing account by address.

import {
  isJsonObject,
  logger,
  renderFixLiteral,
  renderFixShellArg,
  renderThrowable,
} from '@ultimat3/core';
import { outboundResponse } from '@ultimat3/core/outbound';
import { isTrustedAddress } from './email-domain-trust';
import { idTokenEmailVerified, isVerifiedFlag } from './id-token';
import type { OAuthProviderId } from './oauth';
import { oauthExchangeFailed, restartAt } from './oauth-errors';
import {
  OAUTH_USER_AGENT,
  type OAuthFetch,
  type OAuthTokens,
  providerDetail,
} from './oauth-exchange';
import { oauthEmailDomains, providerFor } from './oauth-registry';
import { assertFiniteAuthCount } from './policy-numbers';

/** Named in the refusal above the one `fetch` this file makes. */
const TIMEOUT_CONSEQUENCE =
  'AbortSignal.timeout throws a bare TypeError on it, several frames below the option that set it, so the leg fails with an error that names neither this package nor the option';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface OAuthProfile {
  readonly provider: OAuthProviderId;
  /** The provider's own stable id (`sub`, or GitHub's numeric id). Never the email. */
  readonly providerAccountId: string;
  readonly email: string | null;
  /** Only a provider-asserted verification counts. Defaults to false, never to true. */
  readonly emailVerified: boolean;
  readonly name: string | null;
  /**
   * The domains the app said this provider may vouch for (`emailDomains`), when it said so: past
   * it, `emailVerified` is true only inside them. Absent on a provider the app registered, the
   * address links to no account another org or another provider answers for.
   */
  readonly emailDomains?: readonly string[] | undefined;
}

export interface OAuthProfileOptions {
  /** This call's `emailDomains`, over the ones the provider was registered with. */
  readonly emailDomains?: readonly string[] | undefined;
  readonly fetch?: OAuthFetch | undefined;
  readonly timeoutMs?: number | undefined;
}

interface GithubEmail {
  readonly email: string;
  readonly primary: boolean;
  readonly verified: boolean;
}

const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

async function getJson(
  provider: OAuthProviderId,
  url: string,
  accessToken: string,
  options: OAuthProfileOptions,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; detail: string }> {
  const doFetch: OAuthFetch =
    options.fetch ??
    ((input, init) => globalThis.fetch(input, { ...init, signal: init.signal ?? null }));
  // Screened OUTSIDE the try below, deliberately: `AbortSignal.timeout(NaN)` throws, and the
  // catch around this fetch renders every throw as a provider failure — so a typo in the app's
  // own config read as the identity provider being unreachable.
  const timeoutMs = assertFiniteAuthCount(
    'oauth.profile.timeoutMs',
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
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
        vendor: provider,
        dial: 'named',
        deadlineMs: timeoutMs,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': OAUTH_USER_AGENT,
        },
      },
      { fetch: doFetch },
    );
  } catch (error) {
    // `renderThrowable`, never `error.message` behind an `instanceof`: `fetch` is INJECTED here,
    // so the rejection is whatever a driver or a proxy threw — and `instanceof` runs the value's
    // own `getPrototypeOf` trap, which would replace this coded refusal with a bare `TypeError`
    // raised from inside the catch that exists to raise it. Same rule as `@ultimat3/cache`.
    //
    // LOGGED, never published: `oauth-route.ts` serves this cause to whoever typed the callback
    // URL, and a rejection from an injected fetch is a server's internals — a pool DSN, an
    // internal address. The same split `oauth-exchange.ts` makes on the token leg.
    logger.error('auth.oauth.userinfo_fetch_failed', {
      provider,
      url,
      detail: renderThrowable(error),
    });
    throw oauthExchangeFailed({
      provider,
      stage: 'userinfo',
      detail:
        `nothing left this host for ${url} (egress, DNS or TLS); the reason is in this process ` +
        'log under auth.oauth.userinfo_fetch_failed. Restart the flow once it does',
      // The endpoint reaches the registry from `discoverOAuthProvider` — the OP's own document —
      // so it is REMOTE text, and this line is a command a reader pastes: `$(…)` and a backtick
      // substitute before `curl` is reached. `renderFixShellArg` passes an ordinary endpoint
      // through and substitutes the shape for anything a shell would read; the URL itself is in
      // the `detail` above, which is prose nobody pastes.
      fix: `curl -sS -m 5 -o /dev/null ${renderFixShellArg(url, '<the userinfo endpoint the cause names>')}`,
    });
  }
  if (!response.ok) {
    return { ok: false, status: response.status, detail: await providerDetail(response) };
  }
  return { ok: true, body: await response.json().catch(() => undefined) };
}

/** GitHub keeps a private primary address off the profile; this is where it actually lives. */
async function githubPrimaryEmail(
  url: string,
  accessToken: string,
  options: OAuthProfileOptions,
): Promise<GithubEmail | null> {
  const result = await getJson('github', url, accessToken, options);
  if (!result.ok) {
    logger.warn('auth.oauth.github_emails_unavailable', {
      status: result.status,
      detail: result.detail,
    });
    return null;
  }
  const entries = Array.isArray(result.body) ? result.body : [];
  const verified = entries.filter(
    (entry): entry is GithubEmail =>
      isJsonObject(entry) &&
      typeof entry['email'] === 'string' &&
      entry['verified'] === true &&
      typeof entry['primary'] === 'boolean',
  );
  return verified.find((entry) => entry.primary) ?? verified[0] ?? null;
}

/**
 * The provider's userinfo answer, whole: every claim, the ones `OAuthProfile` names and the ones it
 * does not. Shared by the profile below and by `resolveGrants`' `userinfo()` (#670), so the two
 * reads refuse the same three failures with the same codes — one endpoint, one reader.
 */
export async function userinfoBody(
  provider: OAuthProviderId,
  tokens: OAuthTokens,
  options: OAuthProfileOptions,
): Promise<Record<string, unknown>> {
  const config = providerFor(provider);
  const url = config.userInfoUrl;
  if (url === null) {
    throw oauthExchangeFailed({
      provider,
      stage: 'userinfo',
      detail: `${provider} publishes no userinfo endpoint and its id token carried no identity`,
      fix: `beginOAuth({ provider: ${renderFixLiteral(provider, "'<id>'")}, clientId, redirectUri, scopes: ['email', ...providerFor(${renderFixLiteral(provider, "'<id>'")}).scopes] })   // request the email scope, then ${restartAt(provider)}`,
    });
  }

  const result = await getJson(provider, url, tokens.accessToken, options);
  if (!result.ok) {
    throw oauthExchangeFailed({
      provider,
      stage: 'userinfo',
      detail: result.detail,
      status: result.status,
      fix: `providerFor(${renderFixLiteral(provider, "'<id>'")}).scopes   // confirm the ${provider} app still grants each one, then ${restartAt(provider)}`,
    });
  }
  if (!isJsonObject(result.body)) {
    throw oauthExchangeFailed({
      provider,
      stage: 'userinfo',
      detail: 'the userinfo endpoint answered 200 with a body that is not a JSON object',
      fix: `curl -sS -m 5 -H 'authorization: Bearer <access token>' ${renderFixShellArg(url, '<the provider userinfo endpoint>')}   # the real userinfo endpoint answers a JSON object; HTML means a proxy or a login page`,
    });
  }
  return result.body;
}

/** GitHub's id is a number; OIDC's `sub` is a string. Both are stable, so both are accepted. */
export function userinfoAccountId(body: Readonly<Record<string, unknown>>): string {
  const rawId = body['sub'] ?? body['id'];
  return typeof rawId === 'number' ? String(rawId) : typeof rawId === 'string' ? rawId : '';
}

/** A profile, and the userinfo body it was read from when it was read from one. */
export interface OAuthProfileRead {
  readonly profile: OAuthProfile;
  /** `null` when the id token answered alone and no userinfo request was made. */
  readonly userinfo: Record<string, unknown> | null;
}

async function fromUserInfo(
  provider: OAuthProviderId,
  tokens: OAuthTokens,
  options: OAuthProfileOptions,
): Promise<OAuthProfileRead> {
  const config = providerFor(provider);
  const body = await userinfoBody(provider, tokens, options);
  const providerAccountId = userinfoAccountId(body);
  if (providerAccountId === '') {
    throw oauthExchangeFailed({
      provider,
      stage: 'userinfo',
      detail: 'the profile carried no stable account id',
      fix: `providerFor(${renderFixLiteral(provider, "'<id>'")}).scopes   // confirm the ${provider} app requests each one, then ${restartAt(provider)}`,
    });
  }

  let email = stringOrNull(body['email']);
  let emailVerified = isVerifiedFlag(body['email_verified']);

  if (config.userEmailsUrl !== null) {
    const primary = await githubPrimaryEmail(config.userEmailsUrl, tokens.accessToken, options);
    if (primary !== null) {
      email = primary.email;
      emailVerified = true;
    }
  }

  const profile: OAuthProfile = {
    provider,
    providerAccountId,
    email,
    emailVerified,
    name: stringOrNull(body['name']) ?? stringOrNull(body['login']),
  };
  return { profile, userinfo: body };
}

/**
 * The id token is preferred because it was verified during the exchange and costs no round
 * trip. Userinfo is the fallback for a provider that issues no id token (GitHub) and for the
 * narrowed-scope case where the token identifies a subject but carries no address.
 */
export async function oauthProfile(
  provider: OAuthProviderId,
  tokens: OAuthTokens,
  options: OAuthProfileOptions = {},
): Promise<OAuthProfile> {
  return (await readOAuthProfile(provider, tokens, options)).profile;
}

/**
 * `oauthProfile`, keeping the userinfo body it fetched — so `resolveGrants`' `userinfo()` hands
 * that body back instead of asking the provider a second time in the same login (#670).
 */
export async function readOAuthProfile(
  provider: OAuthProviderId,
  tokens: OAuthTokens,
  options: OAuthProfileOptions = {},
): Promise<OAuthProfileRead> {
  const read = await readClaimed(provider, tokens, options);
  const stated = options.emailDomains ?? providerFor(provider).emailDomains;
  if (stated === undefined) return read;
  const emailDomains = oauthEmailDomains(provider, stated);
  const { email, emailVerified } = read.profile;
  // Narrows what the provider verified, never widens it: an issuer that says an address of its own
  // domain is unverified (an open sign-up on a company's IdP) is believed.
  const vouched = emailVerified && email !== null && isTrustedAddress(email, new Set(emailDomains));
  return { ...read, profile: { ...read.profile, emailVerified: vouched, emailDomains } };
}

/** The identity as the provider put it, before `emailDomains` is applied. */
async function readClaimed(
  provider: OAuthProviderId,
  tokens: OAuthTokens,
  options: OAuthProfileOptions,
): Promise<OAuthProfileRead> {
  const claims = tokens.claims;
  if (claims === null) return await fromUserInfo(provider, tokens, options);

  const email = stringOrNull(claims.email);
  const userInfoUrl = providerFor(provider).userInfoUrl;
  if (email === null && userInfoUrl !== null) {
    const read = await fromUserInfo(provider, tokens, options);
    // Two surfaces, one identity — or this is not that identity. Overwriting the subject and
    // keeping the address would link the account on an address belonging to whoever the second
    // call described, so a disagreement ends the handshake instead of being reconciled.
    if (read.profile.providerAccountId !== claims.sub) {
      throw oauthExchangeFailed({
        provider,
        stage: 'userinfo',
        detail: 'the userinfo subject is not the subject of the verified id token',
        fix: `curl -sS -m 5 -H 'authorization: Bearer <access token>' ${renderFixShellArg(userInfoUrl, '<the provider userinfo endpoint>')} | jq .sub   # must equal the id token's sub — a different one means a proxy rewrites it`,
      });
    }
    return read;
  }

  const profile: OAuthProfile = {
    provider,
    providerAccountId: claims.sub,
    email,
    emailVerified: email !== null && idTokenEmailVerified(claims),
    name: stringOrNull(claims.name),
  };
  return { profile, userinfo: null };
}
