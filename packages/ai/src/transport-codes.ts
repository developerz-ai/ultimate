// Single responsibility: the transport `code`s that mean a provider never produced a response —
// one list, read by the gateway's retry (`gateway-providers.ts`) and the model fallback
// (`model-fallback.ts`), so the two can never disagree on which socket failures are an outage.

/**
 * A socket that was refused, dropped, or never opened: the provider is unavailable. Bun's `fetch`
 * throws the errno names — a refused connection is `ECONNREFUSED` (`transport-codes.test.ts`
 * dials a refused port); `ECONNRESET` is the errno for a dropped one. `ConnectionRefused`,
 * `ConnectionClosed` and `FailedToOpenSocket` are Bun's own spellings, kept for a `Provider` that
 * throws them from another socket API.
 */
export const UNAVAILABLE_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
]);

/** A socket that timed out: retried like the rest, but its own fallback class (`timeout`). */
export const TIMEOUT_TRANSPORT_CODE = 'ETIMEDOUT';
