// The seams the HTTP layer cannot own itself: who the actor is (auth lives in `@ultimat3/auth`,
// tier 3), whether a policy allows the call (`@ultimat3/policy` is a sibling tier, so it cannot be
// imported here), and — a seam of a different kind, deciding nothing — what a dev diagnostic found.
//
// All three are declared structurally, which keeps the import boundary intact and keeps the
// pipeline testable.
import type { Actor, UltimateError } from '@ultimat3/core';
import { assert, finiteCount } from '@ultimat3/core';
import type { RequestContext } from './context';
import type { OverlayNotice } from './overlay';
import type { UltimateRequest } from './request';
import type { Route } from './router';

/**
 * Structurally identical to `PolicyDecision` in `@ultimat3/policy`. Tier 3 passes
 * that package's `evaluate()` straight through — no adapter, no second authz model.
 */
export type AuthzDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code?: string };

export interface ServerHooks {
  /**
   * Resolve the actor from cookies/headers. Returning `null` means anonymous. Every request asks again,
   * so a database lost in here is answered "nothing ran": what it writes must bear being written twice.
   */
  readonly authenticate?: (
    request: UltimateRequest,
    ctx: RequestContext,
  ) => Promise<Actor | null> | Actor | null;
  /** Evaluate `route.meta.policy`. Required for any route that declares one. */
  readonly authorize?: (
    route: Route,
    request: UltimateRequest,
    ctx: RequestContext,
  ) => Promise<AuthzDecision> | AuthzDecision;
  /** Observability sink; the pipeline still maps the error to a response itself. */
  readonly onError?: (error: unknown, ctx: RequestContext) => void;
  /**
   * Dev-only: non-fatal findings a diagnostic accumulated for this request, rendered next to the
   * error in the overlay. Consulted ONLY on the overlay path (`config.dev` and an HTML caller), so
   * a production process never calls it; `x dev` is the only host that supplies one.
   */
  readonly devNotices?: (ctx: RequestContext) => readonly OverlayNotice[];
  /**
   * Dev-only: markup for the end of the overlay's `<head>`, on the same path as `devNotices`. `x dev`
   * supplies the script that refreshes an open tab, so a tab showing an error leaves it once a save
   * repairs the page.
   */
  readonly devHead?: () => string;
  /**
   * The app's OWN error page for a status, served byte for byte, or `undefined` to render the
   * framework's. A seam and not a config value because the answer lives on a disk this package
   * cannot see: `@ultimat3/cli` reads `apps/web/site/errors/<status>.html` — per request under
   * `x dev`, so a file dropped into a running server takes effect without a restart (the rule
   * `/favicon.ico` already follows), and once per status in a container.
   *
   * Asked on the HTML path only — an agent gets the problem document in both environments. In
   * production for every status; in dev for a 4xx alone (the page a visitor will see), with the
   * overlay when it answers `undefined`. A dev 5xx is always the overlay and never asks.
   */
  readonly errorPage?: (
    status: number,
    ctx: RequestContext,
  ) => Promise<string | undefined> | string | undefined;
  /**
   * Why nothing is routed at this path, when a higher tier knows more than "no route". Consulted
   * ONLY on a miss — never for a matched route, a refused method or an unreadable path — and the
   * error it returns is thrown in place of `X_ROUTE_NOT_FOUND`; `undefined` keeps the plain miss.
   * `@ultimat3/action` answers here for a path that is one of its actions under a path style this
   * server does not serve.
   *
   * Synchronous and given only the request line: a miss is reached by any anonymous caller, so
   * what runs on it must not read a body, a session or a database.
   */
  readonly explainMiss?: (method: string, pathname: string) => UltimateError | undefined;
}

export type Authenticator = NonNullable<ServerHooks['authenticate']>;

/**
 * The app's authenticator, if it declared one. A single value and not a list: two functions
 * answering "who is this?" is two identities per request, and the one that ran first wins —
 * the same failure `enforcedBy` exists to prevent one layer up.
 *
 * It is process-global for the reason `registerActions` and `defineService` are: the app has
 * exactly one boot, and every host that starts a server (`x dev`, `apps/web/server.ts`) would
 * otherwise need its own way to be handed the same function. `@ultimat3/auth` cannot supply it
 * — it is tier 2, as this package is, so it can never import this one; the app is the only
 * place both are in scope, and that is where the wire belongs.
 */
