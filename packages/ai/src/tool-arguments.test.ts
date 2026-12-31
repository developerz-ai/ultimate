/**
 * What an unreadable argument string means for each way a turn can stop. The failure first: a
 * refusal that arrived while a tool call was streaming was thrown as `X_LLM_TOOL_ARGUMENTS_INVALID`
 * ("raise maxTokens"), so the refusal, its category and its explanation were lost.
 *
 * Checked against the providers' pages, As of 2026-12: "A refusal can come after a tool call has
 * streamed" (Anthropic, streaming refusals), "`content_filter` if content was omitted" (OpenAI).
 */

import { describe, expect, test } from 'bun:test';
import type { Money } from '@ultimat3/money';
import { billedOf } from './billed';
import { useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import type { StopReason, TokenUsage } from './provider';
import { anthropicProvider } from './provider';
import { sseResponse } from './provider-fixture';
import { replaying } from './sse-transcript-fixture';
import { assertToolArguments } from './tool-arguments';

useFixtureModels();

const usage: TokenUsage = {
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};
const cost: Money = { minor: 1, currency: 'USD' };
const costExact: Money = { minor: 250_000, currency: 'USD', scale: 8 };

/** The code a turn holding one unreadable call is refused with, or `undefined` when it passes. */
function verdict(stopReason: StopReason, unknownFinish?: string): unknown {
  try {
    assertToolArguments({
      provider: 'p',
      model: 'm',
      stopReason,
      malformed: [{ name: 'save', chars: 7 }],
      usage,
      cost,
      costExact,
      unknownFinish,
    });
    return undefined;
  } catch (error) {
    expect(billedOf(error)?.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    return (error as { code?: unknown }).code;
  }
}

describe('assertToolArguments, one stop reason at a time', () => {
  // A `Record` over the union: a stop reason added to it has no verdict here until it is given one.
  const expected: Record<StopReason, string | undefined> = {
    // The turn ended before the call did: the fragment is no call, and the reason is the report.
    max_tokens: undefined,
    model_context_window_exceeded: undefined,
    refusal: undefined,
    // The model was done, and what it wrote is not JSON.
    end_turn: 'X_LLM_TOOL_ARGUMENTS_INVALID',
    tool_use: 'X_LLM_TOOL_ARGUMENTS_INVALID',
    pause_turn: 'X_LLM_TOOL_ARGUMENTS_INVALID',
    // The caller's own string ended it. Nothing downstream refuses that reason, so a call dropped
    // here would be dropped in silence.
    stop_sequence: 'X_LLM_TOOL_ARGUMENTS_INVALID',
  };
  for (const [reason, code] of Object.entries(expected)) {
    test(`${reason}: ${code ?? 'passes, the reason speaks for itself'}`, () => {
      expect(verdict(reason as StopReason)).toBe(code);
    });
  }

  test('a refusal outranks a finish reason nobody knows', () => {
    expect(verdict('refusal', 'blocked_by_policy')).toBeUndefined();
    expect(verdict('refusal', 'error')).toBeUndefined();
    expect(verdict('end_turn', 'blocked_by_policy')).toBe('X_AI_PROVIDER_UNEXPECTED');
  });
});

/** The arguments as they stood when the classifier stopped the stream. */
const FRAGMENT = '{"to":"ada@exam';

describe('a refusal in the middle of a tool call is reported as the refusal it is', () => {
  const OPENAI = 'gpt-5.6-sol';
  const openai = (body: string | object) =>
    openAiProvider({
      apiKey: 'k',
      models: [OPENAI],
      fetch:
        typeof body === 'string'
          ? replaying(body).fetch
          : () => Promise.resolve(new Response(JSON.stringify(body))),
    });
  const frame = (value: object): string => `data: ${JSON.stringify(value)}\n\n`;
  const call = {
    index: 0,
    id: 'c1',
    type: 'function',
    function: { name: 'send', arguments: FRAGMENT },
  };
  const counted = { prompt_tokens: 10, completion_tokens: 5 };

  test('Anthropic, streamed: the category and the explanation survive', async () => {
    const provider = anthropicProvider({
      apiKey: 'k',
      models: ['claude-opus-5'],
      fetch: () =>
        Promise.resolve(
          sseResponse([
            { type: 'message_start', message: { usage: { input_tokens: 10 } } },
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 't1', name: 'send', input: {} },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: FRAGMENT },
            },
            { type: 'content_block_stop', index: 0 },
            {
              type: 'message_delta',
              delta: {
                stop_reason: 'refusal',
                stop_details: { type: 'refusal', category: 'cyber', explanation: 'Declined.' },
              },
              usage: { output_tokens: 5 },
            },
            { type: 'message_stop' },
          ]),
        ),
    });
    const result = await provider.generate({
      model: 'claude-opus-5',
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 32_000,
    });
    expect(result).toMatchObject({
      stopReason: 'refusal',
      stopDetails: { category: 'cyber', explanation: 'Declined.' },
      toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  });

  test('chat-completions, streamed and plain: `content_filter` is the refusal', async () => {
    const streamed = openai(
      frame({ choices: [{ delta: { tool_calls: [call] } }] }) +
        frame({ choices: [{ delta: {}, finish_reason: 'content_filter' }], usage: counted }) +
        'data: [DONE]\n\n',
    );
    const plain = openai({
      choices: [{ message: { tool_calls: [call] }, finish_reason: 'content_filter' }],
      usage: counted,
    });
    const ask = { model: OPENAI, messages: [{ role: 'user' as const, content: 'x' }] };
    for (const [provider, maxTokens] of [
      [streamed, 32_000],
      [plain, 100],
    ] as const) {
      expect(await provider.generate({ ...ask, maxTokens })).toMatchObject({
        stopReason: 'refusal',
        stopDetails: { category: 'content_filter' },
        toolCalls: [],
      });
    }
  });
});
