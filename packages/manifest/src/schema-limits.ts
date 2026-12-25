// What an action may be called: its declared rate limit and its `meter:`, as facts. Types only;
// `schema.ts` composes them and `diff-rate-limit.ts` / `diff-meter.ts` judge how they move.

/** A declared bucket as the author wrote it — `toBucket`'s input, never its converted output. */
export interface RateLimitFact {
  readonly limit: number;
  readonly windowMs: number;
}

/**
 * A declared `meter:` as `describe()` publishes it: the counter's name, its period and the zone
 * that period is cut in, and the allowance — `null` when it is resolved per call from `ctx` (a
 * tenant's plan), because no static number exists to publish. `warnAt` is the app's own signal.
 */
export interface MeterFact {
  readonly name: string;
  readonly period: 'hour' | 'day' | 'month';
  readonly timeZone: 'UTC';
  readonly limit: number | null;
  readonly warnAt: number | null;
}