let configured: Authenticator | undefined;
let credentialTtl: number | undefined;
let reauthFailureLimit: number | undefined;

/**
 * The longest `credentialTtlMs` may be: the `sync` node's own re-check window. The option may only
 * SHORTEN how long a websocket grant stands — a longer one turns off the re-check that makes
 * `logout`, `revokeSession` and `disableUser` close a socket, for as long as the token lives.
 */
export const MAX_CREDENTIAL_TTL_MS = 5 * 60_000;

export interface AuthenticatorOptions {
  /**
   * How long an identity this authenticator resolved may stand on a LONG-LIVED connection — a
   * websocket, which carries no request to re-authenticate — before the host asks again. The
   * credential's lifetime is this function's fact (it knows what a token is worth), so it is
   * declared here and not as a second authenticator on the boot. Omitted, the host's own default
   * (the `sync` node's five minutes). A whole number of milliseconds, 1 to `MAX_CREDENTIAL_TTL_MS`.
   */
  readonly credentialTtlMs?: number;
  /**
   * How long a long-lived connection outlives this function when it only raises or never answers,
   * counted from the last answer it gave for that connection. Past it the host closes the connection
   * and the page dials again by itself, signed in as before; nobody is signed out. Refused unless it
   * is above `credentialTtlMs` (or its five minutes): an answer is that old before it is asked for
   * again, so three times that leaves room for a failure that passes. Omitted, the connection stays
   * for as long as the failure lasts. A whole number of milliseconds.
   */
  readonly reauthFailureLimitMs?: number;
}

/**
 * Declare the app's authenticator, and with it what its credentials are worth. A second call
 * replaces the first WHOLE — a lifetime left over from an earlier declaration would be a fact
 * about a function that no longer answers.
 */
export const configureAuthenticator = (
  authenticate: Authenticator,
  options: AuthenticatorOptions = {},
): void => {
  // Screened BEFORE the swap, so a refused call leaves the previous declaration standing.
  const ttl =
    options.credentialTtlMs === undefined
      ? undefined
      : finiteCount('configureAuthenticator', 'credentialTtlMs', options.credentialTtlMs, 1);
  const limit =
    options.reauthFailureLimitMs === undefined
      ? undefined
      : finiteCount(
          'configureAuthenticator',
          'reauthFailureLimitMs',
          options.reauthFailureLimitMs,
          1,
        );
  assert(
    ttl === undefined || ttl <= MAX_CREDENTIAL_TTL_MS,
    `configureAuthenticator credentialTtlMs is ${String(ttl)}, past the ${String(MAX_CREDENTIAL_TTL_MS)}ms re-check window — a longer grant keeps a revoked actor's websocket open for as long as the token lives`,
    `credentialTtlMs: ${String(MAX_CREDENTIAL_TTL_MS)}   # or less: it shortens the sync re-check, never lengthens it`,
  );
  // Omitted, the host's default is the ceiling itself (`@ultimat3/cli`'s `sync-authenticator.ts`).
  const lives = ttl ?? MAX_CREDENTIAL_TTL_MS;
  assert(
    limit === undefined || limit > lives,
    `configureAuthenticator reauthFailureLimitMs is ${String(limit)}, and a credential lives ${String(lives)}ms${ttl === undefined ? ' (the default, no credentialTtlMs is declared)' : ' (credentialTtlMs)'}. The limit counts from the last answer, which is that old when the next one is asked for, so the first failure would close every open socket`,
    `configureAuthenticator(authenticate, { credentialTtlMs: ${String(lives)}, reauthFailureLimitMs: ${String(3 * lives)} })   # above credentialTtlMs, with room for a failure that passes`,
  );
  configured = authenticate;
  credentialTtl = ttl;
  reauthFailureLimit = limit;
};

/** What a host passes as `hooks.authenticate`. `undefined` means every request is anonymous. */
export const configuredAuthenticator = (): Authenticator | undefined => configured;

/** The declared `credentialTtlMs`, or `undefined` for "the host's default". */
export const configuredCredentialTtlMs = (): number | undefined => credentialTtl;

/** The declared `reauthFailureLimitMs`, or `undefined` for none. */
export const configuredReauthFailureLimitMs = (): number | undefined => reauthFailureLimit;

/** Test seam. Production configures once at boot and never unconfigures. */
export const resetAuthenticator = (): void => {
  configured = undefined;
  credentialTtl = undefined;
  reauthFailureLimit = undefined;
};
