// How loud a run's one failure line is. `scrape.failed` was `error` whatever ended the run, so an
// alert on it paged for a person who pressed stop: 35 of one app's 312 such lines in a day.

import { errorCode } from './failures';

export type FailureLevel = 'debug' | 'info' | 'warn' | 'error';

/** By code: `{ X_SCRAPE_AUTH_FAILED: 'warn' }`. A code with no row is `'error'`. */
export type FailureLevels = Readonly<Record<string, FailureLevel>>;

/**
 * What the run's own signal says when it was STOPPED rather than failed: a cancel, a deploy, a run
 * that is another worker's now. The job says which, on its own line and at its own level. A timeout
 * is not here: the scrape took too long, and that is a failure of the scrape.
 */
const STOPS: ReadonlySet<string> = new Set(['X_ABORTED', 'X_DRAINING', 'X_JOB_LEASE_LOST']);

/**
 * Read off the SIGNAL first: a body that is cut short throws whatever it was in the middle of. A
 * reason with no code is a caller's plain `abort()`.
 */
export const wasStopped = (signal: AbortSignal | undefined, thrown: unknown): boolean => {
  if (signal?.aborted !== true) return errorCode(thrown) === 'X_ABORTED';
  const reason = errorCode(signal.reason);
  return reason === undefined || STOPS.has(reason);
};

export function failureLevel(
  thrown: unknown,
  signal: AbortSignal | undefined,
  levels: FailureLevels | undefined,
): FailureLevel {
  if (wasStopped(signal, thrown)) return 'info';
  const code = errorCode(thrown);
  // `hasOwn`: the code can come off a plain object that crossed a process.
  return code !== undefined && levels !== undefined && Object.hasOwn(levels, code)
    ? (levels[code] ?? 'error')
    : 'error';
}
