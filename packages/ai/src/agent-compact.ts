// Single responsibility: auto-compaction for ONE `agent()` run — the trigger before each turn, the
// cut between turns, the one summary call, and the transcript rebuilt around it.
//
// Shaped by the provider prompt cache (./prompt-cache): a cache is a prefix match, so everything
// before the messages — the tools, the system prompt and its stable block — is sent byte for byte
// as it was, and the summary call is the run's OWN request up to the cut plus one instruction, so
// it reads the prefix an earlier turn wrote instead of paying for it again. Only the messages
// change, once, and the next turn writes the new, shorter prefix.
//
// Never a truncation: a summary that cannot be had leaves the transcript whole, and a whole
// transcript that does not fit is `X_AGENT_CONTEXT_EXHAUSTED` before it is sent. Only the summary
// call's INPUT is ever shortened (./agent-compact-request), when the turns do not fit it whole. The trigger reads
// the estimate scaled by what the provider REPORTED (./agent-compact-measure); a provider that
// refuses a request anyway (`X_AI_CONTEXT_OVERFLOW`) gets one forced compaction, then that code.

import type { Ctx, Span } from '@ultimat3/core';
import { stringField, throwIfAborted } from '@ultimat3/core';
import type { AgentCompaction, CompactPlan } from './agent-compact-def';
import { promptMeasure } from './agent-compact-measure';
import type { SummaryInput, SummarySplit } from './agent-compact-request';
import { blocksOf, COMPACTED_MARK, summaryCall } from './agent-compact-request';
import { AgentContextExhaustedError } from './agent-errors';
import type { RunDeadline } from './agent-guards';
import { isRepairText } from './agent-transcript';
import type { Gateway } from './gateway';
import { reportedCall } from './llm-instrument';
import type { ModelId } from './models';
import { modelSpec } from './models';
import type {
  AiContentBlock,
  AiMessage,
  GenerateRequest,
  GenerateResult,
  TokenUsage,
} from './provider';
import { estimateInputTokens, estimateTextTokens, isTruncated } from './provider';
import { runMeter } from './run-meter';
import { withoutThinking } from './thinking-blocks';

export { COMPACTED_MARK, SUMMARY_INSTRUCTION } from './agent-compact-request';

/** The run's own stops: thrown as themselves from the summary call, never read as its failure. */
const RUN_STOPS: ReadonlySet<string> = new Set([
  'X_AI_BUDGET_EXCEEDED',
  'X_AGENT_DEADLINE',
  'X_ABORTED',
]);

export interface CompactorInput {
  readonly agent: string;
  readonly plan: CompactPlan;
  /** The run's request with no messages: its model, system, tools and cache hint. */
  readonly base: GenerateRequest;
  readonly model: ModelId;
  /** Compactions the handle being continued already holds. */
  readonly prior: number;
  readonly gateway: Gateway;
  readonly deadline: RunDeadline;
  readonly ctx: Ctx;
  readonly span: Span;
  readonly onCompact: ((event: AgentCompaction) => void | Promise<void>) | undefined;
  /** `costPerRun` for the summary call, as for a turn: throws `X_AI_BUDGET_EXCEEDED` pre-flight. */
  readonly assertCost: (request: GenerateRequest) => void;
}

export interface Compactor {
  /** The messages the next turn sends: as given, compacted, or refused. */
  fit(messages: readonly AiMessage[], turn: number): Promise<readonly AiMessage[]>;
  /** A turn answered: its reported input corrects every later estimate of this run. */
  observe(usage: TokenUsage, request: GenerateRequest): void;
  /**
   * The provider refused `messages` as over the window (`refusal` is what it said): compact
   * regardless of the trigger, or throw `X_AGENT_CONTEXT_EXHAUSTED`. Never returns them as given.
   */
  force(
    messages: readonly AiMessage[],
    turn: number,
    refusal: string,
  ): Promise<readonly AiMessage[]>;
  /** Compactions so far, continuations included — what the handle's `compacted` carries. */
  count(): number;
}

/**
 * The prompt half of a request, as the gateway estimates it (`estimateInputTokens`), plus the tool
 * definitions that estimate leaves out — every one of them is sent on every turn.
 */
