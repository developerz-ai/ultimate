// What `POST /mcp` answers before it dispatches: the 401, the 403s, the 421 and the 429.
// `{ code, cause, fix }` and a status, never a JSON-RPC envelope — nothing was called. Split from
// `transport-http.ts`, which keeps the order; `transport-http-door.ts` and `-meters.ts` decide the 429.

import type { ErrorAudience, UltimateError } from '@ultimat3/core';
import { fixFor, proveSameOrigin } from '@ultimat3/core';
import {
  McpHostRefusedError,
  McpOriginRefusedError,
  McpRateLimitedError,
} from './errors-transport';
import type { JsonRpcResponse } from './wire';

/**
 * Every answer on this route is one caller's: a 401 challenge, a refusal, a JSON-RPC result for
 * the token that asked. `no-store` on all of them (RFC 6750 §3 / RFC 6749 §5.1 for the auth
 * answers), stated HERE because the descriptor is also served bare by `x mcp serve`, where no
 * pipeline stage decides a cache header for it.
 */
export const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const JSON_HEADERS = { 'content-type': 'application/json', ...NO_STORE_HEADERS } as const;

/** `fix` is the developer's line or the caller's, as every answer of the same server picks it. */
const refusal = (
  error: UltimateError,
  status: number,
  headers: Record<string, string> = {},
  audience: ErrorAudience = 'developer',
) =>
  new Response(
    JSON.stringify({ code: error.code, cause: error.cause, fix: fixFor(error, audience) }),
    { status, headers: { ...JSON_HEADERS, ...headers } },
  );

export function json(response: JsonRpcResponse, status: number): Response {
  return new Response(JSON.stringify(response), { status, headers: JSON_HEADERS });
}

/**
 * The refusal, rendered the way this file's 401 and 403 already are. `retry-after` carries the same
 * number the `fix:` line names, because an agent reads one of the two and must not get different
 * answers from them.
 */
export function throttled(
  verbClass: string,
  limit: number,
  retryAfterSeconds: number,
  audience: ErrorAudience,
): Response {
  const error = new McpRateLimitedError({ verbClass, limit, retryAfterSeconds });
  return refusal(error, 429, { 'retry-after': String(retryAfterSeconds) }, audience);
}

/**
 * 403 for a present `Origin` that core's `proveSameOrigin` cannot show is this app's, else
 * `undefined`. A missing `Origin` passes: every browser sends one on a POST, a client process none.
 */
export function originRefusal(input: {
  readonly origin: string | null;
  readonly secFetchSite: string | null;
  readonly self: string;
  readonly listed: (origin: string) => boolean;
  readonly path: string;
}): Response | undefined {
  if (input.origin === null) return undefined;
  const verdict = proveSameOrigin({
    selfOrigins: [input.self],
    origin: input.origin,
    secFetchSite: input.secFetchSite,
    listed: input.listed,
    listName: 'http.cors.origins',
  });
  if (verdict.ok) return undefined;
  const error = new McpOriginRefusedError({
    reason: verdict.reason,
    endpoint: `${input.self}${input.path}`,
  });
  return refusal(error, 403);
}

/**
 * `421 Misdirected Request` for a Host a loopback-only server does not serve — "not this server",
 * the truth for a rebound name. The host decides what is loopback; `endpoint` is where it IS.
 */
export function mcpHostRefused(endpoint: string): Response {
  return refusal(new McpHostRefusedError({ endpoint }), 421);
}

export function notAnAgent(): Response {
  return new Response(
    JSON.stringify({
      code: 'X_MCP_PROTOCOL',
      cause: 'resolveToken returned an actor whose kind is not "agent"',
      fix: '{ actor: agentActor({ id }), scopes }   // returned from resolveToken — MCP callers are agents, not users',
    }),
    { status: 403, headers: JSON_HEADERS },
  );
}

export function unauthorized(challenge: string): Response {
  return new Response(
    JSON.stringify({
      code: 'X_MCP_PROTOCOL',
      cause: 'missing or unrecognised bearer token',
      fix: "authorization: 'Bearer <token>'   // a header carrying a token the app's resolveToken(token) resolves to { actor, scopes } — it is the only issuer this route has",
    }),
    { status: 401, headers: { ...JSON_HEADERS, 'www-authenticate': challenge } },
  );
}
