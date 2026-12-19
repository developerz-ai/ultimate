// Single responsibility: a refusal out of the NATS client, translated. An `UltimateError` passes
// through — the port raises its own for a closed client, and re-wrapping would bury the code a
// caller branches on — while anything else becomes `X_TRANSPORT_UNAVAILABLE` carrying the
// library's own words as evidence.
//
// A raw `NatsError` has no code, no `fix:` and nothing an operator can act on, which is the whole
// reason the port is here.

import { isUltimateError, renderThrowable } from '@ultimat3/core';
import { TransportUnavailableError } from './errors';

/** `error` coded: an `UltimateError` unchanged, anything else `X_TRANSPORT_UNAVAILABLE`. */
export function codedRefusal(transport: string, what: string, error: unknown): unknown {
  if (isUltimateError(error)) return error;
  return new TransportUnavailableError({
    transport,
    reason: `${what} was refused: ${renderThrowable(error)}`,
  });
}

/** One call into the client, with its refusal translated — never a bare `Error` out of the port. */
export function translating<T>(transport: string, what: string, call: () => T): T {
  try {
    return call();
  } catch (error) {
    throw codedRefusal(transport, what, error);
  }
}