export function promptTokens(request: GenerateRequest): number {
  return estimateInputTokens(request) + estimateTextTokens(JSON.stringify(request.tools ?? []));
}

/** The input room of `model` for a completion ceiling of `maxTokens`. Never below one token. */
export function roomOf(model: ModelId, maxTokens: number): number {
  return Math.max(1, modelSpec(model).contextWindow - maxTokens);
}

/**
 * The least a continuation of `messages` sends as its first turn: them, or none that are known where
 * it compacts them before. It estimates plainly there, with no turn of its own to measure by.
 */
export function leastNext(
  plan: CompactPlan | undefined,
  model: ModelId,
  base: GenerateRequest,
  messages: readonly AiMessage[],
): GenerateRequest {
  const next: GenerateRequest = { ...base, messages };
  const isWhole =
    plan === undefined || promptTokens(next) <= plan.at * roomOf(model, base.maxTokens);
  return isWhole ? next : { ...base, messages: [] };
}

export function compactor(input: CompactorInput): Compactor {
  const { plan, base, model, span } = input;
  const writer = plan.model ?? model;
  // Before the first turn: an unregistered summary model is `X_AI_MODEL_UNKNOWN` at run start,
  // not in the middle of the run whose transcript it was supposed to save.
  modelSpec(writer);
  const limit = roomOf(model, base.maxTokens);
  let count = input.prior;
  // The estimate a compaction is attempted above. After a FAILED attempt it rises to the room
  // itself: each attempt is a billed call, and one that just failed is tried again only when the
  // run can no longer go on without it — never once per turn while it still fits.
  let trigger = plan.at * limit;
  // Reported over estimated, per run: a continuation's first turn estimates plainly.
  const measure = promptMeasure();
  const measured = (request: GenerateRequest): number => measure.scale(promptTokens(request));

  const report = async (event: AgentCompaction): Promise<void> => {
    span.addEvent('agent.compact', {
      'agent.compact.turn': event.turn,
      'agent.compact.outcome': event.outcome,
      'agent.compact.before_tokens': event.before,
      'agent.compact.after_tokens': event.after,
      'agent.compact.limit_tokens': event.limit,
      'agent.compact.summarised_turns': event.summarised,
      'agent.compact.kept_turns': event.kept,
      ...(event.reason === undefined ? {} : { 'agent.compact.reason': event.reason }),
      ...(event.summaryInput === undefined
        ? {}
        : {
            'agent.compact.summary_input': event.summaryInput,
            'agent.compact.clipped_turns': event.clipped ?? 0,
            'agent.compact.omitted_turns': event.omitted ?? 0,
          }),
      ...(event.cost === undefined ? {} : { 'ultimate.llm.cost.minor': event.cost.minor }),
    });
    await input.onCompact?.(event);
  };

  /** `refusal` set: forced by a provider's overflow, so a failure can never go on whole. */
  const attempt = async (
    messages: readonly AiMessage[],
    turn: number,
    refusal: string | undefined,
  ): Promise<readonly AiMessage[]> => {
    const before = measured({ ...base, messages });
    if (refusal === undefined && before <= trigger) return messages;
    const facts = { turn, before, limit, model: writer };
    const split = splitTurns(messages, plan.keepTurns);
    const kept = split === undefined ? Math.floor(messages.length / 2) : plan.keepTurns;
    // How the turns reached the summary call, once one is built — reported on either outcome.
    let shape: SummaryInput | undefined;
    const failed = async (
      reason: string,
      summarised: number,
      call?: GenerateResult,
    ): Promise<readonly AiMessage[]> => {
      await report({
        ...facts,
        outcome: 'failed',
        reason,
        after: before,
        summarised,
        kept,
        compactions: count,
        ...inputFacts(shape),
        ...(call === undefined ? {} : { usage: call.usage, cost: call.cost }),
      });
      // Still fits: the run goes on whole. Compaction is how a run stays under the window, never
      // a condition of running — the turns that fit are not refused for a summary that failed.
      trigger = limit;
      if (refusal === undefined && before <= limit) return messages;
      throw new AgentContextExhaustedError({
        agent: input.agent,
        model,
        estimate: before,
        limit,
        reason,
        ...(refusal === undefined ? {} : { refused: refusal }),
      });
    };

    if (split === undefined) {
      return failed(`there is no turn older than the last ${plan.keepTurns} to summarise`, 0);
    }
    const summarised = split.older.length / 2;
    const room = roomOf(writer, plan.maxSummaryTokens);
    const call = summaryCall(
      base,
      writer,
      plan.maxSummaryTokens,
      split,
      (r) => measured(r) <= room,
    );
    if (call === undefined) {
      return failed(
        `the turns to summarise do not fit model "${writer}" even as text with every tool result left out`,
        summarised,
      );
    }
    const { request } = call;
    shape = call.input;
    throwIfAborted(input.ctx);
    input.deadline.check();
    input.assertCost(request);
    let result: GenerateResult;
    try {
      // Its own meter, inside the run's: the bill reaches the run as a nested call's does — on the
      // same ledger, in `tokensPerRun` and `costPerRun`, priced at the summary model's own rates.
      result = await input.deadline.guard(
        runMeter().call(() =>
          reportedCall(request.model ?? writer, input.gateway.generate(request)),
        ),
      );
    } catch (error) {
      throwIfAborted(input.ctx);
      const code = stringField(error, 'code');
      if (code !== undefined && RUN_STOPS.has(code)) throw error;
      return failed(`the summary call failed${code === undefined ? '' : ` (${code})`}`, summarised);
    }
    const summary = result.text.trim();
    if (result.stopReason === 'refusal') {
      return failed('the summary call was refused', summarised, result);
    }
    if (isTruncated(result.stopReason)) {
      return failed(
        `the summary was cut off at maxSummaryTokens (${plan.maxSummaryTokens})`,
        summarised,
        result,
      );
    }
    if (summary === '') return failed('the summary call answered no text', summarised, result);
    // The kept turns' thinking was written after the turns the summary replaces: sent back, it is
    // refused as another conversation's. All of it goes, never part (`./thinking-blocks`).
    const compacted = [
      compactedHead(split.head, split.older, summarised, summary),
      ...withoutThinking(split.kept),
    ];
    const after = measured({ ...base, messages: compacted });
    if (after >= before) {
      return failed('the summary was no shorter than the turns it replaced', summarised, result);
    }
    if (after > limit) {
      return failed('even compacted, the next request is over the window', summarised, result);
    }
    count += 1;
    trigger = plan.at * limit;
    await report({
      ...facts,
      outcome: 'compacted',
      after,
      summarised,
      kept,
      compactions: count,
      ...inputFacts(shape),
      usage: result.usage,
      cost: result.cost,
    });
    return compacted;
  };

  return {
    fit: (messages, turn) => attempt(messages, turn, undefined),
    observe: (usage, request) => measure.observe(usage, promptTokens(request)),
    force: (messages, turn, refusal) => {
      // The provider counted more than the room: every estimate from here on is at least that.
      measure.overflowed(promptTokens({ ...base, messages }), limit);
      return attempt(messages, turn, refusal);
    },
    count: () => count,
  };
}

