// The refusals of an app consuming another server's tools: the server failed or refused
// (`X_MCP_REMOTE_REFUSED`, 502, `meta.failure` saying which way), it wants a token this app does
// not hold (`X_MCP_REMOTE_AUTH_REQUIRED`), and a tool no longer matches what was reviewed and
// locked (`X_MCP_REMOTE_TOOL_CHANGED`). Every value from the remote is untrusted, so it is rendered.

import {
  renderCauseValue,
  renderFixLiteral,
  renderFixShellArg,
  UltimateError,
} from '@ultimat3/core';
import { HEADER_MISMATCH } from './wire';

/**
 * How a call failed, apart from a tool's own `isError` (a SUCCESSFUL call reporting failure): no
 * answer reached us, an HTTP status refused it, a JSON-RPC `error` answered it, or the body was no
 * JSON-RPC answer at all. Four outcomes, told apart without parsing a cause.
 */
export type McpRemoteFailure = 'transport' | 'status' | 'rpc' | 'malformed';

/** Why no answer could be read, by the code `outbound()` gave up with. */
export function unansweredReason(code: string): string {
  if (code === 'X_OUTBOUND_TOO_LARGE') return `answered past the client's byte cap (${code})`;
  // Sent, as far as anybody here knows: "not reachable" told an agent that a write had not happened.
  if (code === 'X_OUTBOUND_TIMEOUT' || code === 'X_TIMEOUT') {
    return `gave no answer in time (${code}), so what it was asked for may have run`;
  }
  return `was not reachable (${code})`;
}

export class McpRemoteRefusedError extends UltimateError {
  constructor(input: {
    readonly server: string;
    readonly url: string;
    readonly reason: string;
    readonly failure: McpRemoteFailure;
    readonly status?: number;
    /** The JSON-RPC `error.code`, for an `rpc` failure. */
    readonly rpcCode?: number;
    readonly sourceError?: unknown;
    /** A kind of refusal with a next step of its own says it here. */
    readonly fix?: string;
    readonly callerFix?: string;
    readonly meta?: Readonly<Record<string, unknown>>;
  }) {
    super({
      code: 'X_MCP_REMOTE_REFUSED',
      cause: `the remote MCP server "${input.server}" (${renderCauseValue(input.url)}) ${input.reason}`,
      fix:
        input.fix ??
        (input.rpcCode === HEADER_MISMATCH
          ? 'await client.listTools()   // the list says which arguments this tool wants as headers: then call it again'
          : `curl -sS -X POST ${renderFixShellArg(input.url, '<url>')} -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'   # then correct mcpTools({ url, auth })`),
      ...(input.callerFix === undefined ? {} : { callerFix: input.callerFix }),
      meta: {
        server: input.server,
        failure: input.failure,
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.rpcCode === undefined ? {} : { rpcCode: input.rpcCode }),
        ...input.meta,
      },
      ...(input.sourceError === undefined ? {} : { sourceError: input.sourceError }),
    });
  }
}

/**
 * A `tools/list` whose pages together pass the client's `listMaxBytes`: nothing of it is kept. The
 * server answered, and what it answered cannot be used, so `meta.failure` is `'malformed'`, as it is
 * for a cursor that never ends; the class, or `meta.listMaxBytes`, tells this one apart.
 */
export class McpRemoteListTooLargeError extends McpRemoteRefusedError {
  readonly maxBytes: number;

  constructor(input: {
    readonly server: string;
    readonly url: string;
    readonly maxBytes: number;
    /** Pages read whole before the one that did not fit. */
    readonly pages: number;
    /** That one is past `maxBytes` as well, so raising the list's cap alone reads no more of it. */
    readonly liftsPage?: boolean;
    readonly sourceError?: unknown;
  }) {
    const { maxBytes, pages, liftsPage, ...rest } = input;
    const more = String(maxBytes * 4);
    super({
      ...rest,
      failure: 'malformed',
      reason: `lists more than ${String(maxBytes)} bytes of tools over its tools/list pages; the read stopped at the cap`,
      fix: `mcpClient({ name, url, ${liftsPage === true ? `maxBytes: ${more}, ` : ''}listMaxBytes: ${more} })   // or the same of mcpTools(), for a server you trust with that much memory`,
      callerFix: `ask whoever runs the MCP server ${renderCauseValue(input.server)} for a shorter tool list, or connect one that offers fewer tools`,
      meta: { listMaxBytes: maxBytes, pages },
    });
    this.maxBytes = maxBytes;
  }
}

export class McpRemoteToolChangedError extends UltimateError {
  constructor(input: { readonly server: string; readonly changes: readonly string[] }) {
    super({
      code: 'X_MCP_REMOTE_TOOL_CHANGED',
      cause: `the remote MCP server "${input.server}" no longer matches tools.lock.json: ${input.changes.join('; ')}`,
      fix: `x mcp lock ${renderFixShellArg(input.server, '<name>')}   # after reviewing the changes above`,
      meta: { server: input.server, changes: [...input.changes] },
    });
  }
}

export class McpRemoteAuthRequiredError extends UltimateError {
  constructor(input: {
    readonly server: string;
    readonly url: string;
    /** RFC 9728's `resource_metadata` from the 401's `WWW-Authenticate`, when it named one. */
    readonly resourceMetadata?: string;
  }) {
    super({
      code: 'X_MCP_REMOTE_AUTH_REQUIRED',
      cause: `the remote MCP server "${input.server}" (${renderCauseValue(input.url)}) answered 401: no token was sent, or the one sent expired or was revoked${input.resourceMetadata === undefined ? '' : `; its authorization is described at ${renderCauseValue(input.resourceMetadata)}`}`,
      fix: `mcpOAuthClient({ clientId, redirectUri }).begin(${renderFixLiteral(input.url, "'<url>'")})   # send the person to authorizeUrl, keep the token exchange() returns, and hand it back from mcpTools({ auth })`,
      meta: {
        server: input.server,
        ...(input.resourceMetadata === undefined
          ? {}
          : { resourceMetadata: input.resourceMetadata }),
      },
    });
  }
}
