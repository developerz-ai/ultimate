// Classify the `error-map` log line without loading error rendering. Keep the shared delay
// reader here so the response and classifier agree without adding a module to the boot graph.

/**
 * Reads `meta.retryAfterSeconds` as a whole-second `Retry-After` delay, or `undefined`.
 * A getter or proxy trap must not take down the response or change the fault's log level.
 */
export function retryAfterOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    const meta: unknown = (error as Record<string, unknown>)['meta'];
    if (typeof meta !== 'object' || meta === null) return undefined;
    const seconds: unknown = (meta as Record<string, unknown>)['retryAfterSeconds'];
    // At 1e21, String(number) uses exponent notation, not the wire's digits-only delay.
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds >= 1e21)
      return undefined;
    // Match the limiter's one-second floor: `0` asks for an immediate retry, risking a stampede.
    return Math.max(1, Math.ceil(seconds));
  } catch {
    return undefined;
  }
}

/**
 * Refusals that are routine by construction: `unauthenticated()` — a signed-in page asked by
 * nobody, mostly scanners in production. Marked at the factory, so the same CODE raised by a
 * credential checker that rejected something (`@ultimat3/auth`'s wrong password) stays `warn`.
 */
const routine = new WeakSet<object>();

/** Marks this instance as deliberate: `info` for a 4xx, `warn` for a 503 with a retry delay. */
export const routineRefusal = <E extends object>(error: E): E => {
  routine.add(error);
  return error;
};

const isRoutine = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && routine.has(error);

/**
 * Keep server faults at `error`, but a marked 503 with a usable delay asks the caller to retry
 * on purpose, so it logs at `warn`. For 4xx, warn on 401/403/429 unless marked; log the rest at
 * `info` because the problem document already explains the caller's mistake.
 */
export const errorLogLevel = (
  status: number,
  error?: unknown,
  retryAfter?: { readonly seconds: number | undefined },
): 'error' | 'warn' | 'info' => {
  if (
    status === 503 &&
    isRoutine(error) &&
    (retryAfter === undefined ? retryAfterOf(error) : retryAfter.seconds) !== undefined
  )
    return 'warn';
  if (status >= 500) return 'error';
  if (isRoutine(error)) return 'info';
  return status === 401 || status === 403 || status === 429 ? 'warn' : 'info';
};
