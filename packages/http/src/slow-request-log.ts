// Single responsibility: the one line a slow request leaves — `http.request.slow` at `warn`, from
// the same accumulator the `Server-Timing` header reads (`request-timings.ts`). No per-request
// access log beside it: the request metric and the trace are that record, and a line per request
// is the log bill nobody reads.

import { renderCauseValue, renderFixLiteral, SEMCONV } from '@ultimat3/core';
import type { HttpConfig } from './config';
import type { RequestContext } from './context';
import { HttpError } from './errors';
import { requestTimings } from './request-timings';
import type { Route } from './router';

/** The message, a stable key a log query and an alert match on. */
export const SLOW_REQUEST_MESSAGE = 'http.request.slow';

export interface SlowRequestInput {
  readonly status: number;
  /** The route PATTERN or the pipeline's one unmatched label — never the path, which may carry a token. */
  readonly route: string;
  /** `elapsedMs(ctx)` as the `Server-Timing` header was given it: one figure, two readers. */
  readonly totalMs: number;
  /** `slowThresholdMs(config, route)`; `0` writes nothing. */
  readonly thresholdMs: number;
}

/**
 * The figure THIS route is judged by: its own `slowRequestMsByRoute` entry, else `slowRequestMs`.
 * `Object.hasOwn`, because the key is a pattern an author wrote: a plain read answers
 * `constructor` with a function.
 */
export const slowThresholdMs = (
  config: Pick<HttpConfig, 'slowRequestMs' | 'slowRequestMsByRoute'>,
  route: string,
): number => {
  const { slowRequestMs, slowRequestMsByRoute = {} } = config;
  return Object.hasOwn(slowRequestMsByRoute, route)
    ? (slowRequestMsByRoute[route] ?? slowRequestMs)
    : slowRequestMs;
};

/** `slowRequestMsByRoute` naming a pattern this server mounts no route at: a figure nothing reads. */
const slowRouteUnmounted = (pattern: string, mounted: readonly string[]): HttpError => {
  // The nearest spellings first: those under the same first segment, else any.
  const head = `/${pattern.split('/')[1] ?? ''}`;
  const near = mounted.filter((path) => path.startsWith(head));
  const shown = [...(near.length > 0 ? near : mounted)].sort().slice(0, 5);
  return new HttpError({
    code: 'X_CONFIG_INVALID',
    cause: `http.slowRequestMsByRoute names ${renderCauseValue(pattern)}, and no route is mounted at that pattern, so its slow-request figure would apply to nothing. Patterns near it: ${shown.join(', ') || 'none'}`,
    fix: `configureHttp({ slowRequestMsByRoute: { ${renderFixLiteral(shown[0], "'/<pattern>'")}: 0 } })   // the pattern as http.route names it in the http.request.slow line`,
    meta: { option: 'slowRequestMsByRoute', value: pattern },
  });
};

/**
 * A pattern no route of the SERVER carries changes nothing, and the flood it was written to end
 * goes on. Asked by `httpServer`, which holds the whole table — never by `httpPipeline`, which a
 * prerender builds over one route.
 */
export const assertSlowRoutesMounted = (config: HttpConfig, routes: readonly Route[]): void => {
  const mounted = new Set(routes.map((route) => route.path));
  for (const pattern of Object.keys(config.slowRequestMsByRoute ?? {})) {
    if (!mounted.has(pattern)) throw slowRouteUnmounted(pattern, [...mounted]);
  }
};

/**
 * Write the line when this request took at least `thresholdMs`. Fields, never interpolation; the
 * request and trace ids ride `ctx.logger`'s own binding. Answers whether it wrote.
 */
export const logSlowRequest = (ctx: RequestContext, input: SlowRequestInput): boolean => {
  const { status, route, totalMs, thresholdMs } = input;
  if (thresholdMs <= 0) return false;
  if (totalMs < thresholdMs) return false;
  const timings = requestTimings(ctx);
  ctx.logger.warn(SLOW_REQUEST_MESSAGE, {
    [SEMCONV.httpRequestMethod]: ctx.method,
    [SEMCONV.httpRoute]: route,
    [SEMCONV.httpResponseStatusCode]: status,
    durationMs: totalMs,
    thresholdMs,
    ...(timings === undefined
      ? {}
      : {
          gateMs: timings.gateMs,
          handlerMs: timings.handlerMs,
          dbStatements: timings.dbStatements,
          dbMs: timings.dbMs,
          renderMs: timings.renderMs,
          cacheHits: timings.cacheHits,
          cacheMisses: timings.cacheMisses,
        }),
  });
  return true;
};
