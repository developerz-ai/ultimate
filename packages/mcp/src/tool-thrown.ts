// What a `tools/call` answers when the tool threw — or its `admit` refused the caller before the
// arguments were read. One renderer for both, so a policy denial reads the same whichever gate
// raised it. Split from `server.ts` for the file ceiling; the server is its only caller.

import type { ErrorAudience } from '@ultimat3/core';
import { toProblem } from '@ultimat3/http';
import type { McpOutcome } from './audit';
import { outcomeForCode } from './audit';
import type { McpAuditor } from './audit-hook';
import { answerFor } from './failure-report';
import { asFrameworkError, renderFrameworkError } from './framework-error';
import type { AnyMcpTool, McpCaller } from './registry';
import type { JsonRpcId, JsonRpcResponse } from './wire';
import { errorResponse, INTERNAL_ERROR, resultResponse } from './wire';

/**
 * OUTCOME 3 arrives here: the tool ran its policy through `guard()` and the policy said no. An
 * UltimateError is an EXPECTED outcome the model can act on, so it comes back as an `isError`
 * result carrying code/cause/fix — the same three lines an HTTP caller gets for the same call —
 * rather than an opaque transport failure.
 *
 * And the same `meta` (#1519): the keys the code declared (`problemMeta`), read through
 * `toProblem` itself, so a key, a value or an unclassified failure the problem document withholds
 * is withheld here too. Carried as `structuredContent: { code, meta }` and, for a client that hands
 * the model text alone, as that JSON in a second text block. No declared meta: text alone, as before.
 */
export function thrownResponse(
  id: JsonRpcId,
  name: string,
  error: unknown,
  caller: McpCaller,
  audience: ErrorAudience,
  audit: McpAuditor,
  /** What the gate that refused decided, for a code of the app's own. Default: read off the code. */
  outcome?: McpOutcome,
): JsonRpcResponse {
  const framework = asFrameworkError(error);
  if (framework !== undefined) {
    audit.toolCall(
      {
        tool: name,
        outcome: outcome ?? outcomeForCode(framework.code),
        caller,
        code: framework.code,
      },
      { error },
    );
    const text = renderFrameworkError(framework, audience);
    // Never `dev: true`, whatever the audience: the audience picks whose `fix:` the text carries,
    // and dev mode would lift the opacity an unclassified failure's meta is withheld under.
    const meta = toProblem(error).meta;
    if (meta === undefined) {
      const told = { content: [{ type: 'text', text }], isError: true };
      return answerFor(resultResponse(id, told), error, { named: true });
    }
    const structured = { code: framework.code, meta };
    const told = {
      content: [
        { type: 'text', text },
        { type: 'text', text: JSON.stringify(structured) },
      ],
      structuredContent: structured,
      isError: true,
    };
    return answerFor(resultResponse(id, told), error, { named: true });
  }
  audit.toolCall({ tool: name, outcome: 'failed', caller }, { error });
  const told = errorResponse(id, INTERNAL_ERROR, `tool "${name}" failed unexpectedly`);
  return answerFor(told, error, { named: false });
}

/** What the tool's `admit` threw for this caller, or `undefined` when it let them through. */
export function admitted(tool: AnyMcpTool | undefined, caller: McpCaller): unknown {
  if (tool?.admit === undefined) return undefined;
  try {
    tool.admit(caller);
    return undefined;
  } catch (error) {
    return error;
  }
}
