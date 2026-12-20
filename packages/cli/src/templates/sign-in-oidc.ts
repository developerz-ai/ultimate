// `x g sign-in --oidc <provider>`: WIRING over `oidcLogin` — the provider's id, its issuer env key,
// the two legs mounted on `runtime.routes`, and the page linking the first. Discovery, PKCE, the
// sealed handshake and the account link are the framework's; which IdP claim means which role stays
// the app's (`toActor`). The second factor's leg is `sign-in-oidc-mfa.ts`'s.

// The literal the generated tests pin comes from auth itself, so the scaffold cannot drift from it.
import { oauthStartPath } from '@ultimat3/auth';
import { catalogJson } from './catalog-json';
import { catalogPath } from './locales';
import type { GeneratedFile } from './naming';
import { OIDC_MFA_IMPORT, OIDC_MFA_OPTION, oidcSecondFactorFiles } from './sign-in-oidc-mfa';
import {
  SIGN_IN_CATALOG,
  type SignInForm,
  type SignInTemplateOptions,
  signInPageSource,
  signInPageTest,
} from './sign-in-pages';
import { SECOND_FACTOR_CATALOG } from './sign-in-password';
import { OIDC_RUNTIME_ROUTES } from './sign-in-runtime';
import { AUTH_DIR, sharedSignInFiles } from './sign-in-shared';

/** `bigco-sso` → `BIGCO_SSO`: the prefix `discoverOAuthProvider` derives its two env keys from. */
export const oidcEnvPrefix = (provider: string): string =>
  provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/** The settings an OIDC sign-in cannot run without, in the order `x env example` should list. */
export const oidcSignInEnv = (provider: string): readonly string[] => {
  const prefix = oidcEnvPrefix(provider);
  return [
    `${prefix}_ISSUER`,
    `${prefix}_CLIENT_ID`,
    `${prefix}_CLIENT_SECRET`,
    'SESSION_SECRET',
    'APP_URL',
  ];
};

/** The development issuer's origin, spliced into every generated file that names it: one reading. */
const DEV_ORIGIN_EXPR = `process.env.APP_URL?.trim() || \`http://localhost:\${process.env.PORT ?? '3000'}\``;

const oidcSource = (
  provider: string,
): string => `// Sign-in through ${provider}, an OpenID Connect issuer. \`oidcLogin\` is the mechanism: discovery on
// the FIRST sign-in (never at import — an IdP that is down costs a sign-in, not a deploy), PKCE, the
// sealed handshake, the id-token checks and the session. This file is the wiring, and \`toActor\`.
import { type OAuthGrants, oidcLogin } from '@ultimat3/auth';
import { isLocal } from '@ultimat3/core';
import { appAuth } from './auth';
${OIDC_MFA_IMPORT}
import { AFTER_SIGN_IN } from './sign-in-flow';

export const OIDC_PROVIDER = '${provider}';
export const OIDC_ISSUER_ENV = '${oidcEnvPrefix(provider)}_ISSUER';

/**
 * Who a signed-in person IS here — \`{ roles, orgId }\` — from the issuer's verified claims, on every
 * sign-in. This app's to write: \`{}\` leaves a first-time user with no roles and no org, so every
 * \`can()\` denies them. Throw a coded error to refuse someone. An MFA user finishes at \`mfaPath\`.
 */
export const toActor = (_claims: Readonly<Record<string, unknown>>): OAuthGrants => ({});

const issuer = (process.env[OIDC_ISSUER_ENV] ?? '').trim();
const DEV_ORIGIN = ${DEV_ORIGIN_EXPR};
/** No issuer set, in development and test: the in-process one, so a fresh clone signs in. Loaded
 * inside the branch: a production role never evaluates an issuer that signs in anyone. */
export const devIdp =
  issuer === '' && isLocal({ fallback: 'production' })
    ? (await import('@ultimat3/auth/oidc-dev')).oidcDevIdp({ origin: DEV_ORIGIN })
    : undefined;

/** The client is \`${oidcEnvPrefix(provider)}_CLIENT_ID\` / \`_CLIENT_SECRET\`, read per request. */
export const oidc = oidcLogin(appAuth, {
  id: OIDC_PROVIDER,
  issuer,
  toActor,
  successPath: AFTER_SIGN_IN,
  ${OIDC_MFA_OPTION}
  ...devIdp?.loginOptions,
});

/** The start leg (\`${oauthStartPath(provider)}\`), and the callback: its mount AND the \`redirect_uri\`. */
export const OIDC_START_PATH = oidc.start.path;
export const OIDC_CALLBACK_PATH = oidc.callback.path;
`;

const oidcTest = (
  provider: string,
): string => `// The provider's names, and the one rule discovery keeps: nothing is fetched at import.
import { hasOAuthProvider } from '@ultimat3/auth';
import { expect, unitTest } from '@ultimat3/testing';
import { OIDC_ISSUER_ENV, OIDC_PROVIDER, OIDC_START_PATH, oidc, toActor } from './oidc';

unitTest('the provider, its issuer key and its start path are spelled once', () => {
  expect(OIDC_PROVIDER).toBe('${provider}');
  expect(OIDC_ISSUER_ENV).toBe('${oidcEnvPrefix(provider)}_ISSUER');
  expect(OIDC_START_PATH).toBe('${oauthStartPath(provider)}');
  expect(oidc.id).toBe(OIDC_PROVIDER);
  // Importing this module registered nothing: the first sign-in does.
  expect(hasOAuthProvider(OIDC_PROVIDER)).toBe(false);
});

unitTest('toActor answers grants for any claims — replace this with the app own mapping', () => {
  expect(toActor({ sub: 'someone' })).toEqual({});
});
`;