interface Split extends SummarySplit {
  /** The last `keepTurns` turns, verbatim. */
  readonly kept: readonly AiMessage[];
}

/**
 * The transcript cut BETWEEN turns, never inside one. A loop's messages are the prompt, then
 * assistant/user pairs — each user message answering every `tool_use` of the assistant message
 * before it — so a cut before an assistant message cannot separate a call from its result.
 * `undefined` when no whole turn is older than the kept ones.
 */
function splitTurns(messages: readonly AiMessage[], keepTurns: number): Split | undefined {
  const head = messages[0];
  const cut = messages.length - 2 * keepTurns;
  if (head === undefined || head.role !== 'user' || cut < 3) return undefined;
  if (messages[cut]?.role !== 'assistant' || messages[cut - 1]?.role !== 'user') return undefined;
  return { head, older: messages.slice(1, cut), kept: messages.slice(cut) };
}

/**
 * The most user text a compacted head carries out of summarised turns, in characters (~2,000
 * tokens), IN TOTAL: what earlier compactions carried is charged too, newest kept first. Past it the
 * older text is the summary's to cover, as all of it was — a pasted document, or a long
 * `.continue()` chat, must not make a transcript no compaction can shorten.
 */
export const KEPT_USER_CHARS = 8_000;

/**
 * How the summary block this file writes OPENS. The whole phrase, not `[compacted:` alone: a
 * prompt whose template opens with a slot can start with anything, and a block that merely looks
 * marked was deleted as an old summary.
 */
