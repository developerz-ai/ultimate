// THE request lifecycle: which stages exist, in what ORDER, why — and the one loop that drives a
// request through them.
//
// The order IS the framework's guarantee, an explicit array and not a middleware stack, so nothing
// can skip a stage and `/_x` and `pipeline.test.ts` can both read it. The other two thirds of the
// lifecycle are siblings: `stages.ts` owns what each stage does, and `finalize.ts` owns the promise
// that the tail always answers rather than rejecting.
import {
  beginWork,
  instrument,
  recordRequest,
  runWithContext,
  SEMCONV,
  subscribed,
  withSpan,
} from '@ultimat3/core';
import { defineHttpConfig, type HttpConfig } from './config';
import { asCtx, elapsedMs, type RequestContext, requestContext } from './context';
import { readCorrelation } from './correlation';
import { type Deadline, startDeadline } from './deadline';
import { metBeforeWork } from './error-facts';
import { pipelineNoResponse } from './errors';
import { answerableError, bindLateFault } from './fault-report';
import { recoverWith, runFinalize } from './finalize';
import { clientAddress, clientUsedHttps } from './forwarded';
import type { ServerHooks } from './hooks';
import type { Middleware } from './middleware';
import { peerIdentity } from './peer-identity';
import { assertRateLimitScope, type RateLimiter, rateLimiter } from './rate-limit';
import { assertRouteBuckets, withRouteBuckets } from './rate-limit-buckets';
import { assertInstalledRateLimitScope } from './rate-limit-installed';
import { UltimateRequest } from './request';
import { problem } from './response';
import type { RouteTable } from './router';
import {
  type Stage,
  type StageDoc,
  type StagePhase,
  stageRunners,
  UNMATCHED_ROUTE,
} from './stages';

export const PIPELINE_STAGES: readonly StageDoc[] = [
  {
    name: 'request-id',
    phase: 'request',
    why: 'first: every log line, span, error body and problem document quotes it, so it must be on the response before anything can fail',
  },
  {
    name: 'admit',
    phase: 'request',
    why: 'second, and before every other stage does any work: a draining process answers 503 here rather than accepting work it will abandon, and past maxInflight a request is shed with Retry-After before it can queue behind the pool that is already the bottleneck',
  },
  {
    name: 'trace',
    phase: 'request',
    why: 'publishes the trace id the root span already carries — the span is started before stage 1, from the inbound traceparent, because one started here would exclude every stage above it and could not adopt the caller as its parent',
  },
  {
    name: 'context',
    phase: 'request',
    why: "creates the ambient context and binds the matched route; build skew is checked here because a stale client must be told to reload before it gets a 404 for a route it no longer knows — and a client-router request the route may not answer (a prefetch it did not opt into, a soft visit to anything but a page of that router's surface) is answered here, before auth or any app code runs",
  },
  {
    name: 'locale',
    phase: 'request',
    why: 'before auth: even a 401 body is localised, and no date/money formatter may run without an explicit locale + IANA tz',
  },
  {
    name: 'auth',
    phase: 'request',
    beforeWork: true,
    why: 'before rate limiting so the limiter keys per actor and per tenant instead of punishing a shared NAT address — and a request that FAILS a required route is refused here, so this stage spends an allowance keyed on the address alone for it: a failed credential is metered, a signed-in caller behind the same address is not',
  },
  {
    name: 'rate-limit',
    phase: 'request',
    beforeWork: true,
    why: 'before the body is read: a limited request must never make the server allocate its payload',
  },
  {
    name: 'csrf',
    phase: 'request',
    why: 'after auth so it knows who is calling: a bearer token is exempt (not ambient), and an anonymous write is judged like a signed-in one whenever it carries browser evidence, because a forged sign-in is a forged write — and before body so a forged write never makes the server allocate its payload. CORS cannot cover this: application/x-www-form-urlencoded is a simple content type, so a cross-site form post is sent and executed and only the RESPONSE is withheld',
  },
  {
    name: 'body',
    phase: 'request',
    why: 'before authz because policies take the parsed input as their subject (ownsPost(actor, input.postId))',
  },
  {
    name: 'authz',
    phase: 'request',
    why: 'the last gate, and only for a route whose policy nothing downstream evaluates: one policy, decided here exactly as it is in jobs, live queries and MCP tools. A route marked enforcedBy: handler is skipped, because its handler holds the row this stage cannot load',
  },
  { name: 'handler', phase: 'terminal', why: 'the only stage that is app code' },
  {
    name: 'cache-headers',
    phase: 'finalize',
    why: 'after the handler so a handler can override the route default, and before response so a directive cannot drop a security header',
  },
  {
    name: 'error-map',
    phase: 'recover',
    why: 'the single place a throw becomes a status: problem+json for agents and RPC, the dev overlay for browsers',
  },
  {
    name: 'response',
    phase: 'finalize',
    why: 'after every stage that decides a header: a redirect answered to a client-router request becomes 204 + x-ultimate-location (the router follows it once, never fetch), one that answers a form post and leaves this origin becomes the page that leads on (form-action stops the redirect itself), then CORS, security headers, server-timing and the accumulated context headers are merged onto whatever the stages produced',
  },
  {
    name: 'compress',
    phase: 'finalize',
    why: 'last: it reads the final cache-control, so a private answer can never be coded (BREACH), and rebuilds the response with every header already on it. Only a public text answer with a declared length is ever read, so no other response pays for this stage',
  },
];

