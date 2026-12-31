// What a remote server's refusal says about the ERA it speaks — the modern revision, or the
// `initialize` handshake before it — as opposed to what it says about the call. Pure reads of a
// refusal; `remote-client.ts` holds the era and acts on them.

import { isJsonObject } from '@ultimat3/core';
import type { McpRemoteRefusedError } from './remote-errors';
import { HEADER_MISMATCH, INVALID_PARAMS } from './wire';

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
    error.meta?.['rpcCode'] === INVALID_PARAMS
  );
}

/**
 * `HeaderMismatch`: a modern server, saying the request's headers are not the ones it owes. As a 400
 * only, which says nothing ran: the call is sent again on it, and in a 200 the number is the tool's.
 */
export const headersRefused = (error: McpRemoteRefusedError): boolean =>
  error.meta?.['status'] === 400 && error.meta?.['rpcCode'] === HEADER_MISMATCH;

/**
 * The code a 400's body states, where it says more than the status — `-32020` to `-32099`, the range
 * the specification keeps for a modern server's own errors, which the revision asks a client to read
 * before it takes a 400 for a legacy server; and `-32602`, which may be about the call alone
 * (`contentRefusal`). Any other body says nothing, and the status stands: one that names another
 * request's `id` too. None, or `null`, is JSON-RPC's "it could not be read", and is this request's.
 */
export function statedErrorCode(body: unknown, id: unknown): number | undefined {
  if (!isJsonObject(body) || (body['id'] ?? id) !== id) return undefined;
  const code = isJsonObject(body['error']) ? body['error']['code'] : undefined;
  if (typeof code !== 'number') return undefined;
  return code === INVALID_PARAMS || (code <= -32_020 && code >= -32_099) ? code : undefined;
}
