// What a remote server's refusal says about the ERA it speaks — the modern revision, or the
// `initialize` handshake before it — as opposed to what it says about the call, and which legacy
// revision it settled on. Pure reads of an answer; `remote-client.ts` holds the era and acts on them.

import { isJsonObject, renderCauseValue } from '@ultimat3/core';
import { McpRemoteListTooLargeError, McpRemoteRefusedError } from './remote-errors';
import { HEADER_MISMATCH, INVALID_PARAMS, MCP_LEGACY_VERSIONS } from './wire';

/**
 * Whether a first modern request was refused for its ERA — the 400/404/405 a legacy server gives an
 * unknown shape, a body that is no answer, or the codes for an unknown version, method or request —
 * rather than for its content. Only then is the legacy handshake tried; a modern server's own
 * failure (`-32603`, a 503) and a refusal of the moment (429, 408, 403) are that failure.
 */
const ERA_RPC_CODES: ReadonlySet<number> = new Set([-32022, -32601, -32600, -32602]);
const ERA_STATUSES: ReadonlySet<number> = new Set([400, 404, 405]);

export function eraRefusal(error: McpRemoteRefusedError): boolean {
  // Answered, and more than asked for: a second handshake would only read it again.
  if (error instanceof McpRemoteListTooLargeError) return false;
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

/** `HeaderMismatch`: a modern server, saying the request's headers are not the ones it owes. */
export const headersRefused = (error: McpRemoteRefusedError): boolean =>
  error.meta?.['rpcCode'] === HEADER_MISMATCH;

/**
 * The code a 400's body states, where it says more than the status — `-32020` to `-32099`, the range
 * the specification keeps for a modern server's own errors, which the revision asks a client to read
 * before it takes a 400 for a legacy server; and `-32602`, which may be about the call alone
 * (`contentRefusal`). Any other body says nothing, and the status stands. The `id` is not read: a
 * common server SDK answers its 400s under a fixed one of its own.
 */
export function statedErrorCode(body: unknown): number | undefined {
  const error = isJsonObject(body) ? body['error'] : undefined;
  const code = isJsonObject(error) ? error['code'] : undefined;
  if (typeof code !== 'number') return undefined;
  return code === INVALID_PARAMS || (code <= -32_020 && code >= -32_099) ? code : undefined;
}

/**
 * The legacy revisions this client speaks, newest first: those `@ultimat3/mcp` serves, and the two
 * before them, in which `tools/list` and `tools/call` read the same. The official SDK's own list.
 */
const SPOKEN: readonly string[] = [...MCP_LEGACY_VERSIONS, '2024-11-05', '2024-10-07'];

/**
 * The revision an `initialize` result settles on, which every later request has to name: a server
 * refuses one it does not know, `offered` among them. One this client does not speak ends the
 * handshake, as the specification says; a server that states none is taken to have taken the offer.
 */
export function negotiatedVersion(
  result: Readonly<Record<string, unknown>>,
  offered: string,
  { name, url }: { readonly name: string; readonly url: string },
): string {
  const answered = result['protocolVersion'];
  if (answered === undefined) return offered;
  const spoken = SPOKEN.find((version) => version === answered);
  if (spoken !== undefined) return spoken;
  const list = SPOKEN.join(', ');
  throw new McpRemoteRefusedError({
    server: name,
    url,
    failure: 'malformed',
    reason: `answered initialize with the protocol version ${renderCauseValue(answered)}, and this client speaks ${list}`,
    fix: `x upgrade --json   # a newer @ultimat3/mcp may speak it; if not, the server has to answer one of ${list}`,
    callerFix: `ask whoever runs the MCP server ${renderCauseValue(name)} to answer initialize with one of ${list}`,
  });
}