/**
 * `GET /posts/:id` — the route pattern, or the bare method when nothing matched (OpenTelemetry's
 * HTTP server span rule). Exported for the test that pins it; never built from `url.pathname`.
 */
export const routeSpanName = (method: string, routePath: string | undefined): string =>
  routePath === undefined ? method : `${method} ${routePath}`;

export interface PipelineDeps {
  readonly table: RouteTable;
  readonly config?: HttpConfig;
  readonly hooks?: ServerHooks;
  readonly middleware?: readonly Middleware[];
  /**
   * A limiter built elsewhere — `httpServer` is the one supported way, and it hands over a
   * limiter over the INSTALLED store built from the SAME merged config this constructor would.
   * One passed from anywhere else resolves bucket names against the table IT closed over, which
   * is why `assertRouteBuckets` compares that table against the routes' declarations and refuses
   * a limiter that cannot enforce one (`X_RATE_LIMIT_BUCKET_UNBOUND`) rather than letting the
   * name fall through to `default`.
   */
  readonly limiter?: RateLimiter;
}

export interface HandleInit {
  readonly role: RequestContext['role'];
  readonly ip?: string | null;
}

export interface Pipeline {
  readonly stages: readonly Stage[];
  readonly config: HttpConfig;
  /**
   * Runs the full lifecycle for one request and always resolves to a Response — a stage that
   * throws after the handler, or while rendering another stage's throw, degrades to the coded
   * 500 (`X_PIPELINE_FINALIZE_FAILED`) rather than rejecting. A caller has a socket open.
   */
  handle(request: Request, init: HandleInit): Promise<Response>;
}

/** The request span's id attribute: framework-specific, so `ultimate.*` — `x dev` joins on it. */
export const REQUEST_ID_ATTRIBUTE = 'ultimate.request_id';