const routesSource =
  (): string => `// The OIDC legs as plain HTTP routes (\`runtime.ts\` hands them to both boots), not actions: the
// provider fixes the callback's shape. Path and meta are the leg's own: mount = \`redirect_uri\`.
import type { AuthRouteDescriptor } from '@ultimat3/auth';
import type { Route } from '@ultimat3/http';
import { devIdp, oidc } from './oidc';
import { thisMachineOnly } from './this-machine';

const mount = (leg: AuthRouteDescriptor): Route => ({
  method: leg.method,
  path: leg.path,
  meta: leg.meta,
  handler: (request) => leg.handle(request.raw, { ip: request.ctx.ip }),
});

export const signInRoutes: readonly Route[] = [
  mount(oidc.start),
  mount(oidc.callback),
  ...(devIdp === undefined ? [] : [thisMachineOnly(mount(devIdp.authorize))]),
];
`;

const routesTest =
  (): string => `// Both legs are mounted, public, at the paths \`oidcLogin\` answers — the callback's is the
// \`redirect_uri\` the IdP holds.
import { expect, unitTest } from '@ultimat3/testing';
import { devIdp, OIDC_CALLBACK_PATH, OIDC_START_PATH } from './oidc';
import { signInRoutes } from './sign-in-routes';

unitTest('the start and callback legs are public GET routes at the paths oidcLogin serves', () => {
  const mounted = signInRoutes.map((route) => [route.method, route.path, route.meta.auth]);
  expect(mounted.slice(0, 2)).toEqual([
    ['GET', OIDC_START_PATH, 'public'],
    ['GET', OIDC_CALLBACK_PATH, 'public'],
  ]);
  // The development issuer's authorize leg, exactly when this process built one.
  expect(mounted).toHaveLength(devIdp === undefined ? 2 : 3);
});
`;

const thisMachineSource =
  (): string => `// Whether a request is to AND from this machine: the development issuer's one gate.
import { peerAddressClass } from '@ultimat3/core';
import { callerLocality, HttpError, type Route, type UltimateRequest } from '@ultimat3/http';

/**
 * The development issuer consents for WHOEVER asks, so it answers this machine alone: a localhost
 * Host (a DNS-rebound name is not this machine) AND a direct loopback caller (\`x dev --host\`
 * binds past loopback; a relay speaks for someone else).
 */
export function assertThisMachine(request: UltimateRequest): void {
  const host = URL.parse(\`http://\${request.header('host') ?? request.url.host}\`)?.hostname ?? '';
  const name = host.toLowerCase();
  const loopbackHost =
    name === 'localhost' || name.endsWith('.localhost') || peerAddressClass(name) === 'loopback';
  const caller = callerLocality({ ip: request.ctx.ip, headers: request.headers });
  if (loopbackHost && caller === 'local') return;
  throw new HttpError({
    code: 'X_FORBIDDEN',
    cause: \`\${request.pathname} denied: the development issuer signs anyone in without a password, so it answers only a request to and from this machine (a localhost Host, a direct loopback caller)\`,
    // The issuer's own origin, read as \`oidc.ts\` reads it: \`PORT=4000\` is never sent to 3000.
    fix: \`curl -sS -o /dev/null -w "%{http_code}" \${${DEV_ORIGIN_EXPR}}/auth/sign-in   # sign in from the machine the app runs on, through localhost\`,
  });
}

/** \`route\` behind \`assertThisMachine\`: the development issuer's authorize leg consents at once. */
export const thisMachineOnly = (route: Route): Route => ({
  ...route,
  handler: (request, ctx) => {
    assertThisMachine(request);
    return route.handler(request, ctx);
  },
});
`;

/** A link, not a form: the start leg is a GET that redirects to the provider. */
const OIDC_FORM: SignInForm = {
  comment: `// Sign in through the identity provider: one link to the start leg, which redirects there. Nothing
// here hydrates, and no password ever reaches this app.`,
  imports: ["import { Button, Link } from '@ultimat3/ui';"],
  localImports: ["import { OIDC_START_PATH } from '../oidc';"],
  props: false,
  body: `      <Link href={OIDC_START_PATH} appearance="button">
        {t('app.auth.signIn.continue')}
      </Link>`,
};

export function oidcSignInFiles(
  provider: string,
  options: SignInTemplateOptions,
): readonly GeneratedFile[] {
  const module = options.catalogModule;
  return [
    ...sharedSignInFiles(
      oidcSignInEnv(provider),
      `The issuer and the client are ${provider}'s; SESSION_SECRET seals the handshake and APP_URL is where the provider sends the browser back.`,
      OIDC_RUNTIME_ROUTES,
    ),
    { path: `${AUTH_DIR}/oidc.ts`, contents: oidcSource(provider) },
    { path: `${AUTH_DIR}/oidc.test.ts`, contents: oidcTest(provider) },
    { path: `${AUTH_DIR}/sign-in-routes.ts`, contents: routesSource() },
    { path: `${AUTH_DIR}/sign-in-routes.test.ts`, contents: routesTest() },
    { path: `${AUTH_DIR}/this-machine.ts`, contents: thisMachineSource() },
    { path: `${AUTH_DIR}/sign-in/page.tsx`, contents: signInPageSource(module, OIDC_FORM) },
    {
      path: `${AUTH_DIR}/sign-in/page.test.ts`,
      contents: signInPageTest(module, 'app.auth.signIn', `'href="${oauthStartPath(provider)}"'`),
    },
    ...oidcSecondFactorFiles(module),
    ...options.locales.map((locale) => ({
      path: catalogPath(locale),
      contents: catalogJson({
        ...SIGN_IN_CATALOG,
        'app.auth.signIn.continue': `Continue with ${provider}`,
        ...SECOND_FACTOR_CATALOG,
      }),
      merge: 'json' as const,
    })),
  ];
}
