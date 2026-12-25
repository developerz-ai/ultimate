/**
 * "Log in with GitHub", as Postly declares it: one `defineAuth` and one `oauthLogin`, and that is
 * the whole of it. PKCE, the sealed handshake, the state check, the account link and the session
 * cookie are the framework's — this file holds only the three decisions an app owns: which
 * providers, when two identities are one person, and where a signed-in member lands.
 */

import type { Auth, AuthAdapter, OAuthLoginOptions, OAuthLoginRoutes } from '@ultimat3/auth';
import { defineAuth, memoryAuthAdapter, oauthLogin, postgresAuthAdapter } from '@ultimat3/auth';
import { type Clock, storeMode } from '@ultimat3/core';
import { appOrigin } from '../../shared/app-origin';
import { AFTER_SIGN_IN, SSO_PROVIDER } from './sign-in-paths';

export interface PostlyAuthSeams {
  /**
   * Defaults to Postgres, the shape `postgresAuthAdapter(client = db())` already uses. Only a test
   * passes anything else, so the production wiring is what the declaration says rather than
   * something assembled a second time somewhere a test never reaches.
   */
  readonly adapter?: AuthAdapter | undefined;
  readonly clock?: Clock | undefined;
  /** The origin passkeys are verified against; `APP_URL` by default. */
  readonly origin?: string | undefined;
}

/**
 * Postly's passkey relying party: the ONE origin it serves, and that origin's host as the rp id —
 * derived from `APP_URL`, so a passkey made on `localhost:3000` is never accepted anywhere else.
 * A LOOPBACK IP (`x drill` serves on `127.0.0.1`) can hold no passkey — a browser refuses an IP
 * rp id — and is this machine, so it names `localhost` on the same port: the app boots, and a
 * ceremony from the IP origin is refused as the wrong origin. Any other IP stays refused at boot.
 */
export const postlyRelyingParty = (origin: string = appOrigin()) => {
  const url = new URL(origin);
  if (/^127(?:\.\d+){3}$|^\[::1\]$/.test(url.hostname)) url.hostname = 'localhost';
  return { rpId: url.hostname, origins: [url.origin] };
};

export function postlyAuth(seams: PostlyAuthSeams = {}): Auth {
  return defineAuth({
    adapter: seams.adapter ?? postgresAuthAdapter(),
    // GitHub, and `corp` — the SAML directory `./sso.ts` mounts when a deploy configures one.
    // Every provider listed here is a button someone has to keep working, and a provider missing
    // from this list is a 404 rather than a half-configured redirect.
    providers: ['github', SSO_PROVIDER],
    // The default, spelled out because it is Postly's to keep: a provider identity joins an
    // existing member only when the provider AND that member both proved the address.
    link: 'verified-email',
    passkeys: postlyRelyingParty(seams.origin),
    ...(seams.clock === undefined ? {} : { clock: seams.clock }),
  });
}

/**
 * The seams a caller may drive, which is every option except the destination. `successPath` is
 * Postly's to keep, so a caller cannot name one at all — unrepresentable rather than checked, and
 * a build error rather than a review comment.
 */
export type PostlyLoginOptions = Omit<OAuthLoginOptions, 'successPath'>;

/**
 * The two legs of the login as route descriptors — `start.path` is `/auth/sso/:provider` and
 * `callback.path` is `/auth/sso/:provider/callback`, the one declaration every `X_OAUTH_*` fix
 * line quotes. `options` carries the seams the framework already injects (credentials, the token
 * endpoint's `fetch`, the handshake secret), so a test drives THIS login and not a copy of it.
 *
 * `successPath` is applied AFTER the spread: the seams exist to reach the provider, never to move
 * the landing path, and a spread that ran the other way handed the destination back to the caller.
 */
export const postlyLogin = (auth: Auth, options: PostlyLoginOptions = {}): OAuthLoginRoutes =>
  oauthLogin(auth, { ...options, successPath: AFTER_SIGN_IN });

/** Postly's own, built once: the app has one boot and therefore one identity resolver. */
export const auth = postlyAuth(
  // `bun test` installs no database client: core's `storeMode`, as `app/runs/keys.ts` reads its keys.
  storeMode(Bun.env) === 'memory' ? { adapter: memoryAuthAdapter() } : {},
);

export const { start, callback } = postlyLogin(auth);
