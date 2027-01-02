// One function per stage name: what each stage of the lifecycle DOES.
//
// The package's three-way split, each file naming the other two — `pipeline.ts` owns the ORDER the
// stages run in and the run itself, `finalize.ts` owns the promise that the tail cannot reject, and
// this file owns the work. The vocabulary (`StageName`, `Stage`) lives here too, beside the fifteen
// implementations it names, so `Record<StageName, StageRun>` below is the build error that catches
// a missing one.

import { BUILD_ID_HEADER, CLIENT_NAVIGATION_REFUSED_HEADER, isAnonymous } from '@ultimat3/core';
import { admitRequest } from './admit-stage';
import { signInRedirect } from './auth-redirect';
import { authenticatedActor } from './authenticated-actor';
import { finalizeCacheHeaders, withholdCookieResponse } from './cache-stage';
import { compressResponse } from './compress';
import { type HttpConfig, stripBasePath } from './config';
import { elapsedMs, type RequestContext } from './context';
import { corsHeaders, preflight } from './cors';
import { checkCsrf, csrfBlocked, selfOrigin } from './csrf';
import { callerCode, outageDelay, retryAfterOf } from './error-facts';
import { errorPageResponse } from './error-page';
import {
  bodyInvalid,
  forbidden,
  methodNotAllowed,
  pathInvalid,
  routeNotFound,
  unauthenticated,
} from './errors';
import { recordFault, UNMATCHED_ROUTE } from './fault-report';
import { leadOn, leaveRoute } from './form-leave';
import type { ServerHooks } from './hooks';
import { acceptsHtml } from './html-render';
import { type LagSampler, processLagSampler } from './lag-shed';
import { callerLocality } from './local-caller';
import {
  acceptLanguageConsulted,
  dropVary,
  formInterstitialLocale,
  postedByOwnForm,
  routeLocalePrefix,
} from './locale-prefix';
import { compose, type Middleware } from './middleware';
import { navigationGate, redirectForRouter } from './navigation';
import { overlayResponse } from './overlay';
import { resolvePreferences } from './preferences';
import { type RateLimiter, rateLimiter } from './rate-limit';
import {
  refuseExhaustedAddress,
  spendRequestBuckets,
  spendUnauthenticated,
} from './rate-limit-stage';
import type { UltimateRequest } from './request';
import { noteHandlerTimings, requestTimings, serverTimingValue } from './request-timings';
import { addVary, applySecurityHeaders, problem, redirect } from './response';
import { canonicalPath } from './route-path';
import {
  type MatchResult,
  matchRoute,
  type Route,
  type RouteHandler,
  type RouteTable,
} from './router';
import { logSlowRequest, slowThresholdMs } from './slow-request-log';
import { validateBody } from './validate';

export type StageName =
  | 'request-id'
  | 'admit'
  | 'trace'
  | 'context'
  | 'locale'
  | 'auth'
  | 'rate-limit'
  | 'csrf'
  | 'body'
  | 'authz'
  | 'handler'
  | 'cache-headers'
  | 'error-map'
  | 'response'
  | 'compress';

/**
 * `request`  may short-circuit by returning a Response.
 * `terminal` runs the route handler.
 * `recover`  runs only when something above threw.
 * `finalize` always runs, on success and on failure.
 */
export type StagePhase = 'request' | 'terminal' | 'recover' | 'finalize';

export interface StageDoc {
  readonly name: StageName;
  readonly phase: StagePhase;
  /**
   * It looks up what every request looks up again, so a database lost in it is answered "nothing ran"
   * (`metBeforeWork`). Not `authz`: a policy is the app's, and may have recorded who asked.
   */
  readonly beforeWork?: true;
  /** Why the stage sits at this index, read by `pipeline.test.ts` and anyone reading the list. */
  readonly why: string;
}

export type StageRun = (
  request: UltimateRequest,
  ctx: RequestContext,
) => Response | undefined | Promise<Response | undefined>;

export interface Stage extends StageDoc {
  readonly run: StageRun;
}

/** Defined beside the recording that labels with it; re-exported, the stage vocabulary's. */
export { UNMATCHED_ROUTE };

/**
 * Everything a stage may read, named one by one rather than as `PipelineDeps`: a stage body has no
 * business seeing the constructor's input shape, and this list IS the answer to "what can a stage
 * depend on".
 */
export interface StageRunnersInput {
  readonly table: RouteTable;
  readonly config: HttpConfig;
  readonly limiter: RateLimiter;
  readonly hooks: ServerHooks;
  readonly middleware: readonly Middleware[];
  /** The lag reading `admit` sheds on; a test's scripted one. Read only when `shedLagMs > 0`. */
  readonly lag?: LagSampler | undefined;
}

