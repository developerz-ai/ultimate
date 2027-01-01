// What the server SAYS, per caller, as opposed to what it decides: `initialize`'s `instructions`,
// the audience every `fix:` line is written for, and the tool result a mistyped argument earns.
// Split from `server.ts` for the size ceiling; it holds no gate — dispatch stays there.

import { InputInvalidError } from '@ultimat3/action';
import type { ErrorAudience } from '@ultimat3/core';
import { renderCauseValue } from '@ultimat3/core';
import { formatIssues } from '@ultimat3/schema';
import type { McpProtocolError } from './errors';
import { narrowed } from './failure-report';
import type { McpCatalogDetail } from './meta-catalog-render';
import { McpSurfaceInvalidError } from './meta-errors';
import type { McpSurfaceOption } from './meta-surface';
import type { McpCaller, McpToolResult } from './registry';
import type { ArgIssue } from './validate-args';
import type { JsonRpcResponse } from './wire';
import { errorResponse, INVALID_REQUEST } from './wire';

/** See `McpServerInput.instructions`. */
export type McpInstructions = string | ((caller: McpCaller) => string | undefined);

/** See `McpServerInput.notFound`. */
export type McpNotFound = 'error' | 'result';

/** The server's per-caller wording: `initialize`'s advice and the audience of every `fix:` line. */
export interface McpServerVoice {
  readonly instructions?: McpInstructions | undefined;
  readonly errorAudience: ErrorAudience;
  /** How much of each action `list_resources` says — `McpServerInput.catalogDetail`. */
  readonly catalogDetail?: McpCatalogDetail | undefined;
  readonly notFound?: McpNotFound | undefined;
  /** `McpServerInput.toolsListTtlMs`, screened. */
  readonly toolsListTtlMs?: number | undefined;
}

/** The instructions THIS caller is handed, or `undefined`. Fail-closed to none, never a throw. */
export function instructionsFor(
  instructions: McpInstructions | undefined,
  caller: McpCaller,
): string | undefined {
  if (instructions === undefined) return undefined;
  let text: unknown;
  try {
    text = typeof instructions === 'function' ? instructions(caller) : instructions;
  } catch (error) {
    // The handshake is the one call every client makes; advice that failed to render must not
    // take the connection down with it.
    if (typeof instructions === 'function') narrowed('instructions', instructions, error);
    return undefined;
  }
  return typeof text === 'string' && text.trim() !== '' ? text : undefined;
}

/**
 * A tool RESULT for arguments that failed the published schema — not a JSON-RPC error, since
 * 22.10. Clients surface a protocol error to the human and hide it from the model, so the `-32602`
 * this answered left the agent nothing to correct and it retried blind. `isError` reaches the
 * model carrying the same `X_INPUT_INVALID` an HTTP caller gets for the same input, each issue
 * addressed by path. `-32602` stays for what is not a call at all (no params, a non-string name).
 */
export function invalidArgsResult(
  name: string,
  issues: readonly ArgIssue[],
  audience: ErrorAudience,
): { readonly code: string; readonly result: McpToolResult } {
  const invalid = invalidArgsError(name, issues);
  return {
    code: invalid.code,
    result: { content: [{ type: 'text', text: invalid.format({ audience }) }], isError: true },
  };
}

/** A tool's arguments, refused against its published schema: the one `X_INPUT_INVALID` for that. */
export function invalidArgsError(name: string, issues: readonly ArgIssue[]): InputInvalidError {
  return new InputInvalidError(
    name,
    formatIssues(issues).join('; '),
    issues.map((issue) => ({
      path: issue.path,
      expected: issue.message,
      received: '',
      message: issue.message,
    })),
    'tool',
  );
}

/**
 * `catalogDetail`, screened at boot: one of the two values, and only on a server some caller reads
 * `list_resources` from — on a flat-only one it would shape a catalog nobody is served.
 */
export function screenCatalogDetail(
  detail: McpCatalogDetail | undefined,
  surface: McpSurfaceOption | undefined,
): McpCatalogDetail {
  if (detail === undefined || detail === 'full') return 'full';
  if (detail !== 'compact') {
    throw new McpSurfaceInvalidError({
      cause: `catalogDetail is ${renderCauseValue(detail)}; it is 'full' or 'compact'`,
    });
  }
  if (surface === undefined || surface === 'flat') {
    throw new McpSurfaceInvalidError({
      cause:
        "catalogDetail: 'compact' shapes list_resources, and surface is 'flat' for every caller, so no caller would ever read it",
    });
  }
  return detail;
}

/**
 * The envelope refusals — no id to answer on, so `null` — rendered the way the scope refusal
 * already is: a `message` a client library surfaces verbatim, and `data: { code, fix, docs }`
 * built by the error class that owns the wording. Every other refusal on this surface carried its
 * instruction; these two answered a bare `-32600` and left the caller to guess.
 */
export function protocolRefusal(message: string, error: McpProtocolError): JsonRpcResponse {
  return errorResponse(null, INVALID_REQUEST, message, {
    code: error.code,
    fix: error.fix,
    docs: error.docs,
  });
}
