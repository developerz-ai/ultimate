// `Retry-After` on a provider's refusal: the gateway waits what the host asked, inside the time its
// caller has, and otherwise leaves that host at once. Anthropic documents it as seconds to wait
// ("Earlier retries might fail"), OpenRouter on 429 and 503.

import { describe, expect, test } from 'bun:test';
import type { RetryPolicy } from '@ultimat3/core';
import { ctxOf, runWithContext, statedDelayMs } from '@ultimat3/core';
import { AiTransportError } from './errors';
import type { AiFetch } from './fetch-seam';
import type { Gateway, ProviderGatewayInput } from './gateway';
import { providerGateway } from './gateway';
import { FIXTURE_MODEL, FIXTURE_OPENAI_IDS, useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import type { Provider } from './provider';
import { anthropicProvider } from './provider';

useFixtureModels();

const SECOND = FIXTURE_OPENAI_IDS[0];
const throttled = (seconds: number | string, status = 429): Response =>
  new Response('{"error":{"message":"slow down"}}', {
    status,
    headers: { 'retry-after': String(seconds) },
  });
const answer = (): Response =>
  Response.json({
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
const POLICY: RetryPolicy = { attempts: 3, base: 500, max: 8_000, jitter: 'none' };

/** A gateway over `providers`, its clock moved only by its own waits. */
function gatewayOf(
  providers: readonly Provider[],
  retry: RetryPolicy | undefined,
  waits: number[],
  more: Partial<ProviderGatewayInput> = {},
): Gateway {
  let now = 0;
  return providerGateway({
    providers,
    ...(retry === undefined ? {} : { retry }),
    breaker: 'off',
    random: () => 0,
    clock: { monotonic: () => now },
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
    ...more,
  });
}

/** A provider answering `replies` in turn, the last one for ever after. */
function host(replies: readonly (() => Response)[]): { provider: Provider; calls: () => number } {
  let calls = 0;
  const fetch: AiFetch = async () => {
    const reply = replies[Math.min(calls, replies.length - 1)];
    calls += 1;
    return reply?.() ?? answer();
  };
  return {
    provider: anthropicProvider({ models: [FIXTURE_MODEL], apiKey: 'k', fetch }),
    calls: () => calls,
  };
}

const ask = {
  model: FIXTURE_MODEL,
  messages: [{ role: 'user' as const, content: 'hi' }],
  maxTokens: 64,
};

describe('a host that named a wait', () => {
  test('is waited for as long as it asked, then answers', async () => {
    const waits: number[] = [];
    const { provider, calls } = host([() => throttled(5), answer]);
    const result = await gatewayOf([provider], POLICY, waits).generate(ask);
    expect(result.text).toBe('ok');
    expect(waits).toEqual([5_000]);
    expect(calls()).toBe(2);
  });

  test('the spread is on top, never under: a burst told one delay does not wake together', async () => {
    const waits: number[] = [];
    const { provider } = host([() => throttled(4), answer]);
    await gatewayOf([provider], { ...POLICY, jitter: 'full' }, waits, {
      random: () => 0.5,
    }).generate(ask);
    expect(waits).toEqual([5_000]);
  });

  test("the spread never pushes the wait past the caller's own time", async () => {
    const waits: number[] = [];
    const { provider } = host([() => throttled(4), answer]);
    const retry: RetryPolicy = { ...POLICY, jitter: 'full', timeBudgetMs: 5_000 };
    await gatewayOf([provider], retry, waits, { random: () => 0.99 }).generate(ask);
    expect(waits).toEqual([5_000]);
  });

  test('the default policy waits up to a minute for it, not its 0.5 s backoff', async () => {
    const waits: number[] = [];
    const { provider } = host([() => throttled(20), answer]);
    expect((await gatewayOf([provider], undefined, waits).generate(ask)).text).toBe('ok');
    expect(waits).toEqual([20_000]);
  });

  test('longer than a declared retry.max: not asked again early, and the error says when', async () => {
    const waits: number[] = [];
    const { provider, calls } = host([() => throttled(20)]);
    const error: unknown = await gatewayOf([provider], POLICY, waits)
      .generate(ask)
      .catch((thrown: unknown) => thrown);
    expect(calls()).toBe(1);
    expect(waits).toEqual([]);
    expect(error).toMatchObject({ code: 'X_AI_PROVIDER_UNAVAILABLE', retry: 'retry-after' });
    // What a job's own retry and the HTTP `Retry-After` header both read.
    expect(statedDelayMs(error)).toBe(20_000);
  });

  test('two hosts: the soonest wait is reported, and none when one of them named none', async () => {
    const failing = async (second: () => Response): Promise<unknown> =>
      gatewayOf([host([() => throttled(20)]).provider, host([second]).provider], POLICY, [])
        .generate(ask)
        .catch((thrown: unknown) => thrown);
    expect(statedDelayMs(await failing(() => throttled(12)))).toBe(12_000);
    const unnamed = await failing(() => new Response('down', { status: 503 }));
    expect(unnamed).toMatchObject({ code: 'X_AI_PROVIDER_UNAVAILABLE' });
    expect(unnamed).not.toMatchObject({ retry: 'retry-after' });
    expect(statedDelayMs(unnamed)).toBeUndefined();
  });

  test('past retry.timeBudgetMs: the next provider is asked at once', async () => {
    const waits: number[] = [];
    const first = host([() => throttled(5)]);
    const second = host([answer]);
    const result = await gatewayOf(
      [first.provider, second.provider],
      { ...POLICY, timeBudgetMs: 3_000 },
      waits,
    ).generate(ask);
    expect(result.text).toBe('ok');
    expect([first.calls(), second.calls(), waits.length]).toEqual([1, 1, 0]);
  });

  test('and with no other provider, the next model of the chain', async () => {
    const waits: number[] = [];
    const first = host([() => throttled(5)]);
    const other = openAiProvider({
      models: [SECOND],
      apiKey: 'k',
      fetch: async () =>
        Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'second' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
    });
    const result = await gatewayOf(
      [first.provider, other],
      { ...POLICY, timeBudgetMs: 3_000 },
      waits,
    ).generate({ ...ask, fallbackModels: [SECOND] });
    expect(result.text).toBe('second');
    expect(result.fallbacks?.map((one) => one.reason)).toEqual(['rate_limited']);
    expect(waits).toEqual([]);
  });

  test("past the ambient request's own deadline: failed at once, never slept through", async () => {
    const waits: number[] = [];
    const { provider, calls } = host([() => throttled(5)]);
    const ctx = ctxOf({ deadlineAt: Date.now() + 2_000 });
    await expect(
      runWithContext(ctx, () => gatewayOf([provider], POLICY, waits).generate(ask)),
    ).rejects.toMatchObject({ code: 'X_AI_PROVIDER_UNAVAILABLE' });
    expect([calls(), waits.length]).toEqual([1, 0]);
  });

  test('a caller that goes away ends the wait', async () => {
    const controller = new AbortController();
    // The refusal is in hand and its thirty seconds are being waited out when the caller goes.
    const refuse = (): Response => {
      setTimeout(() => controller.abort(), 0);
      return throttled(30);
    };
    const { provider, calls } = host([refuse]);
    const gateway = providerGateway({ providers: [provider], breaker: 'off' });
    const started = performance.now();
    const call = gateway.generate({ ...ask, signal: controller.signal });
    await expect(call).rejects.toBeDefined();
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(calls()).toBeLessThanOrEqual(3);
  });
});

describe('what counts as a named wait', () => {
  test('a header that is no delay is ignored: the backoff schedule stands', async () => {
    for (const header of ['0', 'soon', '-5', '1.5']) {
      const waits: number[] = [];
      const { provider } = host([() => throttled(header), answer]);
      await gatewayOf([provider], POLICY, waits).generate(ask);
      expect(waits).toEqual([500]);
    }
  });

  test('a 402 is one call whatever its header says, and tells nobody to come back', async () => {
    const waits: number[] = [];
    const { provider, calls } = host([() => throttled(5, 402)]);
    await expect(gatewayOf([provider], POLICY, waits).generate(ask)).rejects.toBeDefined();
    expect([calls(), waits.length]).toEqual([1, 0]);
    const error: unknown = await provider.generate(ask).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ status: 402 });
    expect(error).not.toMatchObject({ retry: 'retry-after' });
    expect(statedDelayMs(error)).toBeUndefined();
  });

  test('the chat-completions wire reads it too, and a stream hands it to its caller', async () => {
    const provider = openAiProvider({
      models: [SECOND],
      apiKey: 'k',
      fetch: async () => throttled(7, 503),
    });
    const stream = provider.stream({ ...ask, model: SECOND });
    const error: unknown = await stream[Symbol.asyncIterator]()
      .next()
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(AiTransportError);
    expect(error).toMatchObject({ status: 503, retry: 'retry-after' });
    expect(statedDelayMs(error)).toBe(7_000);
  });
});
