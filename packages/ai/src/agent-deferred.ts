// Single responsibility: a run PARKED on a deferred tool — which of a turn's calls it waits on, the
// reader that takes the handle off `X_AGENT_PARKED`, and the resume: the answers screened against the
// ids the signed handle waits on, then laid beside the results that turn already had.
//
// The transcript up to and including the turn that asked is sent back byte for byte, so a
// provider's prompt cache still reads it; only the message answering that turn is new. Nothing here
// holds state: the handle is the whole wait, so it outlives the process that made it.

import { isJsonObject, isUltimateError, logger, renderCauseValue } from '@ultimat3/core';
import type {
  AgentContinuation,
  AgentToolContinuation,
  AgentTranscript,
  TranscriptBinding,
} from './agent-continue';
import { continued, screenTranscript, sealTranscript, transcriptOf } from './agent-continue';
import { AgentTranscriptInvalidError, PENDING_META } from './agent-errors';
import { toolResultTurn } from './agent-transcript';
import { deferralOf } from './deferred-tool';
import { AiBudgetExceededError } from './errors';
import type { AiContentBlock, AiMessage } from './provider';
import { RESPOND } from './respond';
import type { LlmToolCall, LlmToolResult } from './tools';

/** What a parked run leaves: the handle to resume from, and the calls it waits on. Plain JSON. */
export interface AgentParked {
  readonly transcript: AgentTranscript;
  /**
   * The deferred calls, in the order the model made them: `id` is the `toolUseId` an answer names,
   * `input` the arguments as the tool's own `input` parsed them, written as JSON: a date is its text.
   */
  readonly pending: readonly LlmToolCall[];
}

/**
 * The park `error` carries, or `undefined` when it is any other failure — or a park of a plain call,
 * which keeps no handle (`.run()` and `.continue()` do). Read it in the `catch` around the run,
 * store it, and end: nothing is left running.
 */
export function parkedOf(error: unknown): AgentParked | undefined {
  if (!isUltimateError(error) || error.code !== 'X_AGENT_PARKED') return undefined;
  const transcript = transcriptOf(error);
  const pending = error.meta?.[PENDING_META];
  return transcript === undefined || !Array.isArray(pending)
    ? undefined
    : { transcript, pending: pending as readonly LlmToolCall[] };
}

/**
 * The calls of one turn a run parks on, or none. None on the run's LAST turn: no turn is left to
 * read an answer, so asking a person for one would be asking for nothing — the call keeps its
 * "not answered" result and the run ends at its ceiling. None either when an endpoint gave two
 * calls of the turn one id, `answers` (its `respond` calls) included: an answer could not say which
 * it is for, and the rejection a `respond` is stored with would already have answered it.
 *
 * Each carries its arguments PARSED, as JSON: whoever approves one reads what the schema made of it,
 * never a key it dropped. Nothing reads them back: the transcript keeps the model's own, which the
 * next request replays, and a resume takes an answer by the call's id.
 */
export function waitingOn(
  requested: readonly LlmToolCall[],
  results: readonly LlmToolResult[],
  lastTurn: boolean,
  answers: readonly LlmToolCall[] = [],
): readonly LlmToolCall[] {
  const calls = [...requested, ...answers];
  if (lastTurn || new Set(calls.map((call) => call.id)).size !== calls.length) return [];
  return requested.flatMap((call, index) => {
    const result = results[index];
    const deferral = result === undefined ? undefined : deferralOf(result);
    return deferral === undefined ? [] : [{ ...call, input: asJson(deferral.input) ?? call.input }];
  });
}

/**
 * `parsed` as the row an app stores, or `undefined` where that is no object or cannot be written (a
 * bigint). The turn is billed by now: the call then keeps the model's own arguments, and parks.
 */
function asJson(parsed: unknown): Record<string, unknown> | undefined {
  try {
    const written: unknown = JSON.parse(JSON.stringify(parsed));
    return isJsonObject(written) ? written : undefined;
  } catch {
    return undefined;
  }
}

/** A resume, screened: the transcript it goes on from and the answers it brought. */
export interface Resumed {
  readonly prior: AgentTranscript;
  readonly answers: readonly LlmToolResult[];
}

/**
 * What `.continue()` was handed, screened before anything is loaded, reserved or sent: the handle
 * (`screenTranscript`), then that what came with it is what the handle waits for — `toolResults` for
 * a parked run, a user turn for a finished one, never the other way round. A wait is not dropped by
 * talking past it: to call it off, answer it with `isError: true`.
 */
