/**
 * "Sign in" on a fresh clone, through the REAL flow: `oidcLogin` against `oidcDevIdp()`, the
 * framework's in-process OpenID Connect issuer — discovery, an ES256 id token, PKCE, the sealed
 * handshake and the session, exactly as against a production IdP, with no client registered
 * anywhere. Development and test only: anywhere else this mounts nothing (`oidcDevIdp` would refuse,
 * because it signs in whoever asks), and never evaluates the issuer's module. Who consents is the
 * demo persona cookie, as a seeded member — asked of this machine only: `oidcDevIdp().authorize`
 * refuses a relay, a non-loopback caller and a foreign Host itself, given the caller by the mount.
 */

import type { Auth, AuthUser, OAuthGrants, OidcLogin } from '@ultimat3/auth';
import { normaliseEmail, oidcLogin } from '@ultimat3/auth';
import type { OidcDevIdp, OidcDevUser } from '@ultimat3/auth/oidc-dev';
import { isLocal, isUltimateError, readCookie } from '@ultimat3/core';
import { seedId } from '@ultimat3/entity';
import { appOrigin } from '../../shared/app-origin';
import { AFTER_SIGN_IN } from './sign-in-paths';

type Env = Readonly<Record<string, string | undefined>>;

/** The URL segment: `/auth/sso/dev`, its callback `/auth/sso/dev/callback`. */
export const DEV_OIDC_PROVIDER = 'dev';

/**
 * Who the development issuer signs in: its own cookie first, so "sign in as mara" needs no demo
 * viewer, then the cookie the demo viewer reads (`./demo-actor.ts`, restated: this file must stay
 * import-light), then ada.
 */
export const DEV_PERSONA_COOKIE = 'postly_dev_persona';
const DEMO_COOKIE = 'postly_demo_member';

/**
 * The seeded members (`packages/db/seeds/dev.ts`), as the development issuer vouches for them, and
 * `lin`, whom no org has seated: who an invite is tried out on. The subject IS the account's id,
 * `members.userId`: what a directory provisioned from Postly would carry.
 */
export const DEV_PERSONAS: Readonly<Record<string, OidcDevUser>> = {
  ada: { sub: seedId('user:ada'), email: 'ada@acme.example', name: 'Ada' },
  bruno: { sub: seedId('user:bruno'), email: 'bruno@acme.example', name: 'Bruno' },
  kenji: { sub: seedId('user:kenji'), email: 'kenji@acme.example', name: 'Kenji' },
  mara: { sub: seedId('user:mara'), email: 'mara@tinta.example', name: 'Mara' },
  lin: { sub: seedId('user:lin'), email: 'lin@postly.example', name: 'Lin' },
};
const ADA: OidcDevUser = { sub: seedId('user:ada'), email: 'ada@acme.example', name: 'Ada' };

const personaOf = (request: Request): OidcDevUser => {
  const cookies = request.headers.get('cookie');
  const named = readCookie(cookies, DEV_PERSONA_COOKIE) ?? readCookie(cookies, DEMO_COOKIE) ?? '';
  return (Object.hasOwn(DEV_PERSONAS, named) ? DEV_PERSONAS[named] : undefined) ?? ADA;
};

/**
 * Postly's `toActor`: the issuer's subject is an account id, and a member whose verified address the
 * issuer repeats has that account MADE: the `x_users` row a session is keyed on is written under
 * the `userId` their seat already names, so a seeded database needs none. Anyone else signs in as
 * an identity nobody seated: no grants, and every `can()` denies them by name. The role stays the
 * membership's (`./authenticator.ts`), so this returns no grants of its own.
 */
export const seatMember =
  (auth: () => Promise<Auth>) =>
  async (claims: Readonly<Record<string, unknown>>): Promise<OAuthGrants> => {
    const { sub, email } = claims;
    if (typeof sub !== 'string' || typeof email !== 'string' || claims['email_verified'] !== true) {
      return {};
    }
    // Loaded on use: `runtime.ts` reaches this file, and the repo reaches the database.
    const { sessionMember } = await import('../orgs/repo');
    const seated = /^[0-9a-f-]{36}$/.test(sub) ? await sessionMember(sub) : null;
    if (seated === null || normaliseEmail(seated.member.email) !== normaliseEmail(email)) return {};
    const { adapter, clock } = await auth();
    const held = (await adapter.findUserById(sub)) ?? (await adapter.findUserByEmail(email));
    if (held !== null) return {};
    const now = clock.now();
    let created: AuthUser;
    try {
      created = await adapter.createUser({
        id: sub,
        email,
        passwordHash: null,
        orgId: null,
        roles: [],
        createdAt: now,
        emailVerifiedAt: now,
      });
    } catch (error) {
      if (!seatTaken(error)) throw error;
      // A concurrent first sign-in seated them between the read and the write. Its row counts only
      // if it is the one this call meant to write: the seat's account at the member's address.
      const winner = await adapter.findUserById(sub);
      if (winner === null || normaliseEmail(winner.email) !== normaliseEmail(email)) throw error;
      created = winner;
    }
    if (created.emailVerifiedAt === null) await adapter.updateUser(sub, { emailVerifiedAt: now });
    return {};
  };

/** `x_users`' own unique constraint refused the row: both adapters answer it with this code. */
const seatTaken = (error: unknown): boolean =>
  isUltimateError(error) &&
  error.code === 'X_AUTH_WRITE_FAILED' &&
  error.meta?.['table'] === 'x_users';

export interface DevSignInSeams {
  readonly auth?: () => Promise<Auth>;
  /** The origin the issuer lives on; `APP_URL` by default. */
  readonly origin?: string;
}

export interface DevSignIn {
  /**
   * `GET /_dev/idp/authorize` — the one leg a browser visits on the issuer. Loaded on the first
   * call: a production role never evaluates `@ultimat3/auth/oidc-dev`.
   */
  readonly idp: () => Promise<OidcDevIdp>;
  /** The two sign-in legs for `dev`, built on the first request. */
  readonly login: () => Promise<OidcLogin>;
}

/**
 * The development sign-in, or `undefined` outside development and test — failing CLOSED: a process
 * naming no environment is production here, and gets no issuer.
 */
export function devSignIn(env: Env, seams: DevSignInSeams = {}): DevSignIn | undefined {
  if (!isLocal({ env, fallback: 'production' })) return undefined;
  let idp: Promise<OidcDevIdp> | undefined;
  const issuer = (): Promise<OidcDevIdp> => {
    idp ??= import('@ultimat3/auth/oidc-dev').then(({ oidcDevIdp }) =>
      oidcDevIdp({ origin: seams.origin ?? appOrigin(), user: personaOf, env }),
    );
    return idp;
  };
  let built: Promise<OidcLogin> | undefined;
  const login = (): Promise<OidcLogin> => {
    built ??= (async () => {
      // `./login.ts` is a `defineAuth()` call: loaded on the first request, never at import.
      const auth = seams.auth === undefined ? (await import('./login')).auth : await seams.auth();
      return oidcLogin(auth, {
        toActor: seatMember(() => Promise.resolve(auth)),
        id: DEV_OIDC_PROVIDER,
        ...(await issuer()).loginOptions,
        successPath: AFTER_SIGN_IN,
      });
    })();
    return built;
  };
  return { idp: issuer, login };
}
