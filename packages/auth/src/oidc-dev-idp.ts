// Single responsibility: an OpenID Connect issuer IN THIS PROCESS, for development and tests —
// discovery, key set, token and userinfo behind one injected `fetch`, and the one leg a browser
// visits (authorize) as a route on the app's own origin. Refused outside development and test: it
// signs in whoever asks.
//
// The id token is really ES256-signed and the code really PKCE-bound, so `oidcLogin`'s state,
// nonce, signature and expiry checks run as they do against a real IdP. Public as
// `@ultimat3/auth/oidc-dev`, never on the barrel: no production role loads it.

import type { Clock } from '@ultimat3/core';
import { ConfigInvalidError, isLocal, liveClock, trimTrailingSlashes } from '@ultimat3/core';
import { pkceChallenge } from './oauth';
import type { OAuthFetch } from './oauth-exchange';
import type { AuthRouteCaller, AuthRouteDescriptor } from './oauth-route';
import { devIdpCallerRefusal } from './oidc-dev-idp-caller';
import { oidcDevStore } from './oidc-dev-store';
import type { OidcLoginOptions } from './oidc-login';
import { base64Url, randomToken } from './tokens';

/** Every development IdP path sits under this, on the app's own origin. */
export const OIDC_DEV_IDP_PATH = '/_dev/idp';

/** Who the development IdP signs in, and what it says about them. */
export interface OidcDevUser {
  readonly sub: string;
  readonly email: string;
  /** Default `true`. */
  readonly emailVerified?: boolean | undefined;
  readonly name?: string | undefined;
  /** Extra claims — groups, roles: what `toActor` reads — on the id token and userinfo alike. */
  readonly claims?: Readonly<Record<string, unknown>> | undefined;
}

export interface OidcDevIdpOptions {
  /** The app's own origin (`http://localhost:3000`); the issuer is `<origin>/_dev/idp`. */
  readonly origin: string;
  /** Default `dev-client`. */
  readonly clientId?: string | undefined;
  /** Who consents, asked per authorize request (a persona cookie, a query). Default: one dev user. */
  readonly user?: OidcDevUser | ((request: Request) => OidcDevUser) | undefined;
  readonly clock?: Clock | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface OidcDevIdp {
  readonly issuer: string;
  readonly clientId: string;
  /** `oidcLogin(auth, { fetch })`: discovery, keys, token and userinfo, all in memory. */
  readonly fetch: OAuthFetch;
  /**
   * `oidcLogin(auth, { id, toActor, ...idp.loginOptions })`: this issuer, its client and transport,
   * the origin, and a per-process handshake secret — so development needs no `APP_URL`, no
   * `SESSION_SECRET` and no client registered anywhere.
   */
  readonly loginOptions: Required<
    Pick<OidcLoginOptions, 'issuer' | 'clientId' | 'fetch' | 'baseUrl' | 'secret'>
  >;
  /**
   * Mount it, passing the caller: `authorize.handle(request.raw, { ip: request.ctx.ip })`. The
   * authorize leg consents at once and redirects to the callback — for this machine only: a relay
   * header, a non-loopback caller or a foreign Host is a 403 `X_FORBIDDEN`.
   */
  readonly authorize: AuthRouteDescriptor;
  /** Signs with a new key from now on; `publish: false` keeps it out of the key set. */
  rotateKey(options?: { readonly publish?: boolean | undefined }): Promise<void>;
}

interface Grant {
  readonly user: OidcDevUser;
  readonly nonce: string;
  readonly challenge: string;
  readonly redirectUri: string;
}

interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly jwk: JsonWebKey;
}

interface PublishedKey {
  readonly kid: string;
  readonly jwk: JsonWebKey;
  /** `clock.monotonic()` when a newer key took over signing; absent while it signs. */
  readonly retiredAt?: number;
}

const DEFAULT_USER: OidcDevUser = {
  sub: 'dev-user-1',
  email: 'dev@example.test',
  name: 'Dev User',
};
const ID_TOKEN_SECONDS = 300;
/** How long a code nobody exchanged stays good: a browser redirect, never a minute. */
const CODE_SECONDS = 60;

