// `pageTimeout`, as milliseconds: the framework's one duration grammar (`parseDuration`), the one
// `timeout`, `wait` and `retry` are read with. A text it cannot read keeps the default on this
// major and is said once per scrape; the next major refuses it where it is written.

import type { Logger } from '@ultimat3/core';
import { finiteCount, isUltimateError, MAX_TIMER_MS } from '@ultimat3/core';
import { parseDuration } from '@ultimat3/time';
import { clamped } from './rings';

/** The line the warning writes. Stable: an alert is keyed on it. */
const UNREADABLE_EVENT = 'scrape.page_timeout.unreadable';

/** Once per scrape and text per process. Both are the app's own literals, so the set stays small. */
const warned = new Set<string>();

/** Test seam: the next unreadable text warns again. */
export const resetPageTimeoutWarnings = (): void => warned.clear();

/** `'45'`: a bare number of milliseconds, which `parseDuration` refuses and this field has always read. */
const BARE = /^\d+(?:\.\d+)?$/;

/** The milliseconds `text` names, or `undefined` when it names no length of time. */
const written = (text: string): number | undefined => {
  const value = text.trim();
  if (BARE.test(value)) return Number(value);
  try {
    const ms = parseDuration(value);
    return ms < 0 ? undefined : ms;
  } catch (thrown) {
    if (isUltimateError(thrown) && thrown.code === 'X_DURATION_INVALID') return undefined;
    throw thrown;
  }
};

/**
 * Screened under the name the DEFINITION uses, because of where it lands: the robots read's
 * deadline, the session's `timeoutMs`, and through it every actionability budget in the run, where
 * `NaN <= 0` is false so the poll loop never leaves. Zero is refused too: every wait out of time.
 */
export function pageTimeoutMs(
  definition: { readonly name: string; readonly pageTimeout?: string | number | undefined },
  fallback: number,
  logger: Logger,
): number {
  const { name, pageTimeout } = definition;
  if (pageTimeout === undefined) return fallback;
  const ms = typeof pageTimeout === 'number' ? pageTimeout : written(pageTimeout);
  if (ms !== undefined) {
    const whole = finiteCount('the scrape definition', 'pageTimeout', ms, 1);
    return typeof pageTimeout === 'number' ? whole : Math.min(whole, MAX_TIMER_MS);
  }
  const text = JSON.stringify(clamped(String(pageTimeout)));
  const key = JSON.stringify([name, text]);
  if (!warned.has(key)) {
    warned.add(key);
    logger.warn(UNREADABLE_EVENT, {
      cause: `scrape "${name}" declares pageTimeout: ${text}, which is not a length of time, so every browser operation has the default ${String(fallback / 1_000)} seconds; the next major refuses the declaration`,
      fix: `pageTimeout: '30s'   // on scrape("${name}") — or '1m30s', '2 min', 'PT45S', or a number of milliseconds`,
    });
  }
  return fallback;
}
