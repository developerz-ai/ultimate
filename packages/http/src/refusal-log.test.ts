// H7: an anonymous hit on an `auth: 'required'` route is counted every time and logged at `info`
// once per route per minute, `debug` after — one scanner was five `info` lines in 13 minutes. A
// credential checker's own `X_UNAUTHENTICATED` is not routine and stays `warn`.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { collectMetrics, resetMetrics, structuredLogger, UltimateError } from '@ultimat3/core';
import { defineHttpConfig } from './config';
import { requestContext } from './context';
import { isRefusedForNow, routineRefusal } from './error-log-level';
import { registerErrorStatus, resetErrorStatus } from './error-status';
import { HttpError, routeNotFound, unauthenticated } from './errors';
import {
  REFUSAL_WINDOW_KEYS,
  ROUTINE_REFUSAL_WINDOW_MS,
  refusalLogLevel,
  resetRefusalLog,
} from './refusal-log';
import { UltimateRequest } from './request';
import { httpRouter } from './router';
import { stageRunners } from './stages';

beforeEach(() => {
  resetRefusalLog();
  resetMetrics();
});

const refusalCount = (code: string): number =>
  (collectMetrics().metrics.find((m) => m.descriptor.name === 'http_refusals_total')?.points ?? [])
    .filter((point) => point.attributes['code'] === code)
    .reduce((sum, point) => sum + point.value, 0);

const wall = (nowMs: number, route = '/settings') =>
  refusalLogLevel({
    status: 401,
    code: 'X_UNAUTHENTICATED',
    error: unauthenticated(route),
    route,
    nowMs,
  });

describe('a routine refusal', () => {
  test('is info once per route per minute, debug inside the window, info again after it', () => {
    expect(wall(0)).toBe('info');
    expect(wall(1_000)).toBe('debug');
    expect(wall(ROUTINE_REFUSAL_WINDOW_MS - 1)).toBe('debug');
    expect(wall(ROUTINE_REFUSAL_WINDOW_MS)).toBe('info');
  });

  test('past the key cap, the expired windows go first and every live one keeps its minute', () => {
    // A full table of pairs logged a minute ago, then one live pair written last.
    for (let i = 0; i < REFUSAL_WINDOW_KEYS - 1; i += 1) wall(0, `/old/${String(i)}`);
    expect(wall(ROUTINE_REFUSAL_WINDOW_MS, '/live')).toBe('info');
    // A new pair at the cap drops only the expired windows: '/live' stays inside its minute.
    expect(wall(ROUTINE_REFUSAL_WINDOW_MS + 1, '/new')).toBe('info');
    expect(wall(ROUTINE_REFUSAL_WINDOW_MS + 2, '/live')).toBe('debug');
    expect(wall(ROUTINE_REFUSAL_WINDOW_MS + 3, '/new')).toBe('debug');
  });

  test('past the key cap with every window live, only the oldest pair may log at info again', () => {
    for (let i = 0; i < REFUSAL_WINDOW_KEYS; i += 1) wall(i, `/r/${String(i)}`);
    expect(wall(REFUSAL_WINDOW_KEYS, '/one-more')).toBe('info');
    // '/r/0' was the oldest: its window went to make room. '/r/1' and the rest keep theirs.
    expect(wall(REFUSAL_WINDOW_KEYS + 1, '/r/1')).toBe('debug');
    expect(wall(REFUSAL_WINDOW_KEYS + 2, `/r/${String(REFUSAL_WINDOW_KEYS - 1)}`)).toBe('debug');
    expect(wall(REFUSAL_WINDOW_KEYS + 3, '/r/0')).toBe('info');
  });

  test('a window refreshed after its minute moves to the back: the cap drops an older window first', () => {
    expect(wall(0, '/refreshed')).toBe('info');
    expect(wall(1_000, '/early')).toBe('info');
    // Its minute is over: a new info line, written after '/early', so its window is now newer.
    expect(wall(ROUTINE_REFUSAL_WINDOW_MS, '/refreshed')).toBe('info');
    const later = ROUTINE_REFUSAL_WINDOW_MS + 1;
    for (let i = 0; i < REFUSAL_WINDOW_KEYS - 2; i += 1) wall(later + i, `/r/${String(i)}`);
    // At the cap: '/early' is the one in front, expired and dropped; '/refreshed' keeps its minute.
    const full = later + REFUSAL_WINDOW_KEYS;
    expect(wall(full, '/one-more')).toBe('info');
    expect(wall(full + 1, '/refreshed')).toBe('debug');
    expect(wall(full + 2, '/r/0')).toBe('debug');
  });

  test('each route has its own window', () => {
    expect(wall(0, '/settings')).toBe('info');
    expect(wall(10, '/billing')).toBe('info');
    expect(wall(20, '/settings')).toBe('debug');
  });

  test('is counted every time, demoted or not', () => {
    for (let at = 0; at < 5; at += 1) wall(at);
    expect(refusalCount('X_UNAUTHENTICATED')).toBe(5);
  });

  test('a credential checker’s own 401 is not routine: warn, every time', () => {
    const rejected = new HttpError({
      code: 'X_UNAUTHENTICATED',
      cause: 'the password did not match',
      fix: 'sign in again',
    });
    const level = (nowMs: number) =>
      refusalLogLevel({
        status: 401,
        code: 'X_UNAUTHENTICATED',
        error: rejected,
        route: '/s',
        nowMs,
      });
    expect(level(0)).toBe('warn');
    expect(level(1)).toBe('warn');
  });

  test('a 404, 400 and 422 share the window: info once per route per minute, then debug', () => {
    const miss = (status: number, code: string, nowMs: number, route = '/unmatched') =>
      refusalLogLevel({ status, code, error: undefined, route, nowMs });
    expect(miss(404, 'X_NOT_FOUND', 0)).toBe('info');
    expect(miss(404, 'X_NOT_FOUND', 1)).toBe('debug');
    expect(miss(404, 'X_NOT_FOUND', ROUTINE_REFUSAL_WINDOW_MS - 1)).toBe('debug');
    expect(miss(404, 'X_NOT_FOUND', ROUTINE_REFUSAL_WINDOW_MS)).toBe('info');
    // One window per route AND code: a 404 never hides the first 400 or 422 on the same route.
    expect(miss(400, 'X_BAD_REQUEST', 2)).toBe('info');
    expect(miss(422, 'X_VALIDATION', 3)).toBe('info');
    expect(miss(422, 'X_VALIDATION', 4)).toBe('debug');
    expect(refusalCount('X_NOT_FOUND')).toBe(4);
  });

  test('a 401 window never swallows the first 404 on the same route', () => {
    expect(wall(0, '/settings')).toBe('info');
    expect(
      refusalLogLevel({
        status: 404,
        code: 'X_NOT_FOUND',
        error: undefined,
        route: '/settings',
        nowMs: 1,
      }),
    ).toBe('info');
  });

  test('a 5xx is never counted as a refusal and stays error', () => {
    expect(
      refusalLogLevel({ status: 500, code: 'X_INTERNAL', error: undefined, route: '/', nowMs: 0 }),
    ).toBe('error');
    expect(refusalCount('X_INTERNAL')).toBe(0);
  });
});