export const httpPipeline = (deps: PipelineDeps): Pipeline => {
  // Routes first, config second, and the merge here: `defineHttpConfig` cannot see a route, so a
  // bucket a route declares only becomes real at the construction that holds both. Idempotent, so
  // a config `httpServer` already merged passes through unchanged.
  const config = withRouteBuckets(deps.config ?? defineHttpConfig(), deps.table.routes);
  const limiter = deps.limiter ?? rateLimiter({ config: config.rateLimit });
  // Here rather than in `httpServer`: this is the one construction path every server, test and
  // embedder shares, so a limiter that cannot keep the app's declaration is refused exactly once.
  // Two halves of one question — where the counters live, and which buckets the limiter holds.
  assertRateLimitScope(config.rateLimit, limiter);
  // The third half: where an action's or a query's declared `rateLimit:` is counted. Under a
  // `'shared'` declaration that store is held to the same promise as this pipeline's own.
  assertInstalledRateLimitScope(config.rateLimit);
  assertRouteBuckets(limiter, deps.table.routes);
  const run = stageRunners({
    table: deps.table,
    config,
    limiter,
    hooks: deps.hooks ?? {},
    middleware: deps.middleware ?? [],
  });
  const stages: readonly Stage[] = PIPELINE_STAGES.map((doc) => ({ ...doc, run: run[doc.name] }));

  const byPhase = (phase: StagePhase): readonly Stage[] =>
    stages.filter((stage) => stage.phase === phase);
  const requestStages = byPhase('request');
  const finalizeStages = byPhase('finalize');
  const terminal = stages.find((stage) => stage.phase === 'terminal');
  const recovered = recoverWith(stages.find((stage) => stage.phase === 'recover'));

  // RETURNS the answer and never writes `ctx.response`: under a deadline this keeps running after
  // the 504 won the race, and an orphan that could write the slot replaced the answer mid-finalize
  // — a 200 with no security headers, no request id and no cookies.
  const runStages = async (
    request: UltimateRequest,
    ctx: RequestContext,
  ): Promise<Response | undefined> => {
    let beforeWork = false;
    try {
      for (const stage of requestStages) {
        beforeWork = stage.beforeWork === true;
        const short = await stage.run(request, ctx);
        if (short !== undefined) return short;
      }
    } catch (error) {
      throw beforeWork ? metBeforeWork(error) : error;
    }
    if (ctx.response !== undefined || terminal === undefined) return ctx.response;
    return (await terminal.run(request, ctx)) ?? new Response(null, { status: 204 });
  };

  const execute = async (
    request: UltimateRequest,
    ctx: RequestContext,
    deadline: Deadline,
  ): Promise<Response> => {
    try {
      const work = runStages(request, ctx);
      if (deadline.expired === undefined) ctx.response = await work;
      else {
        // The abort is the cooperative half and app code that reads `ctx.signal` unwinds on its
        // own; this race is the half that answers the SOCKET when it does not. `work` keeps its
        // own handler either way — a rejection arriving after the deadline already won is still
        // a rejection, and an unhandled one takes the process down.
        let settled = false;
        const settle = (): void => {
          settled = true;
        };
        void work.then(settle, settle);
        try {
          // The slot is written from the race's WINNER alone, so the orphan's answer has nowhere
          // to land however few microtasks behind the 504 it is.
          ctx.response = await Promise.race([work, deadline.expired]);
        } finally {
          // The deadline won and the handler is still running: it holds its pool slot and
          // whatever it was writing. The caller's own count ends when this response leaves, so
          // the orphan is counted in its own right until it settles — a drain that saw an idle
          // process here closed the pool under it.
          if (!settled) {
            const done = beginWork();
            const sent = ctx.response;
            // Nobody will read the orphan's answer; a stream it built is cancelled, not leaked.
            // Never the answer that WAS sent: an orphan whose later stage finds the slot filled
            // (`runStages` returns `ctx.response`) hands back the 504 the caller is still reading.
            const drop = (answer?: Response): void => {
              done();
              if (answer === sent || answer === ctx.response) return;
              void answer?.body?.cancel().catch(() => undefined);
            };
            void work.then(drop, () => drop());
          }
        }
      }
    } catch (error) {
      // A caller that hung up is `X_ABORTED` (499), not the handler's 500 (`fault-report.ts`).
      ctx.error = answerableError(error, ctx);
      ctx.response = await recovered(request, ctx);
    }
    // `finalize.ts`, not a loop here: these two stages run after the request is already answered
    // or already failed, so a throw of their own has nothing left to catch it — and `handle`
    // promises a Response.
    await runFinalize(finalizeStages, request, ctx, recovered);
    return ctx.response ?? problem(pipelineNoResponse('response'));
  };

  return {
    stages,
    config,
    async handle(raw, init) {
      const url = new URL(raw.url);
      // Before the context and before the span, in this order on purpose. `startSpan` resolves
      // its parent from `currentSpanContext()`, which reads `ctx.traceId` — so a `traceparent`
      // parsed by a stage arrived one frame too late, every time: the caller's trace was
      // discarded and the root span kept an id the logs beside it never mentioned.
      const correlation = readCorrelation(raw.headers, config);
      const deadline = startDeadline({
        headers: raw.headers,
        config,
        method: raw.method.toUpperCase(),
        pathname: url.pathname,
        // The caller-went-away half of `ctx.signal`, which `context.ts` documented and nothing
        // wired: without it a closed tab kept its handler, its pool slot and its vendor
        // connection alive for the whole `requestTimeoutMs`.
        clientSignal: raw.signal,
      });
      const forwarded = {
        headers: raw.headers,
        config,
        socketAddress: init.ip ?? null,
        urlProtocol: url.protocol,
      };
      const ctx = requestContext({
        url,
        method: raw.method,
        role: init.role,
        config,
        requestId: correlation.requestId,
        traceId: correlation.traceId,
        parentSpanId: correlation.parentSpanId,
        // Resolved here, not in `server.ts`: `pipeline.fetch()` is the supported way to test a
        // route and it must take the identical path a socket does.
        ip: clientAddress(forwarded),
        https: clientUsedHttps(forwarded),
        // The mesh's assertion about the caller's certificate, read at the SAME hop index as the
        // address — an identity from an untrusted hop authenticates, which is worse than none.
        peer: peerIdentity(forwarded),
        signal: deadline.signal,
        // The number behind that signal. `traceHeaders()` in core reads it off the ambient
        // context, so every outbound hop this request makes carries what is LEFT of the budget
        // rather than letting the next service start a fresh one of its own.
        deadlineAt: deadline.deadlineAt,
        // The context is what app code reaches through core's ALS; without the inbound headers
        // on it, a cookie the server itself set could never be read back on the next request,
        // and `ctx.session` had no way to exist.
        requestHeaders: raw.headers,
      });
      // The hooks a fault AFTER the response left is recorded with (`reportLateFault`).
      bindLateFault(ctx, deps.hooks ?? {});
      const request = new UltimateRequest(raw, ctx);
      // The ALS scope is entered here, before stage 1, so every stage — and everything
      // a handler calls — sees the same context object without threading it by hand.
      return await runWithContext(asCtx(ctx), () =>
        withSpan(
          // The METHOD alone until the router has spoken — never the concrete path. A URL is
          // attacker-chosen and carries capability tokens (`/r/<token>`, `/ics/<token>.ics`), and
          // a span name is exported verbatim to every collector. `routeSpanName` renames it to
          // the route PATTERN once one matched.
          ctx.method,
          async (span) => {
            // This package's ONE metrics call site. `finally`, not the happy line: `execute`
            // answers every stage's throw with a problem response, but a counter that skipped the
            // requests the server handled worst is the one an autoscaler must not have — so a
            // rejection nothing here predicted still counts, at the 500 such a request gets from
            // the caller either way.
            let status = 500;
            let failure: { readonly error: unknown } | undefined;
            try {
              const response = await execute(request, ctx, deadline);
              status = response.status;
              span.updateName(routeSpanName(ctx.method, ctx.route?.path));
              // The root span of every request carried no attributes at all, so an exporter got a
              // name and a duration and nothing to correlate: which request, which outcome. These
              // are what a reader joins on — `x-request-id` off the response, the status the client
              // saw, and the method/route split out of the span name. OpenTelemetry's STABLE http server names (v31). `url.path` is deliberately absent:
              // it is the concrete path, and a capability URL (`/r/<token>`) would put the token
              // in every trace store this span is exported to — `http.route` carries the pattern.
              span.setAttributes({
                [REQUEST_ID_ATTRIBUTE]: ctx.requestId,
                [SEMCONV.httpRequestMethod]: ctx.method,
                [SEMCONV.httpRoute]: ctx.route?.path ?? UNMATCHED_ROUTE,
                [SEMCONV.httpResponseStatusCode]: response.status,
                [SEMCONV.urlScheme]: ctx.https ? 'https' : 'http',
                [SEMCONV.serverAddress]: url.hostname,
              });
              return response;
            } catch (error) {
              failure = { error };
              throw error;
            } finally {
              // The route PATTERN (`/posts/:id`), exactly as the span above is named: a metric is
              // a stored series per label set, and a concrete path is attacker-chosen and may
              // carry a token. And `recordRequest` folds the status to its class for the same
              // reason. Nothing here is attacker-chosen or per-user.
              recordRequest({
                method: ctx.method,
                route: ctx.route?.path ?? UNMATCHED_ROUTE,
                status,
                durationMs: elapsedMs(ctx),
              });
              // A live timer keeps the event loop from going idle, so a process that answered
              // every request would still refuse to exit for the length of one timeout.
              // Cleared at the HEADERS, on purpose: the deadline bounds time-to-headers, and a body
              // streamed after this (SSE, an agent's answer) must be able to outlive it — the caller
              // going away is what ends that (`pipeline-deadline.test.ts`).
              deadline.clear();
              // The bus event, last so a throwing (strict) subscriber cannot leak the timer. Every
              // request, sampled or not — the span reaches an exporter only when sampled. `route`
              // is the PATTERN, or `undefined` when nothing matched.
              if (subscribed('http.request')) {
                instrument('http.request', {
                  method: ctx.method,
                  route: ctx.route?.path,
                  status,
                  durationMs: elapsedMs(ctx),
                  ...failure,
                });
              }
            }
          },
          {
            kind: 'server',
            // Explicit, and the whole point of parsing `traceparent` up here: without it
            // `startSpan` falls back to `currentSpanContext()` — the context's own traceId, with
            // an empty spanId — which produces a root span with no parent and a trace the caller
            // never heard of.
            ...(correlation.parent === undefined ? {} : { parent: correlation.parent }),
          },
        ),
      );
    },
  };
};
