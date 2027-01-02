// What a `tools/call` answers when the tool threw — or its `admit` refused the caller before the
// arguments were read. One renderer for both, so a policy denial reads the same whichever gate
// raised it. Split from `server.ts` for the file ceiling; the server is its only caller.

import { type ErrorAudience, inheritErrorReport, UltimateError } from '@ultimat3/core';
import { toProblem } from '@ultimat3/http';
import type { McpOutcome } from './audit';
import { outcomeForCode } from './audit';
import type { McpAuditor } from './audit-hook';
import { hangUpOf, type Thrown } from './failure-report';
import { asFrameworkError, renderFrameworkError } from './framework-error';
import { type AnyMcpTool, type McpCaller, visibleToCaller } from './registry';
import type { JsonRpcId, JsonRpcResponse } from './wire';
import { errorResponse, INTERNAL_ERROR, resultResponse } from './wire';

const toolErrors = new WeakMap<object, unknown>();

/** Local-only extraction: serialized answers deliberately carry no thrown-value provenance. */
export function toolErrorOf(answer: unknown): unknown {
  return typeof answer === 'object' && answer !== null ? toolErrors.get(answer) : undefined;
}

/** `answer`, with what a route in this process raises for it. */
export function raising(answer: JsonRpcResponse, { error }: Thrown): JsonRpcResponse {
  toolErrors.set(answer, error);
  return answer;
}

/** Stamping changes the envelope, never the in-process diagnostic it belongs to. */
export function transferToolError(
  original: JsonRpcResponse,
  answer: JsonRpcResponse,
): JsonRpcResponse {
  if (toolErrors.has(original)) toolErrors.set(answer, toolErrors.get(original));
  return answer;
}

function associated(
  answer: JsonRpcResponse,
  error: unknown,
  audience: ErrorAudience,
  text: string,
  meta?: Readonly<Record<string, unknown>>,
): JsonRpcResponse {
  if (typeof error !== 'object' || error === null) return answer;
  const left = hangUpOf(error);
  if (left !== undefined) return raising(answer, left);
  if (audience === 'developer') {
    toolErrors.set(answer, error);
    return answer;
  }
  // Project the already-rendered lines, not the raw error: callerFix, opacity and docs screening
  // have all run. No sourceError, issues, or generated stack may restore withheld information.
  const [head = '', cause = '', fix = '', docs] = text.split('\n');
  const separator = head.indexOf(': ');
  const safe = new UltimateError({
    code: separator < 0 ? head : head.slice(0, separator),
    cause: cause.slice('  cause: '.length),
    fix: fix.slice('  fix:   '.length),
    meta: meta === undefined ? undefined : JSON.parse(JSON.stringify(meta)),
  });
  Object.defineProperties(safe, {
    title: { value: separator < 0 ? safe.title : head.slice(separator + 2) },
    message: { value: text },
    docs: { value: docs?.slice('  docs:  '.length) },
    stack: { value: undefined },
  });
  inheritErrorReport(safe, error);
  toolErrors.set(answer, safe);
  return answer;
}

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
      return associated(
        resultResponse(id, { content: [{ type: 'text', text }], isError: true }),
        error,
        audience,
        text,
      );
    }
    const structured = { code: framework.code, meta };
    return associated(
      resultResponse(id, {
        content: [
          { type: 'text', text },
          { type: 'text', text: JSON.stringify(structured) },
        ],
        structuredContent: structured,
        isError: true,
      }),
      error,
      audience,
      text,
      meta,
    );
  }
  audit.toolCall({ tool: name, outcome: 'failed', caller }, { error });
  const message = `tool "${name}" failed unexpectedly`;
  return associated(
    errorResponse(id, INTERNAL_ERROR, message),
    error,
    audience,
    `X_INTERNAL\n  cause: ${message}\n  fix:   x errors explain X_INTERNAL --json`,
  );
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

/** What asking for the late schema of a tool about to be called threw. A caller the gates refuse asks for none. */
export async function lateFault(
  tool: AnyMcpTool | undefined,
  caller: McpCaller,
): Promise<{ readonly thrown: unknown } | undefined> {
  if (tool?.schemaReady === undefined || !visibleToCaller(tool, caller)) return undefined;
  if (tool.scope !== undefined && !caller.scopes.has(tool.scope)) return undefined;
  if (admitted(tool, caller) !== undefined) return undefined;
  try {
    await tool.schemaReady();
    return undefined;
  } catch (thrown) {
    return { thrown };
  }
}
