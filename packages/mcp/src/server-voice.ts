// What the server SAYS, per caller, as opposed to what it decides: `initialize`'s `instructions`,
// the audience every `fix:` line is written for, and the tool result a mistyped argument earns.
// Split from `server.ts` for the size ceiling; it holds no gate — dispatch stays there.

import { InputInvalidError } from '@ultimat3/action';
import type { ErrorAudience } from '@ultimat3/core';
import { finiteCount, renderCauseValue } from '@ultimat3/core';
import { formatIssues } from '@ultimat3/schema';
import type { McpProtocolError } from './errors';
import { narrowed } from './failure-report';
import { DESCRIBE_MIN_CHARS, type McpCatalogDetail } from './meta-catalog-render';
import { McpSurfaceInvalidError } from './meta-errors';
import type { McpSurfaceOption } from './meta-surface';
import type { McpCaller, McpToolResult } from './registry';
import type { McpServerInput } from './server-input';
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
  /** `McpServerInput.describeMaxChars`, screened. */
  readonly describeMaxChars?: number | undefined;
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
function screenCatalogDetail(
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

/** The two sizes an app chooses for its meta catalog, held at boot to what they shape. */
export function screenCatalog(
  input: Pick<McpServerInput, 'catalogDetail' | 'describeMaxChars' | 'surface'>,
): Pick<McpServerVoice, 'catalogDetail' | 'describeMaxChars'> {
  const catalogDetail = screenCatalogDetail(input.catalogDetail, input.surface);
  const { describeMaxChars, surface } = input;
  if (describeMaxChars === undefined) return { catalogDetail };
  if (finiteCount('mcpServer', 'describeMaxChars', describeMaxChars, 1) < DESCRIBE_MIN_CHARS) {
    throw new McpSurfaceInvalidError({
      cause: `describeMaxChars is ${describeMaxChars}, and under ${DESCRIBE_MIN_CHARS} describe_resource has no answer that short, not even the one that says how to ask for less`,
      fix: 'describeMaxChars: 40_000   // in defineAppMcp: about 10,000 tokens, or no such line for no limit',
    });
  }
  if (surface === undefined || surface === 'flat') {
    throw new McpSurfaceInvalidError({
      cause:
        "describeMaxChars shapes describe_resource, and surface is 'flat' for every caller, so no caller would ever read it",
    });
  }
  return { catalogDetail, describeMaxChars };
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
