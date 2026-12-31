/**
 * A cache counter nobody stated. The failure first: a provider that says nothing about its cache and
 * one that says "no hit" both read `0`, so a cost report claimed misses for hosts that never report.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { ANSWER, ctx, INPUT, model, resetRan } from './agent-continue-fixture';
import { ASK, declare, park, stored } from './agent-deferred-fixture';
import { LlmToolArgumentsError } from './answer-errors';
import { addBilled, billedCall, billedOf } from './billed';
import { providerGateway } from './gateway';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { parseOpenAiUsage } from './openai-wire';
import type { TokenUsage } from './provider';
import { installAiGateway, resetAiRuntime } from './runtime';
import { scriptedProvider } from './scripted-provider';
import { addTokens, readTokens } from './token-usage';
import { MessageStream, parseUsage } from './wire';

useFixtureModels();
beforeEach(resetRan);

const counts = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
const silent: TokenUsage = { ...counts, unreported: ['cacheReadTokens', 'cacheWriteTokens'] };

describe('what a payload states', () => {
  test.each([
    ['a zero hit is a stated 0', { cached_tokens: 0, cache_write_tokens: 0 }, undefined],
    ['no write counter', { cached_tokens: 0 }, ['cacheWriteTokens']],
    ['no details at all', undefined, ['cacheReadTokens', 'cacheWriteTokens']],
  ])('chat-completions: %s', (_, prompt_tokens_details, unreported) => {
    const usage = parseOpenAiUsage({
      prompt_tokens: 9,
      completion_tokens: 1,
      prompt_tokens_details,
    });
    expect(usage?.unreported).toEqual(unreported as TokenUsage['unreported']);
    expect(usage?.cacheReadTokens).toBe(0);
  });

  test('Anthropic: `null` and absent are both unstated, a 0 is not', () => {
    expect(
      parseUsage({ input_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: null })
        .unreported,
    ).toEqual(['cacheWriteTokens']);
  });

  test('a stream is asked across its frames: what `message_start` stated stays stated', () => {
    const message = new MessageStream();
    const push = (data: Record<string, unknown> & { type: string }) =>
      message.push({ event: data.type, data: JSON.stringify(data) });
    push({
      type: 'message_start',
      message: { usage: { input_tokens: 9, cache_read_input_tokens: 0 } },
    });
    push({ type: 'message_delta', delta: {}, usage: { output_tokens: 4 } });
    expect(message.state().usage.unreported).toEqual(['cacheWriteTokens']);
    expect(message.partialUsage()?.unreported).toEqual(['cacheWriteTokens']);
  });
});

describe('what a sum keeps', () => {
  test('a counter either half left out stays named; two whole halves name none', () => {
    expect(addTokens(counts, { ...counts, cacheReadTokens: 5 })).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
    });
    expect(addTokens(counts, { ...counts, unreported: ['cacheReadTokens'] }).unreported).toEqual([
      'cacheReadTokens',
    ]);
  });

  test('a bill, and the one read back off an error', () => {
    const cost = { minor: 1, currency: 'USD' };
    const bill = addBilled(billedCall(counts, cost), billedCall(silent, cost));
    const error = new LlmToolArgumentsError({
      provider: 'p',
      model: 'm',
      tool: 't',
      chars: 1,
      billed: JSON.parse(JSON.stringify(bill)),
    });
    expect(billedOf(error)?.usage).toEqual(bill.usage);
    expect(bill.usage.unreported).toEqual(['cacheReadTokens', 'cacheWriteTokens']);
  });

  test('a run: what a silent host left out before the park is still named after it', async () => {
    resetAiRuntime();
    const host = scriptedProvider({ turns: [ASK], usage: silent });
    installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [host] }));
    const writer = declare();
    const parked = await park(writer);
    // Resumed on a host that states both: the total still holds a turn that did not.
    model(ANSWER);
    const run = await writer.continue(
      INPUT,
      {
        transcript: stored(parked.transcript),
        toolResults: [{ toolUseId: 'call-1', content: 'Yes.' }],
      },
      { ctx: ctx() },
    );
    expect(run.usage.usage.unreported).toEqual(['cacheReadTokens', 'cacheWriteTokens']);
    expect(run.transcript.usage).toEqual(run.usage.usage);
  });

  test('stored usage is read back whole, unknown names dropped, a bad count refused', () => {
    expect(readTokens(JSON.parse(JSON.stringify(silent)))).toEqual(silent);
    expect(readTokens({ ...counts, unreported: ['cacheReadTokens', 'x'] })).toEqual({
      ...counts,
      unreported: ['cacheReadTokens'],
    });
    expect(readTokens({ ...counts, inputTokens: -1 })).toBeUndefined();
    expect(readTokens({ ...counts, unreported: 'yes' })).toEqual(counts);
    // A getter that throws, as any read of a revoked proxy does.
    const gone = Proxy.revocable<string[]>([], {});
    gone.revoke();
    const hostile = Object.defineProperty({ ...counts }, 'unreported', {
      get: () => gone.proxy.length,
    });
    expect(readTokens(hostile)).toEqual(counts);
  });
});

test('a double states what it was given: `usage` with a counter left out travels as given', async () => {
  const provider = scriptedProvider({ turns: [{ text: 'hi' }], usage: silent });
  const result = await provider.generate({
    model: provider.models[0] ?? '',
    messages: [{ role: 'user', content: 'x' }],
    maxTokens: 10,
  });
  expect(result.usage.unreported).toEqual(['cacheReadTokens', 'cacheWriteTokens']);
});
