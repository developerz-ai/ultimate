// Single responsibility: what a response may be cached as when neither the handler nor the route
// declared a hint. Split out of `pipeline.ts` because the answer is not the route's alone — the
// actor is half of it, and that is the half a cache bug in this framework would come from.

import type { Actor } from '@ultimat3/core';
import { isAnonymous } from '@ultimat3/core';
import type { CacheHint } from './response';
import type { Route } from './router';

/** The one answer for an identified request, whoever asked. */
export const PRIVATE_CACHE: CacheHint = { mode: 'private', maxAgeSeconds: 0 };

/**
 * A response the CALLER's browser may keep, but must revalidate before every use: what a read
 * declared `etag: true` answers. Written by the handler as a header, not a `CacheHint` — a hint has
 * no `no-cache` directive, and `max-age=0` lets a browser serve the copy stale when offline. The
 * stage leaves it alone (`offersSharedCache` is false), and `replayableExchange` admits the 304.
 */
export const PRIVATE_REVALIDATE = 'private, no-cache';

// `public` or an `s-maxage` is an OFFER to a shared cache; `immutable` withdraws the question,
// because it asserts the body is a function of the URL alone — which is what a content-addressed
// island chunk or image is, and demoting those would re-download every chunk on every navigation
// for every signed-in user.
const OFFERS_SHARED = /(?:^|,)\s*(?:public\b|s-maxage=)/i;
const IMMUTABLE = /(?:^|,)\s*immutable\b/i;
// RFC 9111 §3: a shared cache may store a response to a request without `Authorization` — which
// is every cookie session — as soon as it carries explicit freshness or a revalidation rule. So
// `max-age=3600` alone is an offer too, unless the same header withholds it.
const STATES_FRESHNESS = /(?:^|,)\s*(?:max-age=|must-revalidate\b|proxy-revalidate\b)/i;
// `private="x-foo"` withholds one FIELD and still offers the response (RFC 9111 §5.2.2.7).
const WITHHOLDS = /(?:^|,)\s*(?:private(?!\s*=)|no-store)\b/i;

/**
 * Whether a `cache-control` a HANDLER wrote offers the response to a shared cache. A render mode
 * states the MODE's intent — `ssr` offers an ungated page to a CDN for 30 seconds — and the actor
 * is the half it cannot see, so the stage reviews the declaration rather than deferring to it.
 */
export const offersSharedCache = (declared: string): boolean => {
  if (IMMUTABLE.test(declared)) return false;
  if (OFFERS_SHARED.test(declared)) return true;
  return STATES_FRESHNESS.test(declared) && !WITHHOLDS.test(declared);
};

/** Whether a `cache-control` already keeps the response out of every shared cache. */
export const withholdsSharedCache = (header: string | null): boolean =>
  header !== null && WITHHOLDS.test(header);

/**
 * Authenticated responses are never shared-cacheable; that default is not overridable.
 *
 * The ACTOR decides it, not `meta.auth` alone. `RouteMeta.auth` is `'public' | 'required'`, and the
 * commonest page in any app — public, but greeting you by name when you are signed in — is
 * `'public'`: keying only off the route handed that signed-in user's personalised HTML to a CDN for
 * 60 seconds, which then served it to everyone else. A request carrying an identity is `private`
 * whatever the route says. The other half is `vary: cookie` on the shared path (`response.ts`);
 * either alone leaves the hole open.
 */
export const defaultCache = (route: Route | undefined, actor: Actor): CacheHint => {
  if (route === undefined || route.meta.auth === 'required') return { mode: 'no-store' };
  if (!isAnonymous(actor)) return PRIVATE_CACHE;
  return { mode: 'public', maxAgeSeconds: 0, sMaxAgeSeconds: 60, staleWhileRevalidateSeconds: 600 };
};

/**
 * A DECLARED hint — `meta.cache` or `ctx.cache` — reviewed against the actor, as a handler's own
 * header is. `mode: 'public'` on a route answered `public, s-maxage=3600` over a body carrying the
 * signed-in actor's id, so a CDN served one user's document to every later visitor. `immutable`
 * is exempt for the reason `offersSharedCache` gives: its body is a function of the URL alone.
 */
export const reviewedHint = (hint: CacheHint, actor: Actor): CacheHint =>
  hint.mode === 'public' && !isAnonymous(actor) ? PRIVATE_CACHE : hint;

const REPLAYABLE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/**
 * Whether a shared cache could ever replay this EXCHANGE to someone else. Only a safe method's
 * answer can be (a CDN keys on the URL, and a POST's answer is a function of its body), and never
 * a 4xx/5xx: a `401` + `WWW-Authenticate` is a challenge to THIS caller, an RFC 6749 §5.1 error
 * must be `no-store`, and the next request may well succeed. The route default and a declared
 * shared offer were both decided without the method or the status, so an anonymous `POST /mcp`
 * refused `401` went out `public, s-maxage=60, stale-while-revalidate=600`.
 */
export const replayableExchange = (method: string, status: number): boolean =>
  REPLAYABLE_METHODS.has(method.toUpperCase()) && status < 400;
