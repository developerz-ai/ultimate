// Single responsibility: the OAuth handshake as a cookie, for a hand-built leg over `beginOAuth` /
// `completeOAuthLogin`. Same name, same seal, same encoding as `oauthLogin`'s own state cookie
// (`identity-provider-cookie.ts`, `encodeOidcState`), so either leg can be the built-in one: a
// second name once left a built-in start leg and a hand-built callback unable to find each other.

import { readCookie, systemClock } from '@ultimat3/core';
import {
  clearIdentityStateCookie,
  identityStateCookieName,
  openIdentityState,
  sealIdentityState,
  serializeIdentityState,
} from './identity-provider-cookie';
import { decodeOidcState, encodeOidcState } from './identity-provider-oidc';
import type { OAuthHandshake, OAuthProviderId } from './oauth';
import { type HandshakeSealOptions, handshakeTtlMs } from './oauth-cookie';
import { oauthStateInvalid } from './oauth-errors';
import type { RequestLike } from './session';

/**
 * One cookie per provider, because a browser is one cookie jar and a user is allowed two tabs.
 * Under a single shared name, starting a `google` login while a `github` one is mid-flight
 * overwrites the github handshake — and the github callback then opens google's, fails
 * `X_OAUTH_STATE_INVALID` and tells the user to restart the flow that just collided again.
 * The name is the sign-in routes' own: `__Host-x_sso_<provider>`.
 */
export const handshakeCookieName = (provider: OAuthProviderId): string =>
  identityStateCookieName(provider);

export interface HandshakeCookieOptions extends HandshakeSealOptions {
  /**
   * Defaults to `handshakeCookieName(provider)`. Overriding it opts out of the per-provider
   * scoping, so both legs have to pass the same one — a name set on the redirect and defaulted on
   * the callback reads a cookie that is not there.
   */
  readonly name?: string | undefined;
}

/**
 * Set on the redirect. `SameSite=Lax`: the callback is a top-level cross-site GET from the
 * provider, which `Lax` still attaches the cookie to and `Strict` would strip. A provider answering
 * with `response_mode=form_post` POSTs instead, and this cookie would not reach it.
 */
export function handshakeCookie(
  handshake: OAuthHandshake,
  options?: HandshakeCookieOptions,
): string {
  const maxAge = Math.floor(handshakeTtlMs(options) / 1000);
  const clock = options?.clock ?? systemClock;
  const state = encodeOidcState(handshake, clock.now().getTime());
  const sealed = sealIdentityState(handshake.provider, state, { ...options, clock });
  // The handshake already names its provider, so the two legs cannot disagree about the name.
  return serializeIdentityState(handshake.provider, sealed, 'GET', maxAge, options?.name);
}

/**
 * Send this with the callback's response, always — an authorization code is single-use, so the
 * handshake that authorised it must not outlive it. A mismatched attribute set leaves a live twin.
 *
 * `provider` is required: clearing every provider's would cancel a login running in another tab.
 */
export const clearHandshakeCookie = (provider: OAuthProviderId, name?: string): string =>
  clearIdentityStateCookie(provider, 'GET', name);

/** Reads the cookie set on the redirect — by either leg — and returns the handshake. */
export function readHandshakeCookie(
  request: RequestLike,
  provider: OAuthProviderId,
  options?: HandshakeCookieOptions,
): OAuthHandshake {
  const header = request.headers.get('cookie');
  const sealed = readCookie(header, options?.name ?? handshakeCookieName(provider));
  if (sealed === null) {
    throw oauthStateInvalid(provider, 'no handshake cookie arrived with the callback');
  }
  const clock = options?.clock ?? systemClock;
  const state = openIdentityState(sealed, provider, {
    ...options,
    clock,
    ttlMs: handshakeTtlMs(options),
  });
  return decodeOidcState(provider, state).handshake;
}
