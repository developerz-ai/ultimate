// How loud a run's one failure line is. `scrape.failed` was `error` whatever ended the run, so an
// alert on it paged for a person who pressed stop: 35 of one app's 312 such lines in a day.

import { LOG_LEVELS, type LogLevel } from '@ultimat3/core';
import { errorCode } from './failures';
import type { ScrapeDefinition } from './scrape';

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
  levels: ScrapeDefinition<unknown, unknown>['failureLogLevels'],
): Exclude<LogLevel, 'silent'> {
  if (wasStopped(signal, thrown)) return 'info';
  const code = errorCode(thrown);
  if (code === undefined || typeof levels !== 'object' || levels === null) return 'error';
  try {
    const configured: unknown = Object.hasOwn(levels, code) ? levels[code] : undefined;
    // A declaration from JavaScript must not dispatch to a non-emitting logger member.
    const level = LOG_LEVELS.find((candidate) => candidate === configured);
    return level === undefined || level === 'silent' ? 'error' : level;
  } catch {
    // An unreadable override must not replace the run's failure or skip its accounting.
    return 'error';
  }
}
