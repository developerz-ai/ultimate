// The shared rate-limit store's own deadline on one round trip. The pool's unanswered-statement
// bound (statement_timeout + 5 s) is sized for the app's work; a limiter that waits it out spends
// a request's whole budget deciding whether to admit it, then the request's own statement waits a
// second bound. Past this deadline the store degrades (`rate-limit-degrade.ts`) instead.

import { assert, finiteCount, MAX_TIMER_MS, type Scheduler } from '@ultimat3/core';
import { HttpError } from './errors';

/**
 * Measured 2026-11-06, Bun 1.3, Postgres 17 on loopback, `web` pool (max 20), three runs each: a
 * cold first statement (connect + SCRAM) 15–31 ms; a warm take p99 0.4 ms; 100 concurrent takes on
 * ONE hot key (row-lock queue) max 11.3 ms. 250 ms is ~8x the worst cold connect and ~20x the
 * worst contended take, and costs a blackholed request a quarter second instead of ~16 s.
 */
export const RATE_LIMIT_STORE_DEADLINE_MS = 250;

/** Unreffed: a deadline guards work in flight and must never keep a finished process alive. */
const unrefSchedule: Scheduler = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

export interface StoreDeadline {
  /**
   * The answer to what `send` sent, or `X_RATE_LIMIT_STORE_TIMEOUT` once `deadlineMs` passes first;
   * the signal `send` is handed fires then, with that error.
   */
  bound<T>(statement: 'take' | 'peek', send: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

/** Which store's factory a refusal names — the one the author raises `deadlineMs` on. */
export type SharedStoreOwner = 'postgresRateLimitStore' | 'redisRateLimitStore';

/** The command that checks the store a timeout names: no table indexed by a value. */
const fixFor = (owner: SharedStoreOwner): string =>
  owner === 'redisRateLimitStore'
    ? 'redis-cli -u "$REDIS_URL" --latency   # a Redis that is slow rather than gone takes redisRateLimitStore({ client, deadlineMs }) raised in the boot that builds it'
    : 'x doctor --json   # names the database binding this pod cannot reach; a database that is slow rather than gone takes postgresRateLimitStore({ executor, deadlineMs }) raised in the boot that builds it';

export const rateLimitStoreTimeout = (
  statement: string,
  deadlineMs: number,
  owner: SharedStoreOwner = 'postgresRateLimitStore',
): HttpError =>
  new HttpError({
    code: 'X_RATE_LIMIT_STORE_TIMEOUT',
    cause: `the shared rate-limit store's ${statement} statement did not answer within ${String(deadlineMs)} ms, so this decision was taken from this pod's memory`,
    fix: fixFor(owner),
    meta: { statement, deadlineMs },
  });

/**
 * A statement given up is cancelled by the signal, or it keeps its connection for as long as whatever
 * holds it up does: behind a lock a few takes emptied the pool, and the app's own statements were
 * refused. `Promise.race` keeps its late rejection handled. A path that is dead takes no cancel, and
 * the pool's own sweep still retires that statement at its bound.
 */
export function storeDeadline(
  deadlineMs: number = RATE_LIMIT_STORE_DEADLINE_MS,
  schedule: Scheduler = unrefSchedule,
  owner: SharedStoreOwner = 'postgresRateLimitStore',
): StoreDeadline {
  finiteCount(owner, 'deadlineMs', deadlineMs, 1);
  const handle = owner === 'postgresRateLimitStore' ? 'executor' : 'client';
  assert(
    deadlineMs <= MAX_TIMER_MS,
    `${owner} deadlineMs is ${String(deadlineMs)}, past the longest delay a timer holds, so it would fire at once`,
    `${owner}({ ${handle}, deadlineMs: ${String(RATE_LIMIT_STORE_DEADLINE_MS)} })   # or any whole number of ms up to ${String(MAX_TIMER_MS)}`,
  );
  return {
    bound<T>(statement: 'take' | 'peek', send: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const givenUp = new AbortController();
      const sending = send(givenUp.signal);
      let cancel: () => void = () => undefined;
      const late = new Promise<never>((_, reject) => {
        cancel = schedule(() => {
          const error = rateLimitStoreTimeout(statement, deadlineMs, owner);
          reject(error);
          givenUp.abort(error);
        }, deadlineMs);
      });
      return Promise.race([sending, late]).finally(() => cancel());
    },
  };
}