/** The stage table, closed over one pipeline's config, routes, hooks and limiter. */
export const stageRunners = (input: StageRunnersInput): Record<StageName, StageRun> => {
  const { config, hooks, limiter } = input;
  // What a route marked `rateLimitScope: 'process'` is counted in. No store named: a memory of its
  // own, beside the installed one and never instead of it.
  const processLimiter = rateLimiter({ config: config.rateLimit });
  // The one address this package answers itself, before the app's table: a route there cannot take it.
  const own = leaveRoute(config.basePath);
  const matchOwn = (method: string, path: string): MatchResult | undefined =>
    method === own.method && path === own.path ? { ok: true, route: own, params: {} } : undefined;
  const wrapped = new Map<Route, RouteHandler>();
  const wrap = compose(input.middleware);
  for (const route of input.table.routes) wrapped.set(route, wrap(route.handler));
  // Off (`0`, OD1) starts no sampler: the default process runs no timer for a decision it never makes.
  const lag = config.shedLagMs > 0 ? (input.lag ?? processLagSampler()) : undefined;
  // The handler split is kept only for a request someone will read it for: `x dev`'s header, or one
  // already past the slow line's threshold — so a fast production request allocates nothing here.
  const keepSplit = (ctx: RequestContext): boolean => {
    if (config.dev) return true;
    const thresholdMs = slowThresholdMs(config, ctx.route?.path ?? UNMATCHED_ROUTE);
    return thresholdMs > 0 && elapsedMs(ctx) >= thresholdMs;
  };

  const table: Record<StageName, StageRun> = {
    // Both ids are resolved in `correlation.ts`, before the context and the root span exist —
    // this stage publishes what was decided there. It used to DECIDE, one frame after
    // `withSpan` had already frozen the span's parent, so an inbound `traceparent` was read into
    // `ctx.traceId` and the span kept a trace id nothing else in the request had ever seen.
    'request-id': (_request, ctx) => {
      ctx.headers.set('x-request-id', ctx.requestId);
      return undefined;
    },

    admit: (request, ctx) => admitRequest(request, ctx, config, lag),

    trace: (_request, ctx) => {
      ctx.headers.set('x-trace-id', ctx.traceId);
      return undefined;
    },

    context: (request, ctx) => {
      // A preflight carries no credentials, so answering it after `auth` would 401
      // every legitimate cross-origin call.
      const answered = preflight(request.raw, config.cors);
      if (answered !== undefined) return answered;

      ctx.clientBuildId = request.header(BUILD_ID_HEADER);
      // Stamped BEFORE the assertion, so the refusal carries it too. A skew answer that
      // withholds the server's own id tells a client it is stale without telling it what to
      // become — and the one caller that can act on that, the service worker holding the
      // stale id, then has no way to tell this 409 from any other.
      if (config.buildId !== null) ctx.headers.set(BUILD_ID_HEADER, config.buildId);
      request.assertBuild();

      // A `/<locale>/` prefix is stripped BEFORE the match, never by middleware: middleware wraps
      // matched routes only, so `/en/precios` could never reach the `/precios` route through it.
      // A refusal still names the path as REQUESTED, so a 404 for `/en/x` does not say `/x`.
      const pathname = stripBasePath(ctx.url.pathname, config.basePath);
      const routed = routeLocalePrefix(pathname, ctx, config.basePath);
      if (routed instanceof Response) return routed;
      const match = matchOwn(ctx.method, routed) ?? matchRoute(input.table, ctx.method, routed);
      if (!match.ok) {
        if (match.reason === 'not-found') {
          throw hooks.explainMiss?.(ctx.method, pathname) ?? routeNotFound(ctx.method, pathname);
        }
        if (match.reason === 'path-invalid') throw pathInvalid(pathname, match.segment);
        ctx.headers.set('allow', match.allow.join(', '));
        throw methodNotAllowed(ctx.method, pathname, match.allow);
      }
      ctx.route = match.route;
      ctx.params = match.params;
      // The address in its one spelling, from the very string the table was just asked about.
      ctx.routePath = canonicalPath(routed);
      // Before auth and every app hook: a router request a route may not answer runs nothing.
      return navigationGate(request.raw, ctx.method, ctx.url, match.route.meta.navigation);
    },

    /**
     * The two values land on `ctx.locale` / `ctx.tz` — core's own declared fields, which is what
     * makes `currentLocale()` and `currentTimeZone()` answer for this request once `pipeline.ts`
     * publishes the context into the ALS. This stage decides only WHERE to read them from; the
     * owners decide what they mean, so `Accept-Language: zh-Hant-TW` and `x-timezone: eUrOpE/bErLiN`
     * get one answer in the framework rather than one per package.
     */
    locale: (request, ctx) => {
      resolvePreferences(request, ctx, config);
      return undefined;
    },

    auth: async (request, ctx) => {
      // A route's own authenticator REPLACES the app's, never runs beside it: a bearer mount must
      // not also accept the session cookie the app's hook would resolve (`RouteMeta.authenticate`).
      const authenticate = ctx.route?.meta.authenticate ?? hooks.authenticate;
      // A required route is where credentials are guessed: an address that has spent its failures
      // is refused before the credential store is asked, a right guess included.
      if (ctx.route?.meta.auth === 'required') {
        await refuseExhaustedAddress(ctx, limiter, config.rateLimit);
      }
      if (authenticate !== undefined) {
        // The hook says "anonymous" with null, or with a session refusal it throws; the context
        // says it with core's anonymous actor, because `asCtx` publishes this object as a `Ctx` and
        // `Ctx.actor` is never null.
        ctx.readActor = () => authenticatedActor(authenticate, request, ctx);
        ctx.actor = await ctx.readActor();
        // The `user` rung the `locale` stage could not know: re-resolved through the same owners,
        // so a cookie the reader chose still beats a saved locale where i18n's order says it does.
        if (ctx.actor.locale !== undefined || ctx.actor.tz !== undefined) {
          resolvePreferences(request, ctx, config);
        }
      }
      if (ctx.route?.meta.auth === 'required' && isAnonymous(ctx.actor)) {
        // This refusal leaves before `rate-limit` runs, so it is metered here or nowhere: the
        // address's own allowance, spent only by a failure (`spendUnauthenticated`).
        await spendUnauthenticated(ctx, limiter, config.rateLimit);
        throw unauthenticated(ctx.url.pathname);
      }
      return undefined;
    },

    'rate-limit': async (_request, ctx) => {
      await spendRequestBuckets(
        ctx,
        ctx.route?.meta.rateLimitScope === 'process' ? processLimiter : limiter,
        config.rateLimit,
        ctx.route?.meta.name ?? UNMATCHED_ROUTE,
      );
      return undefined;
    },

    csrf: (request, ctx) => {
      const verdict = checkCsrf({
        method: ctx.method,
        // `ctx.https`, not `ctx.url.protocol`: behind a TLS-terminating ingress the internal hop
        // is plain http while the browser's `Origin` says https, so comparing the raw URL would
        // refuse every legitimate form post in the shape the framework's own chart ships.
        selfOrigin: selfOrigin(ctx.url, ctx.https),
        origin: request.header('origin'),
        secFetchSite: request.header('sec-fetch-site'),
        authorization: request.header('authorization'),
        anonymous: isAnonymous(ctx.actor),
        cookieless: ctx.route?.meta.csrf === 'cookieless',
        cors: config.cors,
        config: config.csrf,
      });
      if (!verdict.ok) {
        throw csrfBlocked(ctx.url.pathname, verdict.reason, ctx.ip, selfOrigin(ctx.url, ctx.https));
      }
      return undefined;
    },

    body: async (request, ctx) => {
      const schema = ctx.route?.meta.input;
      if (schema === undefined) return undefined;
      const outcome = await validateBody(schema, await request.bodyRaw());
      if (!outcome.ok) throw bodyInvalid(ctx.url.pathname, outcome.issues);
      ctx.input = outcome.value;
      return undefined;
    },

    authz: async (request, ctx) => {
      const route = ctx.route;
      if (route === undefined || route.meta.policy === undefined) return undefined;
      // The handler owns this route's single evaluation (`RouteMeta.enforcedBy`). Deciding
      // here as well would be a second authz system holding strictly less than the first —
      // no row — and it is the one that answers first, so it is the one that would win.
      if (route.meta.enforcedBy === 'handler') return undefined;
      if (hooks.authorize === undefined) {
        // A declared policy with no evaluator is a wiring bug, and failing open
        // here is exactly how a framework ends up with two authz systems.
        throw forbidden(
          ctx.url.pathname,
          `no authorizer wired for policy ${route.meta.policy}`,
          route.meta.policy,
        );
      }
      const decision = await hooks.authorize(route, request, ctx);
      ctx.authz = decision;
      if (!decision.allowed) throw forbidden(ctx.url.pathname, decision.reason, route.meta.policy);
      return undefined;
    },

    handler: async (request, ctx) => {
      const route = ctx.route;
      if (route === undefined) throw routeNotFound(ctx.method, ctx.url.pathname);
      const handler = wrapped.get(route) ?? route.handler;
      const began = performance.now();
      try {
        return await handler(request, ctx);
      } finally {
        if (keepSplit(ctx)) {
          noteHandlerTimings(ctx, began - ctx.startedAt, performance.now() - began);
        }
      }
    },

    'cache-headers': (_request, ctx) => {
      if (ctx.response !== undefined) finalizeCacheHeaders(ctx.response, ctx);
      return undefined;
    },

    'error-map': async (request, ctx) => {
      const error = ctx.error;
      // Capture even an absent delay: a getter must not disagree between logging and the header.
      const delay = { seconds: outageDelay(error) ?? retryAfterOf(error) };
      // Reported, handed to the app's `onError` and logged in `fault-report.ts`: one recording,
      // shared with a fault that arrives after the response left (`reportLateFault`).
      const facts = recordFault(hooks, error, ctx, delay);
      // Every dev disclosure below — the overlay, an unclassified 5xx's own text in the problem
      // document — is for THIS machine (`callerLocality`): a LAN peer on `x dev --host`, or a relay
      // in front of a loopback socket, is answered as a production visitor is.
      const local =
        config.dev && callerLocality({ ip: ctx.ip, headers: ctx.requestHeaders }) === 'local';
      // Before the overlay and before the problem document: a browser with no session has not
      // hit a defect to debug, it has hit a login wall, and the answer to that is the sign-in
      // page. `signInPath` is null until an app declares one, so this is off by default.
      const toSignIn = signInRedirect({
        code: facts.code,
        signInPath: config.signInPath,
        request: request.raw,
        ctx,
      });
      if (toSignIn !== undefined) {
        const wall = redirect(toSignIn.location, toSignIn.status);
        // Nothing ran: a form sent here was not taken, and the client router keeps its text for the
        // member who signs back in. Said, because a redirect alone reads as an accepted one.
        wall.headers.set(CLIENT_NAVIGATION_REFUSED_HEADER, '1');
        return wall;
      }
      // The limiter's own decision first — it is the live one and it knows this request's bucket —
      // then whatever the THROWABLE computed. Only the first half existed, so every other refusal
      // that had a delay to give told the caller to come back without saying when:
      // `X_ACCOUNT_LOCKED` is a 429 with no `Retry-After` at all, and `X_OVERLOADED` from
      // `@ultimat3/auth`'s KDF gate carries the number in `meta` under a comment saying the host
      // reads it. Nothing was the host.
      // `> 0` and not merely `!== undefined`: `RateLimitDecision.retryAfterSeconds` is `0` on an
      // ALLOWED request, so a handler raising `X_RATE_LIMITED` from a limiter of its own — an
      // action's declared `rateLimit`, `@ultimat3/auth`'s credential limiter — was answered
      // `retry-after: 0`, which is "retry now" and is the stampede the header exists to spread.
      const decided =
        facts.code === 'X_RATE_LIMITED' && (ctx.rateLimit?.retryAfterSeconds ?? 0) > 0
          ? ctx.rateLimit?.retryAfterSeconds
          : undefined;
      const seconds = decided ?? delay.seconds;
      const retryAfter = seconds === undefined ? {} : { 'retry-after': String(seconds) };
      // One sniff, two documents: a browser is never handed a problem document, and an agent is
      // never handed a page. Which of the two a browser gets is the ENVIRONMENT — the overlay
      // prints the cause, the fix and the stack, which is what a visitor may never see.
      if (acceptsHtml(request.raw)) {
        // A 4xx is not a defect to debug, it is a page a visitor will see, so dev asks for the
        // app's own file first (#492, O-492). A 5xx keeps the overlay, and so does a 4xx the app
        // has no file for: in dev the diagnostic beats the framework's generic page.
        // A throw from the hook is caught by `recoverWith` and degrades to the problem document.
        const nativeForm = postedByOwnForm(request.raw);
        const requestLocale = ctx.locale;
        if (nativeForm && !(local && facts.status >= 500)) {
          ctx.locale = formInterstitialLocale(request.raw, ctx) ?? requestLocale;
        }
        const override =
          local && facts.status >= 500 ? undefined : await hooks.errorPage?.(facts.status, ctx);
        if (local && override === undefined) {
          if (nativeForm) ctx.locale = requestLocale;
          // Asked for inside the branch, never above it: the overlay is the only surface a notice
          // has, so a production process — or an agent that asked for json — must not pay a
          // diagnostic's per-request cost to produce findings nothing will render.
          const notices = hooks.devNotices?.(ctx) ?? [];
          return overlayResponse(error, {
            requestId: ctx.requestId,
            method: ctx.method,
            path: ctx.url.pathname,
            buildId: config.buildId,
            ...(notices.length === 0 ? {} : { notices }),
            ...(hooks.devHead === undefined ? {} : { head: hooks.devHead() }),
          });
        }
        // The context stage can fail before preference negotiation set this header.
        if (nativeForm) ctx.headers.set('content-language', ctx.locale);
        return errorPageResponse(
          {
            status: facts.status,
            // The production page: never a driver's own code (`callerCode`).
            code: callerCode(facts),
            path: ctx.url.pathname,
            requestId: ctx.requestId,
            locale: ctx.locale,
            // The rule the 403 page may name, and the one the `authz` stage was evaluating —
            // never a row, never the actor. `forbidden`'s own `fix:` already cites this field.
            ...(ctx.route?.meta.policy === undefined ? {} : { permission: ctx.route.meta.policy }),
            ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }),
            signInPath: config.signInPath,
          },
          { override, headers: retryAfter },
        );
      }
      return problem(error, {
        instance: ctx.url.pathname,
        requestId: ctx.requestId,
        headers: retryAfter,
        // The one call site that can see the config, so it is the one that may reveal an
        // unclassified 500's own text — to a local caller only. Every other `problem()` in this
        // package is a degraded path and stays opaque by default.
        dev: local,
      });
    },

    response: (request, ctx) => {
      // First, so everything below lands on the answer the router, or a form's browser, actually gets.
      const handedOver =
        ctx.response === undefined
          ? undefined
          : (redirectForRouter(request.raw, ctx.response, ctx.url) ??
            leadOn(request.raw, ctx.response, ctx, config.basePath));
      if (handedOver !== undefined) ctx.response = handedOver;
      const response = ctx.response;
      if (response === undefined) return undefined;
      // `Set-Cookie` is the one header that is a LIST of field lines: `set` in this loop kept the
      // last cookie only, and dropped any the handler had put on its own Response.
      for (const [name, value] of ctx.headers) {
        if (name === 'set-cookie') response.headers.append(name, value);
        // The `cache-headers` stage took and reviewed it. Still here, it was written for an answer
        // that then threw, and a refusal keeps its own.
        else if (name !== 'cache-control') response.headers.set(name, value);
      }
      withholdCookieResponse(response);
      for (const [name, value] of Object.entries(
        corsHeaders(config.cors, request.header('origin')),
      )) {
        // `vary` is the one header two stages both contribute to, so it is added and never set:
        // `set` here would drop the cache stage's key (`accept-language`, `cookie`) on the floor.
        if (name === 'vary') addVary(response, [value]);
        else response.headers.set(name, value);
      }
      // After every contributor: a locale read off the URL — or an app whose locale order never
      // reads the header — makes `accept-language` a key nothing varies on, and a CDN keying on it
      // stores one copy per browser for nothing.
      if (!acceptLanguageConsulted(ctx)) dropVary(response, 'accept-language');
      // A handler's CSP and `no-referrer` are kept — it may only narrow (`response.ts`).
      applySecurityHeaders(response, config.security, ctx.https);
      // One reading, two readers: the header and the slow line can never disagree. The breakdown
      // is `x dev`'s only, and its LOCAL caller's (`callerLocality`) — a statement's duration is
      // a timing oracle (`request-timings.ts`), and `x dev --host` puts the process on a LAN.
      const totalMs = elapsedMs(ctx);
      const breakdown =
        config.dev && callerLocality({ ip: ctx.ip, headers: ctx.requestHeaders }) === 'local';
      const timings = breakdown ? requestTimings(ctx) : undefined;
      response.headers.set('server-timing', serverTimingValue(totalMs, timings, breakdown));
      const route = ctx.route?.path ?? UNMATCHED_ROUTE;
      logSlowRequest(ctx, {
        status: response.status,
        route,
        totalMs,
        thresholdMs: slowThresholdMs(config, route),
      });
      return undefined;
    },

    compress: (request, ctx) =>
      ctx.response === undefined
        ? undefined
        : compressResponse(request.raw, ctx.response, {
            anonymous: isAnonymous(ctx.actor),
            signal: ctx.signal,
          }),
  };
  return table;
};
