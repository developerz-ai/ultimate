// How a tool says "my answer comes later": `inProcessTool({ defer: true })` answers DEFERRED, and
// `runLlmToolCall` marks the result here for `agent()`'s tool turn, which parks the run. The mark is
// kept off the result on purpose: an app gets an `LlmToolResult` from `runLlmToolCall` too, where
// nothing parks and its text, a call nobody answered, is all there is to say.

import type { LlmToolResult } from './tools';

/** What a deferred tool's `run` answers. Never a value an app can return. */
export const DEFERRED: unique symbol = Symbol('ultimate.ai.deferred-tool');

const marked = new WeakSet<LlmToolResult>();

/** The model reads this where nothing can wait: the run's last turn, or no agent around the call. */
const UNANSWERED =
  'Not answered: this call waits for an answer from outside the run, and nothing here can wait for it. Do not call it again; finish without it.';

export function deferredResult(toolUseId: string): LlmToolResult {
  const result: LlmToolResult = { toolUseId, content: UNANSWERED, isError: true };
  marked.add(result);
  return result;
}

export const isDeferredResult = (result: LlmToolResult): boolean => marked.has(result);
