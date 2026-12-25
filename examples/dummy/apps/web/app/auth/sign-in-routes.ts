/**
 * Every sign-in leg `apps/web/runtime.ts` mounts: "log in with GitHub" (`./login.ts`'s `start` and
 * `callback`) always, the SAML directory (`./sso-routes.ts`) when the deploy configured one, and in
 * development and test `/auth/sso/dev` — OIDC against the in-process issuer (`./dev-sign-in.ts`).
 * Both front doors share `/auth/sso/:provider`, so its ONE GET mount answers by segment — `corp` is
 * the SAML start, anything else the OAuth start, which 404s a provider Postly never enabled.
 */

import { type Auth, oauthProviderUnknown } from '@ultimat3/auth';
import type { RequestContext, Route, UltimateRequest } from '@ultimat3/http';
import { returnToInvite } from '../orgs/invite-link';
import { DEV_OIDC_PROVIDER, type DevSignInSeams, devSignIn } from './dev-sign-in';
import type { PostlyLoginOptions } from './login';
import { SSO_PROVIDER } from './sign-in-paths';
import { ssoRoutes } from './sso-routes';

type Env = Readonly<Record<string, string | undefined>>;

/** The mount patterns — `oauthLogin`'s own defaults, which `sign-in-routes.test.ts` holds. */
export const SIGN_IN_START_PATH = '/auth/sso/:provider';
export const SIGN_IN_CALLBACK_PATH = '/auth/sso/:provider/callback';

/** Each GET leg's `meta`, read when the router mounts — before the legs are built. */
export const SIGN_IN_START_META = { name: 'auth.sign-in.start', auth: 'public' } as const;
export const OAUTH_CALLBACK_META = { name: 'auth.oauth.callback', auth: 'public' } as const;
/**
 * `oidcDevIdp().authorize`'s own path and meta, restated so the mount builds no issuer and a
 * production role never evaluates `@ultimat3/auth/oidc-dev` (`sign-in-routes.test.ts` pins both).
 */
export const DEV_IDP_AUTHORIZE_PATH = '/_dev/idp/authorize';
export const DEV_IDP_AUTHORIZE_META = {
  name: 'auth.oidc.dev-idp.authorize',
  auth: 'public',
} as const;

/** What a test drives instead of Postly's own `auth` and the provider's real token endpoint. */
export interface SignInSeams {
  readonly auth?: () => Promise<Auth>;
  readonly login?: PostlyLoginOptions;
  /** The development issuer's origin (`./dev-sign-in.ts`); `APP_URL` by default. */
  readonly devOrigin?: DevSignInSeams['origin'];
}

/**
 * The OAuth legs, built on the FIRST request and never at import: `runtime.ts` is loaded by every
 * role, `migrate` included, and `./login.ts`'s `auth` is a `defineAuth()` call. Credentials are
 * read per request from `env` — no `GITHUB_CLIENT_ID` is the same 404 an unknown provider gets.
 */
function lazyLogin(env: Env, seams: SignInSeams) {
  let built: ReturnType<typeof build> | undefined;
  const build = async () => {
    const { auth, postlyLogin } = await import('./login');
    const resolved = seams.auth === undefined ? auth : await seams.auth();
    return postlyLogin(resolved, { env, ...seams.login });
  };
  return () => {
    built ??= build();
    return built;
  };
}

export function signInRoutes(env: Env, seams: SignInSeams = {}): readonly Route[] {
  const login = lazyLogin(env, seams);
  const sso = ssoRoutes(env);
  const samlStart = sso.find((route) => route.method === 'GET');
  // Development and test only. Everywhere else `dev` is a provider Postly never enabled: 404
  // `X_OAUTH_PROVIDER_UNKNOWN`, no redirect anywhere.
  const dev = devSignIn(env, {
    ...(seams.auth === undefined ? {} : { auth: seams.auth }),
    ...(seams.devOrigin === undefined ? {} : { origin: seams.devOrigin }),
  });
  const devLegs = (request: UltimateRequest) => {
    if (request.param('provider') !== DEV_OIDC_PROVIDER) return undefined;
    // Answered HERE, never handed to the GitHub leg: whatever that deploy configured, `dev` is not
    // a provider of it, and the refusal must not depend on GitHub's credentials being set.
    if (dev === undefined) throw oauthProviderUnknown(DEV_OIDC_PROVIDER, ['github', SSO_PROVIDER]);
    return dev.login();
  };
  const start = async (request: UltimateRequest, ctx: RequestContext): Promise<Response> => {
    if (samlStart !== undefined && request.param('provider') === SSO_PROVIDER) {
      return await samlStart.handler(request, ctx);
    }
    const legs = devLegs(request);
    return legs === undefined
      ? await (await login()).start.handle(request.raw, { ip: request.ctx.ip })
      : await (await legs).start.handle(request.raw, { ip: request.ctx.ip });
  };
  const callback = async (request: UltimateRequest): Promise<Response> => {
    const legs = devLegs(request);
    const { callback: leg } = legs === undefined ? await login() : await legs;
    return returnToInvite(request, await leg.handle(request.raw, { ip: request.ctx.ip }));
  };
  return [
    { method: 'GET', path: SIGN_IN_START_PATH, handler: start, meta: SIGN_IN_START_META },
    { method: 'GET', path: SIGN_IN_CALLBACK_PATH, handler: callback, meta: OAUTH_CALLBACK_META },
    // SAML answers with a cross-site POST to the same callback path: its own method, its own meta.
    ...sso
      .filter((route) => route.method !== 'GET')
      .map((acs) => ({
        ...acs,
        handler: async (request: UltimateRequest, ctx: RequestContext) =>
          returnToInvite(request, await acs.handler(request, ctx)),
      })),
    // The development issuer's one browser leg, on this origin. It answers this machine alone —
    // a localhost Host (or this origin's), a direct loopback caller — so it is handed the caller.
    ...(dev === undefined
      ? []
      : [
          {
            method: 'GET' as const,
            path: DEV_IDP_AUTHORIZE_PATH,
            handler: async (request: UltimateRequest) =>
              (await dev.idp()).authorize.handle(request.raw, { ip: request.ctx.ip }),
            meta: DEV_IDP_AUTHORIZE_META,
          },
        ]),
  ];
}
