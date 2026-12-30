// Single responsibility: what the `error-map` stage's line costs for a refusal. Every 4xx is counted
// (`http_refusals_total{code}`); one logged at `info` — the login wall a scanner walks into, a 404,
// 400 or 422 — is `info` once per route and code per minute and `debug` after that, so one scanner
// is not a line per probe (measured in production) and the count still says how many there were.

import { counter } from '@ultimat3/core';
import { errorLogLevel } from './error-log-level';

export type RefusalLogLevel = 'error' | 'warn' | 'info' | 'debug';

/** How long one route's `info` refusal stays at `debug` after the `info` line that stood for it. */
export const ROUTINE_REFUSAL_WINDOW_MS = 60_000;

/**
 * route + code → when its last `info` line was written (`performance.now()`), held in the order those
 * lines were written. Bounded by the route table times the code registry; the ceiling is the belt
 * for a table nobody expected, never a tuning knob. Keyed by the code too, so a 401 on a route never
 * hides the first 404 on it.
 */
const lastInfo = new Map<string, number>();

/**
 * The most route + code windows held at once. A pair past it first drops every window that has
 * already expired; only when all of them are live does it drop the OLDEST one, which may then log
 * at `info` again inside its minute. The promise holds for up to this many pairs a minute.
 */
export const REFUSAL_WINDOW_KEYS = 4_096;

/** Make room for one more window: the expired ones first, else the oldest live one. */
const makeRoom = (nowMs: number): void => {
  let dropped = false;
  for (const [key, at] of lastInfo) {
    if (nowMs - at < ROUTINE_REFUSAL_WINDOW_MS) break;
    lastInfo.delete(key);
    dropped = true;
  }
  if (dropped) return;
  const oldest = lastInfo.keys().next();
  if (oldest.done !== true) lastInfo.delete(oldest.value);
};

const refusals = () =>
  counter('http_refusals_total', {
    unit: '{request}',
    description: 'Requests refused with a 4xx before or by the handler, by error code',
  });

export interface RefusalLine {
  readonly status: number;
  readonly code: string;
  readonly error: unknown;
  readonly retryAfter?: { readonly seconds: number | undefined } | undefined;
  /** The route PATTERN, or the unmatched label — one window per route, never per path. */
  readonly route: string;
  /** `performance.now()` at the decision; the request's own clock read, injected by a test. */
  readonly nowMs: number;
}

/**
 * The level for this failure's line, and the count. Every 4xx `errorLogLevel` answers `info` for is
 * windowed: a `routineRefusal()` (401/403/429 otherwise `warn`) and the caller's own mistakes — 404,
 * 400, 422 — which an unauthenticated scanner otherwise turned into one line per probe. A `warn`
 * (a credential checker's own `X_UNAUTHENTICATED`) is never demoted here.
 */
export const refusalLogLevel = (line: RefusalLine): RefusalLogLevel => {
  const level = errorLogLevel(line.status, line.error, line.retryAfter);
  if (line.status < 400 || line.status >= 500) return level;
  refusals().add(1, { code: line.code });
  if (level !== 'info') return level;
  const key = `${line.route}\u0000${line.code}`;
  const last = lastInfo.get(key);
  if (last !== undefined && line.nowMs - last < ROUTINE_REFUSAL_WINDOW_MS) return 'debug';
  // Re-inserted at the back, so the map stays in the order its `info` lines were written.
  lastInfo.delete(key);
  if (lastInfo.size >= REFUSAL_WINDOW_KEYS) makeRoom(line.nowMs);
  lastInfo.set(key, line.nowMs);
  return 'info';
};

/**
 * Forget every route's window. On `@ultimat3/http/adapter` for the `@ultimat3/testing` preload,
 * which runs it at each file boundary of a shared worker (an isolated file gets a fresh module, so
 * fresh state): a file asserting a refusal's `info` line is not handed a `debug` one because an
 * earlier file on the same worker met that refusal within the minute.
 */
export const resetRefusalLog = (): void => {
  lastInfo.clear();
};
