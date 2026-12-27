// `withLimiter(limiter, fn)`: spend a declared `limiter()` from ANY code — an action, a route, a
// step of a job that declares none — through the installed driver's gate, the same one
// `job({ limiter })` runs its body in (`limiterGateFor`), so a call and a job share one budget and
// one implementation. A refusal is `X_RATE_LIMITED` to the caller, with nothing run.

import type { JobLimiter } from './limiter';
import { isLimiter } from './limiter';
import { LimiterDeclarationInvalidError } from './limiter-errors';
import { limiterGateFor } from './limiter-gate';
import { askingAround } from './step-scope';

export interface WithLimiterOptions {
  /** Who is spending, as a refusal names it. Default `'withLimiter'`. */
  readonly caller?: string;
}

/**
 * `fn` under `limiter`: a concurrency slot held while it runs and a rate stamp for the window,
 * fleet-wide. Every call is a START — it always spends the rate, inside a resumed job run too —
 * except inside code already holding `limiter` (its `job({ limiter })` body, an outer
 * `withLimiter`): that admission is reused, no second slot or stamp, so a job never refuses itself.
 * One nested call borrows it at a time; a parallel sibling (`Promise.all`) waits its turn on it.
 * Refused: `X_RATE_LIMITED` (`meta.retryAfterSeconds`), or `X_JOB_CONCURRENCY_UNENFORCEABLE` when
 * the installed driver keeps no lease store. Never waits on the fleet: the caller decides what
 * "later" means — only for its own holder's admission, which is already this run's.
 */
export async function withLimiter<T>(
  limiter: JobLimiter,
  fn: () => Promise<T> | T,
  options: WithLimiterOptions = {},
): Promise<T> {
  // A look-alike reaches no declaration check, so `concurrency: 0` would refuse every call forever.
  if (!isLimiter(limiter)) {
    const name: unknown = (limiter as { name?: unknown } | null | undefined)?.name;
    throw new LimiterDeclarationInvalidError({
      limiter: typeof name === 'string' ? name : '',
      field: 'the value handed to withLimiter',
      declared: limiter,
      why: 'which limiter() did not build',
    });
  }
  return askingAround(() =>
    limiterGateFor(limiter).spend(options.caller ?? 'withLimiter', async () => fn()),
  );
}
