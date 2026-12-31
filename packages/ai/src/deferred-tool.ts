// How a tool says "my answer comes later": `inProcessTool({ defer: true })` answers a `Deferral`, and
// `runLlmToolCall` marks the result here for `agent()`'s tool turn, which parks the run. The mark is
// kept off the result on purpose: an app gets an `LlmToolResult` from `runLlmToolCall` too, where
// nothing parks and its text, a call nobody answered, is all there is to say.

import type { LlmToolResult } from './tools';

/** What a deferred tool's `run` answers: the call's arguments, as its `input` parsed them. */
export class Deferral {
  constructor(readonly input: unknown) {}
}

const marked = new WeakMap<LlmToolResult, Deferral>();

/** The model reads this where nothing can wait: the run's last turn, or no agent around the call. */
const UNANSWERED =
  'Not answered: this call waits for an answer from outside the run, and nothing here can wait for it. Do not call it again; finish without it.';

export function deferredResult(toolUseId: string, deferral: Deferral): LlmToolResult {
  const result: LlmToolResult = { toolUseId, content: UNANSWERED, isError: true };
  marked.set(result, deferral);
  return result;
}

/** The deferral `result` stands for, or `undefined` when a tool answered. */
export const deferralOf = (result: LlmToolResult): Deferral | undefined => marked.get(result);

export const isDeferredResult = (result: LlmToolResult): boolean => marked.has(result);
