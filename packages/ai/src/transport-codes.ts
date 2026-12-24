// Single responsibility: the transport failures that mean a provider never produced a response —
// one list, read by the gateway's retry (`gateway-providers.ts`) and the model fallback
// (`model-fallback.ts`), so the two can never disagree on which socket failures are an outage.

/**
 * A host that was not found or not reached, or a socket that was refused, dropped or never opened:
 * the provider is unavailable. The first eight are what Bun 1.5's `fetch` throws, each observed: an
 * unknown host (`ENOTFOUND`) and a resolver that did not answer (`EAI_AGAIN`), no route
 * (`ENETUNREACH`, `EHOSTUNREACH`), a refused and a dropped connection, a failed TLS handshake
 * (`EPROTO`), and a proxy that closed the tunnel (`ECONNRESET` too). `ConnectionRefused`,
 * `ConnectionClosed` and `FailedToOpenSocket` are Bun's own spellings, kept for a `Provider` that
 * throws them from another socket API.
 *
 * Left out: a certificate that does not prove the host (`DEPTH_ZERO_SELF_SIGNED_CERT`,
 * `ERR_TLS_CERT_ALTNAME_INVALID`), which is not an outage to route around, a local policy that
 * forbids the address (`EACCES`), and an answer that is not HTTP (`Malformed_HTTP_Response`).
 */
export const UNAVAILABLE_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPROTO',
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
]);

/** A connect that timed out: retried like the rest, but its own fallback class (`timeout`). */
export const TIMEOUT_TRANSPORT_CODE = 'ETIMEDOUT';

/**
 * A request `fetch` gave up on because nothing arrived for its idle timeout (five minutes in Bun). It
 * throws a `TimeoutError` with no errno name, the very value the CALLER's `AbortSignal.timeout`
 * rejects with — so `signal`, the request's own, decides whose it was. Its own fallback class
 * (`timeout`), and never retried on the same host: it took the request, may be billing it, and
 * already cost the wait. Total: the value came from an app's `Provider`, and may be a trap.
 */
export function isIdleTimeout(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return false;
  try {
    return error instanceof DOMException && error.name === 'TimeoutError';
  } catch {
    return false;
  }
}
