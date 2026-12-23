// Single responsibility: `oidcLogin(auth, { issuer, … })` — sign-in through ONE OpenID Connect
// issuer as wiring. A specialisation of `oauthLogin`, never a second path: the two legs, the sealed
// handshake, PKCE, the id-token checks and the session are `oauthLogin`'s own. Who may sign in, and
// as what, stays the app's: `toActor`.
//
// This file adds only what every app wrote around it — discovery on the first request
// (`oidc-discovery.ts`), the provider's registration, its key set, and descriptors that can be
// mounted before any of it ran.

import type { Clock } from '@ultimat3/core';
import { ConfigInvalidError, renderFixShellArg } from '@ultimat3/core';
import type { Auth } from './auth';
import type { AuthRouteCaller } from './identity-provider-route-core';
import type { TokenEndpointAuth } from './oauth';
import { oauthEnvPrefix } from './oauth-discovery';
import type { OAuthClientCredentials, OAuthFetch } from './oauth-exchange';
import type { OAuthGrantContext } from './oauth-grant-context';
import type { OAuthGrants } from './oauth-login';
import { oauthStartPath } from './oauth-paths';
import type { OAuthProfile } from './oauth-profile';
import { stateEmailDomains } from './oauth-registry';
import {
  type AuthRouteDescriptor,
  type OAuthLoginRoutes,
  oauthLogin,
  oauthLoginRefusal,
} from './oauth-route';
import { type DiscoveredIssuer, oidcDiscovery } from './oidc-discovery';
import { callbackPath } from './sign-in-callback-path';

/** `toActor`'s second argument: the proven profile, plus everything `resolveGrants` may read. */
export interface OidcActorContext extends OAuthGrantContext {
  readonly profile: OAuthProfile;
}

/**
 * The app's convention hook: the verified id-token claims → what this person is HERE (roles, org).
 * Called on every sign-in, so a group removed at the IdP is a role lost at the next one. Throw an
 * `UltimateError` to refuse the sign-in; the callback answers it, coded, and mints no session.
 */
export type OidcToActor = (
  claims: Readonly<Record<string, unknown>>,
  context: OidcActorContext,
) => Promise<OAuthGrants> | OAuthGrants;

