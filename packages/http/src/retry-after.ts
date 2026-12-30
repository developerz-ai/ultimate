// Single responsibility: the delay a refusal computed for its caller, read off the throwable. Its own
// leaf because two rules ask for it: the `Retry-After` header, and whether a 503 is one the app meant.

/**
 * `Retry-After`, in whole seconds, for a refusal that computed one — or `undefined`.
 *
 * The contract it reads is already written down by the packages BELOW this one: `@ultimat3/auth`'s
 * `kdfOverloaded` says "`retryAfterSeconds` rides in `meta` because this package cannot reach an
 * HTTP header; the host reads it onto `Retry-After`", and `rateLimited` in this package carries the
 * same field. Nothing was the host. So a 503 shed by the KDF gate and a 429 from an account lockout
 * both told the caller to come back and never said when — which is the shed-with-no-delay pattern
 * the `admit` stage exists to avoid, one layer in.
 *
 * Total: `meta` is a property read on a value this package did
 * not build, and it is read in the frame that decides what the caller sees.
 */
export function retryAfterOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    const meta: unknown = (error as Record<string, unknown>)['meta'];
    if (typeof meta !== 'object' || meta === null) return undefined;
    const seconds: unknown = (meta as Record<string, unknown>)['retryAfterSeconds'];
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return undefined;
    // At least one second, exactly as `RateLimitDecision.retryAfterSeconds` is clamped: `0` reads
    // as "retry now", which is the stampede a Retry-After exists to spread.
    const whole = Math.max(1, Math.ceil(seconds));
    // Past this a number prints as `1e+21`, and the header takes digits only.
    return Number.isSafeInteger(whole) ? whole : undefined;
  } catch {
    return undefined;
  }
}
