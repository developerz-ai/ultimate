// Single responsibility: MCP's `prompts/list` entries and the `prompts/get` answer. `initialize`
// advertises the `prompts` capability, so a listed prompt that `prompts/get` cannot resolve is a
// capability the server claims and does not have.

import { failureFields, logger } from '@ultimat3/core';
import { answerFor, callerLeft, reportServerFault } from './failure-report';
import { asFrameworkError } from './framework-error';
import type { McpCaller } from './registry';
import { visibleToCaller } from './registry';
import type { McpPrompt } from './resources';
import type { JsonRpcId, JsonRpcResponse } from './wire';
import { errorResponse, INTERNAL_ERROR, INVALID_PARAMS, resultResponse } from './wire';

/** The wire fields alone — a prompt's reader is a function and never leaves the process. */
export const promptListEntry = (prompt: McpPrompt) => ({
  name: prompt.name,
  description: prompt.description,
  ...(prompt.arguments === undefined ? {} : { arguments: prompt.arguments }),
});

/**
 * The prompts THIS caller may see — the one filter both methods read, so `prompts/list` and
 * `prompts/get` cannot disagree about a prompt's existence.
 */
export const visiblePrompts = (
  prompts: readonly McpPrompt[],
  caller: McpCaller,
): readonly McpPrompt[] => prompts.filter((prompt) => visibleToCaller(prompt, caller));

/** Only string arguments: MCP types every prompt argument as a string. */
const stringArguments = (raw: unknown): Readonly<Record<string, string>> => {
  if (typeof raw !== 'object' || raw === null) return {};
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
};

export async function promptsGet(
  prompts: readonly McpPrompt[],
  id: JsonRpcId,
  params: Readonly<Record<string, unknown>> | null,
  caller: McpCaller,
): Promise<JsonRpcResponse> {
  const name = params?.['name'];
  if (typeof name !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'prompts/get params.name must be a string');
  }
  // An invisible prompt answers exactly as a missing one: a distinct refusal would tell a customer
  // the staff prompt exists, which is the one fact `visibleTo` withholds.
  const prompt = visiblePrompts(prompts, caller).find((declared) => declared.name === name);
  if (prompt === undefined) {
    return errorResponse(id, INVALID_PARAMS, `prompt not found: ${name} — read prompts/list`);
  }
  if (prompt.read === undefined) {
    return errorResponse(id, INVALID_PARAMS, `prompt "${name}" declares no body to serve`);
  }
  try {
    const text = await prompt.read(stringArguments(params?.['arguments']));
    return resultResponse(id, {
      description: prompt.description,
      messages: [{ role: 'user', content: { type: 'text', text } }],
    });
  } catch (error) {
    // No internals: a reader's own message names a path the caller has no business seeing — the
    // rule `resources/read` follows. The line keeps it, and never the arguments the caller sent.
    const line = {
      surface: 'mcp',
      prompt: name,
      actor: caller.actor.id,
      ...failureFields(error),
    };
    // A caller that hung up is nobody's fault: named, and below every alert's level, as a tool's
    // audit line is (`asCallerLeft`).
    if (callerLeft(error)) logger.info('mcp.prompt-get.failed', { ...line, code: 'X_ABORTED' });
    else logger.error('mcp.prompt-get.failed', line);
    reportServerFault(
      { error },
      {
        method: 'prompts/get',
        caller,
        code: asFrameworkError(error)?.code,
        subject: { prompt: name },
      },
    );
    const told = errorResponse(id, INTERNAL_ERROR, `prompt "${name}" could not be read`);
    return answerFor(told, error, { named: false });
  }
}