const SUMMARY_NOTE = /^\[compacted: \d+ earlier turns? of this run were summarised to fit /;

/** The clause naming how many blocks before the note are carried user text, not the prompt. */
const CARRIED_NOTE =
  /^\[compacted: \d+ earlier turns? of this run were summarised to fit the context window, the last (\d+) text blocks? above kept as the user wrote them\./;

const isSummary = (block: AiContentBlock): boolean =>
  block.type === 'text' && SUMMARY_NOTE.test(block.text);

/** How many blocks an earlier compaction carried, read off its note; 0 for a note without the count. */
function carriedCount(blocks: readonly AiContentBlock[]): number {
  for (const block of blocks) {
    if (block.type !== 'text' || !isSummary(block)) continue;
    const count = CARRIED_NOTE.exec(block.text)?.[1];
    return count === undefined ? 0 : Number.parseInt(count, 10);
  }
  return 0;
}

/**
 * `head` rebuilt for `turns` summarised turns (`older`): its prompt less an earlier summary — the
 * new one covers it — then the user's text out of what earlier compactions carried and `older`,
 * within one `KEPT_USER_CHARS`, then the summary. The model reads the summary as its own notes,
 * said to be so; the note counts the carried blocks so the next compaction can charge them.
 */
export function compactedHead(
  head: AiMessage,
  older: readonly AiMessage[],
  turns: number,
  summary: string,
): AiMessage {
  const blocks = blocksOf(head);
  const own = blocks.filter((block) => !isSummary(block));
  const from = Math.max(0, own.length - carriedCount(blocks));
  const kept = userTexts([...textsOf(own.slice(from)), ...older.flatMap(saidIn)]);
  const carried =
    kept.length === 0
      ? ''
      : `, the last ${kept.length} text block${kept.length === 1 ? '' : 's'} above kept as the user wrote them`;
  const note = `${COMPACTED_MARK} ${turns} earlier turn${turns === 1 ? '' : 's'} of this run were summarised to fit the context window${carried}. Your summary of everything after the task above:]\n\n${summary}`;
  return {
    role: 'user',
    content: [
      ...own.slice(0, from),
      ...kept.map((text): AiContentBlock => ({ type: 'text', text })),
      { type: 'text', text: note },
    ],
  };
}

const textsOf = (blocks: readonly AiContentBlock[]): readonly string[] =>
  blocks.flatMap((block) => (block.type === 'text' ? [block.text] : []));

/**
 * What the user wrote in one message. A user message holds tool results and framework text too:
 * results are never text blocks, and the loop's own correction is recognised by `isRepairText`.
 */
const saidIn = (message: AiMessage): readonly string[] =>
  message.role !== 'user'
    ? []
    : textsOf(blocksOf(message)).filter((text) => text.trim() !== '' && !isRepairText(text));

/** `said`, oldest first, cut to the newest that fit `KEPT_USER_CHARS` together. */
function userTexts(said: readonly string[]): readonly string[] {
  const kept: string[] = [];
  let room = KEPT_USER_CHARS;
  for (const text of [...said].reverse()) {
    if (text.length > room) break;
    room -= text.length;
    kept.unshift(text);
  }
  return kept;
}

/** The event's facts about the summary call's input: its form, and how far text was shortened. */
function inputFacts(
  shape: SummaryInput | undefined,
): Pick<AgentCompaction, 'summaryInput' | 'clipped' | 'omitted'> {
  if (shape === undefined) return {};
  if (shape.form === 'messages') return { summaryInput: 'messages' };
  return { summaryInput: 'text', clipped: shape.clipped, omitted: shape.omitted };
}