export interface OidcLoginOptions {
  /** The URL segment and registry id: `/auth/sso/<id>`. Default `'oidc'`. */
  readonly id?: string | undefined;
  /** Empty refuses (`X_CONFIG_INVALID`) at `assertConfigured()` and on each leg — never at import. */
  readonly issuer: string;
  /**
   * Default: the `<ID>_CLIENT_ID` / `<ID>_CLIENT_SECRET` env vars, read per request. Blank refuses
   * where an empty `issuer` does.
   */
  readonly clientId?: string | undefined;
  /** With `clientId` and no secret the client is PUBLIC: none is sent, PKCE is its proof. */
  readonly clientSecret?: string | undefined;
  /**
   * The domains this issuer may vouch for, exactly, as `samlIdentityProvider` takes them: an address
   * outside them is unverified, so it neither links to an account nor creates one. State it whenever
   * the issuer is not your own (a customer's, a partner's). Absent, the issuer signs in new people
   * and those already linked to it, and links to no account another org (one `toActor` does not
   * name) or another provider answers for. Empty or no domain refuses where an empty `issuer` does.
   */
  readonly emailDomains?: readonly string[] | undefined;
  /** Default `['openid', 'email', 'profile']`. */
  readonly scopes?: readonly string[] | undefined;
  /**
   * How a confidential client proves itself at the token endpoint. Default `client_secret_post`;
   * `client_secret_basic` for an issuer that accepts the secret only in the `Authorization` header.
   * A public client (no secret) is always `none`.
   */
  readonly tokenEndpointAuth?: Exclude<TokenEndpointAuth, 'none'> | undefined;
  /**
   * The callback's path pattern, one whole `:provider` segment — the `redirect_uri` the issuer
   * holds. Default `/auth/sso/:provider/callback`. `callback.path` is it with the id filled in.
   */
  readonly redirectPath?: string | undefined;
  /** Omit it and a first-time user has no roles and no org: every `can()` denies them. */
  readonly toActor?: OidcToActor | undefined;
  readonly successPath?: string | undefined;
  readonly mfaPath?: string | undefined;
  /** The origin the issuer redirects back to. Default `APP_URL`; never the request's `Host`. */
  readonly baseUrl?: string | undefined;
  /** Default `SESSION_SECRET`. Seals the handshake across the two requests. */
  readonly secret?: string | undefined;
  readonly clientIp?: ((request: Request) => string | null | undefined) | undefined;
  /** Injected in tests and by `oidcDevIdp().fetch`; production uses the global. */
  readonly fetch?: OAuthFetch | undefined;
  readonly timeoutMs?: number | undefined;
  /** The key set's cache clock. Default: the live one. */
  readonly clock?: Clock | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface OidcLogin {
  readonly id: string;
  /** `GET /auth/sso/<id>`: mountable at once; the issuer is discovered by the first request. */
  readonly start: AuthRouteDescriptor;
  /** `GET` the redirect path, id filled in. */
  readonly callback: AuthRouteDescriptor;
  /**
   * The boot guard: throws `X_CONFIG_INVALID` for an unset issuer, a blank `clientId` or a bad
   * `emailDomains`. No network.
   */
  assertConfigured(): void;
  /** Discovery, shared by every concurrent caller. A failure is asked again; from the third in a row, after a wait. */
  ready(): Promise<DiscoveredIssuer>;
}

function credentialsOf(options: OidcLoginOptions): OAuthClientCredentials | undefined {
  if (options.clientId === undefined) return undefined;
  const isPublic = options.clientSecret === undefined || options.clientSecret === '';
  // Stated on the credentials, never left to the registered provider: an id discovered earlier in
  // this process keeps the method it was registered with, and this call's client is this call's.
  const tokenEndpointAuth: TokenEndpointAuth = isPublic
    ? 'none'
    : (options.tokenEndpointAuth ?? 'client_secret_post');
  return {
    clientId: options.clientId,
    clientSecret: options.clientSecret ?? '',
    tokenEndpointAuth,
  };
}

/** The app's `Auth`, or a thunk asked on the first request — async, for one built by a lazy import. */
export type OidcAuthSource = Auth | (() => Auth | Promise<Auth>);

export function oidcLogin(auth: OidcAuthSource, options: OidcLoginOptions): OidcLogin {
  const id = options.id ?? 'oidc';
  // Judged here, at the call: a pattern no router can mount must not wait for the first sign-in.
  const back = callbackPath(options.redirectPath);
  // Now, not at its first sign-in: until then nothing in this process says what the issuer proves.
  stateEmailDomains(id, options.emailDomains);
  const credentials = credentialsOf(options);
  const discovery = oidcDiscovery({
    id,
    issuer: options.issuer,
    scopes: options.scopes,
    // Env-backed credentials are read per request, so the method rides on the provider instead.
    tokenEndpointAuth: credentials?.tokenEndpointAuth ?? options.tokenEndpointAuth,
    emailDomains: options.emailDomains,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
    clock: options.clock,
  });
  const { toActor } = options;
  const assertConfigured = (): void => {
    discovery.assertConfigured();
    if (options.clientId === undefined || options.clientId.trim() !== '') return;
    const key = renderFixShellArg(`${oauthEnvPrefix(id)}_CLIENT_ID`, '<ID>_CLIENT_ID');
    throw new ConfigInvalidError({
      cause: `the OIDC sign-in ${id} was given a blank clientId, so its issuer would be asked to sign people in to no client`,
      fix: `export ${key}='<the client id>'   # the issuer's client for this app; oidcLogin(auth, { issuer }) reads it with no clientId option, in this role's environment; then restart it`,
      meta: { provider: id, option: 'clientId' },
    });
  };

  // One build shared by every concurrent first request, so a lazy `auth` is asked once; a failed
  // build is forgotten, and the next request tries again.
  let legs: Promise<OAuthLoginRoutes> | undefined;
  const routes = (): Promise<OAuthLoginRoutes> => {
    legs ??= build().catch((error: unknown) => {
      legs = undefined;
      throw error;
    });
    return legs;
  };
  const build = async (): Promise<OAuthLoginRoutes> => {
    assertConfigured();
    const { keys } = await discovery.ready();
    const base = typeof auth === 'function' ? await auth() : auth;
    // Calling `oidcLogin` IS enabling this provider: `defineAuth({ providers })` need not repeat it.
    // Descriptors, never a spread: `limiter`, `orgLimiter` and `totpReplay` are getters the boot
    // fills after this may have run, and a spread would keep this process's memory ones for life.
    const enabled: Auth = base.providers.includes(id)
      ? base
      : Object.freeze(
          Object.defineProperties({} as Auth, {
            ...Object.getOwnPropertyDescriptors(base),
            providers: { value: Object.freeze([...base.providers, id]), enumerable: true },
          }),
        );
    return oauthLogin(enabled, {
      credentials,
      scopes: options.scopes,
      callbackPath: back.pattern,
      successPath: options.successPath,
      mfaPath: options.mfaPath,
      baseUrl: options.baseUrl,
      secret: options.secret,
      clientIp: options.clientIp,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
      env: options.env,
      // The discovered set, never token-endpoint TLS: a forged token is refused, not believed.
      idTokenKeys: (provider) => (provider === id ? keys : undefined),
      emailDomains: (provider) => (provider === id ? options.emailDomains : undefined),
      ...(toActor === undefined
        ? {}
        : {
            resolveGrants: (profile, context) =>
              toActor(context.idTokenClaims ?? {}, Object.freeze({ ...context, profile })),
          }),
    });
  };

  const leg = (which: 'start' | 'callback', path: string): AuthRouteDescriptor => {
    const name = `auth.oidc.${id}.${which}`;
    return Object.freeze({
      method: 'GET' as const,
      path,
      name,
      auth: 'public' as const,
      meta: Object.freeze({ name, auth: 'public' as const }),
      async handle(request: Request, caller?: AuthRouteCaller): Promise<Response> {
        let ready: OAuthLoginRoutes;
        try {
          ready = await routes();
        } catch (error) {
          // The handshake cookie is left alone: nothing proved this request is its browser's.
          return oauthLoginRefusal(error);
        }
        return await ready[which].handle(request, caller);
      },
    });
  };

  return Object.freeze({
    id,
    start: leg('start', oauthStartPath(id)),
    callback: leg('callback', back.pathFor(id)),
    assertConfigured,
    ready: discovery.ready,
  });
}
