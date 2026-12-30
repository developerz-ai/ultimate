// Single responsibility: the log level of the one line the `error-map` stage writes per failed
// request. Every 4xx was logged at `error`, so an alert keyed on error lines paged for a typo'd URL.

import { isUltimateError } from '@ultimat3/core';
import { statusFor } from './error-status';
import { retryAfterOf } from './retry-after';

/**
 * Refusals that are routine by construction: `unauthenticated()` — a signed-in page asked by
 * nobody, mostly scanners in production. Marked at the factory, so the same CODE raised by a
 * credential checker that rejected something (`@ultimat3/auth`'s wrong password) stays `warn`.
 */
const routine = new WeakSet<object>();

const isRoutine = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && routine.has(error);

/**
 * Marks a refusal this server makes ON PURPOSE, before it did any of the work. Returns the error.
 *
 * A 4xx is then logged at `info`. A 503 that says when to come back (`meta.retryAfterSeconds`, the
 * `Retry-After` header) is logged at `warn` and is no event for the error monitor: a breaker that is
 * open refuses every caller and nothing is broken here. A 503 with no delay, and any other 5xx, stay
 * faults whatever marked them: a refusal that works can name the moment it ends.
 *
 * And one that names it is no outcome of an `Idempotency-Key`: the request sent again under the same
 * key runs. So never mark what is thrown after a write that may have landed.
 *
 *   throw routineRefusal(new PartnerDegraded({ retryAfterSeconds }));
 */
export const routineRefusal = <E extends object>(error: E): E => {
  routine.add(error);
  return error;
};

const namesItsEnd = (error: unknown): boolean =>
  isRoutine(error) && retryAfterOf(error) !== undefined;

/**
 * A marked refusal that says when to come back: nothing was done, and the same request may be sent
 * then. Never one its caller is answered as a fault, any 5xx but the 503: the mark changes nothing there.
 */
export const isRefusedForNow = (error: unknown): boolean => {
  if (!namesItsEnd(error) || !isUltimateError(error)) return false;
  const status = statusFor(error.code);
  return status < 500 || status === 503;
};

/**
 * `error` for 5xx — the server failed — save the 503 a `routineRefusal` puts at `warn`. `warn` for
 * 401/403/429 — a refused credential, a refused permission or a limit, each worth seeing in bulk.
 * `info` for every other 4xx — the caller's own mistake, which the problem document already
 * explained to them — and for a `routineRefusal`. The error monitor asks this too: `error`, and
 * nothing else, is a fault it hears of (`recordFault`).
 */
export const errorLogLevel = (status: number, error?: unknown): 'error' | 'warn' | 'info' => {
  if (status >= 500) return status === 503 && isRefusedForNow(error) ? 'warn' : 'error';
  if (isRoutine(error)) return 'info';
  return status === 401 || status === 403 || status === 429 ? 'warn' : 'info';
};
