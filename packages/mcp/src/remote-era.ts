// What a remote server's refusal says about the ERA it speaks — the modern revision, or the
// `initialize` handshake before it — as opposed to what it says about the call. Pure reads of a
// refusal; `remote-client.ts` holds the era and acts on them.

import type { McpRemoteRefusedError } from './remote-errors';
import { HEADER_MISMATCH } from './wire';

/**
 * Whether a first modern request was refused for its ERA — the 400/404/405 a legacy server gives an
 * unknown shape, a body that is no answer, or the codes for an unknown version, method or request —
 * rather than for its content. Only then is the legacy handshake tried; a modern server's own
 * failure (`-32603`, a 503) and a refusal of the moment (429, 408, 403) are that failure.
 */
const ERA_RPC_CODES: ReadonlySet<number> = new Set([-32022, -32601, -32600, -32602]);
const ERA_STATUSES: ReadonlySet<number> = new Set([400, 404, 405]);

export function eraRefusal(error: McpRemoteRefusedError): boolean {
  const failure = error.meta?.['failure'];
  const status = error.meta?.['status'];
  const code = error.meta?.['rpcCode'];
  if (failure === 'malformed') return true;
  if (failure === 'status') return typeof status === 'number' && ERA_STATUSES.has(status);
  return failure === 'rpc' && typeof code === 'number' && ERA_RPC_CODES.has(code);
}

/** A `-32602` (invalid params) to a call other than discovery: it may be about the call alone. */
export function contentRefusal(error: McpRemoteRefusedError, method: string): boolean {
  return (
    method !== 'server/discover' &&
    error.meta?.['failure'] === 'rpc' &&
    error.meta?.['rpcCode'] === -32602
  );
}

/** `HeaderMismatch`: a modern server, saying the request's headers are not the ones it owes. */
export const headersRefused = (error: McpRemoteRefusedError): boolean =>
  error.meta?.['rpcCode'] === HEADER_MISMATCH;

/**
 * The code of an error only a MODERN server sends, out of a 400's body — `-32020` to `-32099`, the
 * range the specification keeps for itself. The revision asks a client to read it before it takes a
 * 400 for a legacy server; any other body says nothing, and the status stands.
 */
export function modernErrorCode(body: unknown): number | undefined {
  const error =
    typeof body === 'object' && body !== null ? (body as { error?: unknown }).error : undefined;
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'number' && code <= -32_020 && code >= -32_099 ? code : undefined;
}