export function screenResume(
  binding: TranscriptBinding,
  resume: AgentContinuation | AgentToolContinuation,
): Resumed {
  const refuse = (reason: string, fix?: string): never => {
    throw new AgentTranscriptInvalidError({
      agent: binding.agent,
      reason,
      ...(fix === undefined ? {} : { fix }),
    });
  };
  const given = 'toolResults' in resume ? resume.toolResults : undefined;
  if ((given === undefined || resume.user !== undefined) && (resume.user ?? '').trim() === '') {
    refuse('the user turn is empty');
  }
  const prior = screenTranscript(binding, resume.transcript);
  const pending = prior.pending ?? [];
  const shown = pending.map((id) => renderCauseValue(id)).join(', ');
  const fix = `toolResults: [${pending.map(() => '{ toolUseId, content }').join(', ')}]   # in agent.continue(input, { transcript, toolResults }) — one per call in parkedOf(error).pending, by its id; isError: true to refuse one`;
  if (given === undefined) {
    return pending.length === 0
      ? { prior, answers: [] }
      : refuse(`it waits for the answer of tool call ${shown}, and no toolResults came`, fix);
  }
  if (pending.length === 0) {
    refuse(
      'toolResults came for a run that waits on no tool call',
      'agent.continue(input, { transcript, user })   # a finished run goes on with a user turn',
    );
  }
  // `Array.from`, not `.map()`: that skips a hole, which then read as an id nobody gave.
  const answers = Array.from(
    Array.isArray(given) ? given : refuse('toolResults is not a list', fix),
    (one: Partial<LlmToolResult> | null | undefined): LlmToolResult => {
      const { toolUseId, content, isError } = one ?? {};
      if (typeof toolUseId !== 'string' || typeof content !== 'string') {
        return refuse('a tool result is not { toolUseId, content } with text in both', fix);
      }
      return { toolUseId, content, ...(isError === true ? { isError: true } : {}) };
    },
  );
  const ids = answers.map((answer) => answer.toolUseId);
  for (const id of ids) {
    if (!pending.includes(id)) {
      refuse(`toolResults answers ${renderCauseValue(id)}, and it waits on ${shown}`, fix);
    }
  }
  if (new Set(ids).size !== ids.length) refuse('toolResults answers one call twice', fix);
  if (ids.length !== pending.length) {
    refuse(`toolResults answers ${ids.length} of the ${pending.length} calls it waits on`, fix);
  }
  return { prior, answers };
}

/**
 * Whether a run may park on `state`: its resume, asked now, takes the sealed handle back with an
 * answer to every open call, and `admitted` lets the turn that would read them be sent. One rule for
 * every reason a handle can be refused — its weight, its shape, an id two calls share — and for a
 * budget that is used up, asked before a person is, for whose answer there is no way in afterwards.
 * A park refused is a call that reads as unanswered, and a line that says why.
 */
export async function mayPark(
  binding: TranscriptBinding,
  state: Parameters<typeof sealTranscript>[1] & { readonly pending: readonly string[] },
  admitted: () => Promise<void>,
): Promise<boolean> {
  const toolResults = state.pending.map((toolUseId) => ({ toolUseId, content: '' }));
  try {
    screenResume(binding, { transcript: sealTranscript(binding, state), toolResults });
    await admitted();
    return true;
  } catch (error) {
    const isRefusal =
      error instanceof AgentTranscriptInvalidError || error instanceof AiBudgetExceededError;
    if (!isRefusal) throw error;
    logger.warn('ai.agent.not_parked', { agent: binding.agent, reason: error.cause });
    return false;
  }
}

/** What a resume sends first: the transcript with its answers in place, or with the user turn. */
export const resumedMessages = (
  { prior, answers }: Resumed,
  user: string,
  chars: number,
  redact: (text: string) => string,
): readonly AiMessage[] =>
  answers.length === 0 ? continued(prior, user) : answeredTurn(prior, answers, user, chars, redact);

/**
 * The parked transcript with its open turn answered: every result in the order the model made the
 * calls, whichever half it came from, the unaccepted `respond` last, then `user` when there is one.
 */
function answeredTurn(
  { messages }: AgentTranscript,
  answers: readonly LlmToolResult[],
  user: string,
  chars: number,
  redact: (text: string) => string,
): readonly AiMessage[] {
  const partial = messages.at(-1)?.role === 'user' ? messages.at(-1) : undefined;
  const before = partial === undefined ? messages : messages.slice(0, -1);
  const results = new Map(
    [...blocksOf(partial), ...blocksOf(toolResultTurn(answers, chars, [], redact))].flatMap(
      (block) => (block.type === 'tool_result' ? [[block.tool_use_id, block] as const] : []),
    ),
  );
  const calls = blocksOf(before.at(-1)).flatMap((block) =>
    block.type === 'tool_use' ? [block] : [],
  );
  const ordered = [
    ...calls.filter((call) => call.name !== RESPOND),
    ...calls.filter((call) => call.name === RESPOND),
  ].flatMap((call) => results.get(call.id) ?? []);
  return [
    ...before,
    {
      role: 'user',
      content: [...ordered, ...(user === '' ? [] : [{ type: 'text' as const, text: user }])],
    },
  ];
}

const blocksOf = (message: AiMessage | undefined): readonly AiContentBlock[] =>
  message === undefined || typeof message.content === 'string' ? [] : message.content;
