/**
 * How old a held page is, against what its route allows: fresh, expired, or past being an answer.
 * Split from `render-isr.ts`, which decides what to do about each.
 */

import { entryTtlMs } from './render-isr-result';
import type { IsrPolicy } from './render-isr-routes';
import type { IsrEntry } from './render-isr-store';

/** How far ahead of this process's clock a page may be stamped: another's differs by that much at most. */
const CLOCK_SLACK_MS = 60_000;

/**
 * Past its TTL. A page only a tag revalidates (`null`) never is. One from the future was stamped by a clock
 * that was wrong or has been set back since: how old it is nobody knows, and it was fresh until then.
 */
function isExpired(entry: IsrEntry, now: number): boolean {
  const ttlMs = entryTtlMs(entry);
  const ageMs = now - entry.generatedAt;
  return ttlMs !== null && (ageMs >= ttlMs || ageMs < -CLOCK_SLACK_MS);
}

export const isFresh = (entry: IsrEntry, now: number): boolean =>
  !entry.stale && !isExpired(entry, now);

/**
 * `revalidate.maxStale`: past its TTL by more than the route allows, a copy is not an answer any
 * more. Without a bound, stale-while-revalidate serves the stored page ONCE MORE however old it
 * is — a page nobody asked for in a week answers its next visitor with last week's document.
 */
export function pastMaxStale(entry: IsrEntry, policy: IsrPolicy, now: number): boolean {
  const ttlMs = entryTtlMs(entry);
  if (policy.maxStaleMs === null || ttlMs === null) return false;
  return now - entry.generatedAt >= ttlMs + policy.maxStaleMs;
}
