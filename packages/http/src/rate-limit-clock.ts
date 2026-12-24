// Whose clock refills a SHARED bucket, and what a stored instant from the future means. Every replica
// stamps the same row, so one replica an hour ahead stopped the refill for the whole fleet for that
// hour: on every other clock no time had passed since. The store has one clock, and all of them ask it.

import { tryResolveEnvironment } from '@ultimat3/core';

/** `'store'`: the clock of the Postgres or Redis the bucket is in. `'caller'`: the `nowMs` handed in. */
export type RateLimitTime = 'store' | 'caller';

/**
 * The store's clock everywhere but under `test`, where `nowMs` is the clock a suite froze and steps:
 * measured against a server's, a frozen bucket would refill by itself and a stepped one would not.
 */
export const defaultRateLimitTime = (): RateLimitTime =>
  tryResolveEnvironment({ fallback: 'production' }) === 'test' ? 'caller' : 'store';

/**
 * A bucket stamped further ahead of the clock than this was stamped by a wrong one, set back since.
 * When it was really spent is not known, so it counts as a missing bucket does, FULL: one free
 * burst, never an hour of refusals.
 */
export const RATE_LIMIT_CLOCK_SLACK_MS = 60_000;

/**
 * What a shared bucket's name begins with, before the key a take names. 33.2 kept its buckets under
 * the bare key, stamped by each pod's own clock, and neither release may read the other's: beside a
 * pod an hour ahead every take found the bucket stamped ahead, so full, and no limit held for as long
 * as a deploy rolled. Apart, a caller both releases answer has a bucket with each until the last old
 * pod is gone: twice the limit, never none.
 */
export const SHARED_BUCKET = 'rl2:';