const encoder = new TextEncoder();
const segment = (value: unknown): string => base64Url(encoder.encode(JSON.stringify(value)));
const refuse = (error: string, status: number): Response => Response.json({ error }, { status });

async function signingKey(kid: string): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk };
}

export function oidcDevIdp(options: OidcDevIdpOptions): OidcDevIdp {
  if (!isLocal({ env: options.env, fallback: 'production' })) {
    throw new ConfigInvalidError({
      cause:
        'oidcDevIdp() was called outside development and test: it issues a signed id token to whoever opens its authorize URL, so every visitor of this deployment could sign in as its development user',
      fix: "const idp = isLocal({ fallback: 'production' }) ? oidcDevIdp({ origin }) : undefined;   // build it in development and test only; everywhere else pass the real issuer: oidcLogin(auth, { issuer })",
      meta: { factory: 'oidcDevIdp' },
    });
  }
  // Every redirect, the issuer and the caller's Host are judged against it: absolute http(s), a
  // path allowed (a mounted app, as before), no query, hash or credentials — those swallowed
  // `/_dev/idp` (#1811).
  const parsed = URL.parse(options.origin);
  const bare =
    parsed !== null &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.username === '' &&
    parsed.password === '' &&
    !/[?#]/.test(options.origin);
  if (!bare) {
    throw new ConfigInvalidError({
      // The value is never echoed: a URL refused for carrying credentials would print them.
      cause: `oidcDevIdp() was given an origin that is not an absolute http(s) URL free of a query, a hash and credentials, so its issuer, its redirects and the Host it answers have nothing to stand on`,
      fix: "oidcDevIdp({ origin: 'http://localhost:3000' })   // the app's own absolute URL, as APP_URL names it, with no query or hash",
      meta: { factory: 'oidcDevIdp' },
    });
  }
  const origin = `${parsed.origin}${trimTrailingSlashes(parsed.pathname)}`;
  const issuer = `${origin}${OIDC_DEV_IDP_PATH}`;
  const clientId = options.clientId ?? 'dev-client';
  const clock = options.clock ?? liveClock;
  const codes = oidcDevStore<Grant>(clock, CODE_SECONDS * 1000);
  // An access token answers userinfo for as long as the `expires_in` it was issued with.
  const tokens = oidcDevStore<OidcDevUser>(clock, ID_TOKEN_SECONDS * 1000);
  // Public halves only: the private key lives in `signer` alone. A retired one answers the key set
  // until every token it signed has expired, then goes — rotation for days stays one or two keys.
  let published: PublishedKey[] = [];
  let signer: Promise<SigningKey> | undefined;
  let generation = 0;

  const live = (): PublishedKey[] => {
    const at = clock.monotonic();
    published = published.filter(
      (key) => key.retiredAt === undefined || at - key.retiredAt < ID_TOKEN_SECONDS * 1000,
    );
    return published;
  };
  const mint = async (publish: boolean): Promise<SigningKey> => {
    generation += 1;
    const key = await signingKey(`dev-key-${generation}`);
    const at = clock.monotonic();
    published = live().map((one) =>
      one.retiredAt === undefined ? { ...one, retiredAt: at } : one,
    );
    if (publish) published.push({ kid: key.kid, jwk: key.jwk });
    return key;
  };
  const current = (): Promise<SigningKey> => {
    signer ??= mint(true);
    return signer;
  };

  const profile = (user: OidcDevUser): Record<string, unknown> => ({
    sub: user.sub,
    email: user.email,
    email_verified: user.emailVerified ?? true,
    ...(user.name === undefined ? {} : { name: user.name }),
    ...user.claims,
  });

  const sign = async (claims: Record<string, unknown>): Promise<string> => {
    const key = await current();
    const body = `${segment({ alg: 'ES256', kid: key.kid, typ: 'JWT' })}.${segment(claims)}`;
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key.privateKey,
      encoder.encode(body),
    );
    return `${body}.${base64Url(new Uint8Array(signature))}`;
  };

  const token = async (init: RequestInit): Promise<Response> => {
    const form = new URLSearchParams(String(init.body));
    const code = form.get('code') ?? '';
    // Single-use, spent whatever the outcome — as a real token endpoint spends it.
    const grant = codes.take(code);
    if (grant === undefined) return refuse('invalid_grant', 400);
    if (form.get('client_id') !== clientId) return refuse('invalid_client', 401);
    if (form.get('redirect_uri') !== grant.redirectUri) return refuse('invalid_grant', 400);
    if (pkceChallenge(form.get('code_verifier') ?? '') !== grant.challenge) {
      return refuse('invalid_grant', 400);
    }
    const accessToken = randomToken(16);
    tokens.put(accessToken, grant.user);
    const now = Math.floor(clock.now().getTime() / 1000);
    const idToken = await sign({
      iss: issuer,
      aud: clientId,
      iat: now,
      exp: now + ID_TOKEN_SECONDS,
      nonce: grant.nonce,
      ...profile(grant.user),
    });
    return Response.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ID_TOKEN_SECONDS,
      id_token: idToken,
    });
  };

  const userinfo = (init: RequestInit): Response => {
    const bearer = (new Headers(init.headers).get('authorization') ?? '').replace(/^Bearer /, '');
    const user = tokens.get(bearer);
    return user === undefined ? refuse('invalid_token', 401) : Response.json(profile(user));
  };

  const fetch: OAuthFetch = async (input, init) => {
    if (!input.startsWith(`${issuer}/`)) return refuse('not_found', 404);
    const path = new URL(input).pathname.slice(new URL(issuer).pathname.length);
    if (path === '/.well-known/openid-configuration') {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
      });
    }
    if (path === '/jwks') {
      await current();
      const keys = live().map((key) => ({ ...key.jwk, kid: key.kid, alg: 'ES256', use: 'sig' }));
      return Response.json({ keys });
    }
    if (path === '/token') return await token(init);
    if (path === '/userinfo') return userinfo(init);
    return refuse('not_found', 404);
  };

  const handle = async (request: Request, caller?: AuthRouteCaller): Promise<Response> => {
    // Before any code is minted: it consents for whoever asks, so only this machine may ask.
    const refused = devIdpCallerRefusal(request, origin, caller);
    if (refused !== undefined) return refused;
    const query = new URL(request.url).searchParams;
    const redirectUri = query.get('redirect_uri') ?? '';
    // Its own origin only: even a development IdP is not an open redirect.
    if (query.get('client_id') !== clientId || !redirectUri.startsWith(`${origin}/`)) {
      return refuse('invalid_request', 400);
    }
    const code = randomToken(16);
    codes.put(code, {
      user:
        typeof options.user === 'function' ? options.user(request) : (options.user ?? DEFAULT_USER),
      nonce: query.get('nonce') ?? '',
      challenge: query.get('code_challenge') ?? '',
      redirectUri,
    });
    const callback = new URL(redirectUri);
    callback.searchParams.set('code', code);
    callback.searchParams.set('state', query.get('state') ?? '');
    return new Response(null, {
      status: 302,
      headers: { location: callback.toString(), 'cache-control': 'no-store' },
    });
  };

  const name = 'auth.oidc.dev-idp.authorize';
  return Object.freeze({
    issuer,
    clientId,
    fetch,
    loginOptions: Object.freeze({
      issuer,
      clientId,
      fetch,
      baseUrl: origin,
      secret: randomToken(32),
    }),
    authorize: Object.freeze({
      method: 'GET' as const,
      path: `${OIDC_DEV_IDP_PATH}/authorize`,
      name,
      auth: 'public' as const,
      meta: Object.freeze({ name, auth: 'public' as const }),
      handle,
    }),
    async rotateKey(rotation?: { readonly publish?: boolean | undefined }): Promise<void> {
      const next = mint(rotation?.publish ?? true);
      signer = next;
      await next;
    },
  });
}