/** An app's own 503: its breaker is open, and it says when to come back. */
const closedForNow = (retryAfterSeconds?: number) =>
  new UltimateError({
    code: 'X_PARTNER_DEGRADED',
    cause: 'the breaker for this partner is open',
    fix: 'wait for Retry-After, then send the request again',
    ...(retryAfterSeconds === undefined ? {} : { meta: { retryAfterSeconds } }),
  });

describe('a 5xx the app refuses on purpose', () => {
  // The status is the code's own, declared once, as an answer's is.
  beforeEach(() => registerErrorStatus({ X_PARTNER_DEGRADED: 503 }));
  afterEach(() => resetErrorStatus());

  const level = (status: number, error: unknown, nowMs = 0) =>
    refusalLogLevel({ status, code: 'X_PARTNER_DEGRADED', error, route: '/v1/runs', nowMs });

  test('a marked 503 that names its delay is warn and counted, every time', () => {
    expect(level(503, routineRefusal(closedForNow(30)))).toBe('warn');
    expect(level(503, routineRefusal(closedForNow(30)), 1)).toBe('warn');
    expect(refusalCount('X_PARTNER_DEGRADED')).toBe(2);
  });

  test('unmarked it is a fault, delay or not: the mark is the statement, the delay is its proof', () => {
    expect(level(503, closedForNow(30))).toBe('error');
    expect(level(503, routineRefusal(closedForNow()))).toBe('error');
    expect(refusalCount('X_PARTNER_DEGRADED')).toBe(0);
  });

  // What is quiet here is what a retry under the same key runs again (`@ultimat3/action`): one rule.
  test('a marked object that is no UltimateError is a fault, as it is to the idempotency gate', () => {
    const plain = { code: 'X_PARTNER_DEGRADED', meta: { retryAfterSeconds: 30 } };
    expect(isRefusedForNow(routineRefusal(plain))).toBe(false);
    expect(level(503, plain)).toBe('error');
  });

  test('no other 5xx is a refusal, marked or not', () => {
    expect(level(500, routineRefusal(closedForNow(30)))).toBe('error');
    expect(level(502, routineRefusal(closedForNow(30)))).toBe('error');
  });
});

/** The levels of the `error-map` stage's line over five requests to `path`, each failing `fail`. */
async function errorMapLevels(path: string, fail: () => unknown): Promise<unknown[]> {
  const config = defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false, buildId: null });
  const levels: unknown[] = [];
  const run = stageRunners({
    table: httpRouter([]),
    config,
    limiter: {
      scope: 'process',
      check: async () => ({}) as never,
      peek: async () => ({}) as never,
      headers: () => ({}),
      assert: async () => ({}) as never,
    },
    hooks: {},
    middleware: [],
  });
  for (let hit = 0; hit < 5; hit += 1) {
    const url = new URL(`http://app.test${path}`);
    const ctx = requestContext({
      url,
      method: 'GET',
      role: 'web',
      config,
      logger: structuredLogger({
        level: 'trace',
        writer: (line) => levels.push((JSON.parse(line) as { level: unknown }).level),
      }),
    });
    ctx.error = fail();
    await run['error-map'](new UltimateRequest(new Request(url), ctx), ctx);
  }
  return levels;
}

describe('the error-map line for a scanner', () => {
  test('on a required route: the first is info, the next four are debug', async () => {
    const levels = await errorMapLevels('/settings', () => unauthenticated('/settings'));
    expect(levels).toEqual(['info', 'debug', 'debug', 'debug', 'debug']);
  });

  test('walking unmatched paths: the first 404 is info, the next four are debug', async () => {
    let n = 0;
    const levels = await errorMapLevels('/wp-login.php', () => {
      n += 1;
      return routeNotFound('GET', `/probe-${String(n)}`);
    });
    expect(levels).toEqual(['info', 'debug', 'debug', 'debug', 'debug']);
  });
});
