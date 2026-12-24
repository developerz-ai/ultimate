// An in-band error — a 200, or an SSE frame, carrying `error` instead of an answer — is read by the
// status its `code` STATES. OpenRouter documents `code: number` as the HTTP status
// (openrouter.ai/docs/api/reference/errors-and-debugging), vLLM types it `code: int`, LiteLLM sends
// `str(code)`. Read by type alone, each was a 500: a 402 was asked three times and counted as an outage.

import { describe, expect, test } from 'bun:test';
import type { AiFetch } from './fetch-seam';
import { providerGateway } from './gateway';
import type { ModelFallbackClass } from './model-fallback';
import { FIXTURE_MODEL, FIXTURE_OPENAI_IDS, useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import { parseChatCompletion } from './openai-wire';
import { anthropicProvider } from './provider';
import { MessageStream } from './wire';

useFixtureModels();

const MODEL = FIXTURE_OPENAI_IDS[0];

/** One call against an endpoint that always sends `reply`: how often it was asked, and the refusal. */
async function refusedBy(
  reply: () => Response,
  maxTokens = 64,
): Promise<{ calls: number; cause: string; fallback: ModelFallbackClass | undefined }> {
  let calls = 0;
  const fetch: AiFetch = async () => {
    calls += 1;
    return reply();
  };
  const gateway = providerGateway({
    providers: [openAiProvider({ models: [MODEL], apiKey: 'k', fetch })],
    retry: { attempts: 3, base: 0, max: 0, jitter: 'none' },
    breaker: 'off',
  });
  const error: unknown = await gateway
    .generate({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], maxTokens })
    .then(
      () => expect.unreachable('an in-band error was read as an answer'),
      (thrown: unknown) => thrown,
    );
  const { cause, fallback } = error as { cause: string; fallback: ModelFallbackClass | undefined };
  return { calls, cause, fallback };
}

const body = (error: unknown) => () => Response.json({ error });

describe('a numeric in-band code is the status', () => {
  test('402 is asked once: no retry, no fallback class', async () => {
    const seen = await refusedBy(body({ code: 402, message: 'Insufficient credits' }));
    expect(seen.calls).toBe(1);
    expect(seen.fallback).toBeUndefined();
    expect(seen.cause).toContain('returned 402: Insufficient credits');
  });

  test('429 is retried, and falls over as rate_limited', async () => {
    const seen = await refusedBy(body({ code: 429, message: 'Rate limited' }));
    expect(seen.calls).toBe(3);
    expect(seen.fallback).toBe('rate_limited');
  });

  test('the string of one, as LiteLLM sends it, reads the same', async () => {
    const seen = await refusedBy(body({ code: '402', type: 'None', message: 'over budget' }));
    expect(seen.calls).toBe(1);
    expect(seen.cause).toContain('returned 402');
  });

  test('mid-stream, a 400 beside an error choice is not billed three times', async () => {
    const frame = {
      id: 'gen-1',
      error: { code: 400, message: 'bad schema' },
      choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }],
    };
    const seen = await refusedBy(() => new Response(`data: ${JSON.stringify(frame)}\n\n`), 20_000);
    expect(seen.calls).toBe(1);
    expect(seen.cause).toContain('returned 400: bad schema');
  });

  test('a code that is no HTTP error status leaves the type to decide, as before', () => {
    for (const code of [200, 399, 600, 402.5, -402, '0x192', '', null]) {
      expect(() =>
        parseChatCompletion({ error: { code, type: 'overloaded_error', message: 'm' } }, 'openai'),
      ).toThrow('returned 503');
    }
  });
});

describe('where the error sits, and what it is', () => {
  test('on the choice (OpenRouter documents `error?` there too), not read as an answer', () => {
    const choice = {
      finish_reason: 'error',
      message: { role: 'assistant', content: 'half an ans' },
      error: { code: 502, message: 'upstream died' },
    };
    expect(() => parseChatCompletion({ choices: [choice] }, 'openai')).toThrow(
      'returned 502: upstream died',
    );
  });

  test('a bare string keeps its message', async () => {
    const seen = await refusedBy(body('model is overloaded'));
    expect(seen.cause).toContain('model is overloaded');
    expect(seen.fallback).toBe('unavailable');
  });

  test('null and an empty string are no error at all', () => {
    const choices = [{ finish_reason: 'stop', message: { content: 'hi' } }];
    expect(parseChatCompletion({ error: null, choices }, 'openai').text).toBe('hi');
    expect(parseChatCompletion({ error: '', choices }, 'openai').text).toBe('hi');
  });
});

describe('the Anthropic wire', () => {
  const pushed = (error: unknown): unknown => {
    try {
      new MessageStream().push({ event: 'error', data: JSON.stringify({ type: 'error', error }) });
    } catch (thrown) {
      return thrown;
    }
    return expect.unreachable('an error event was read as nothing');
  };

  // platform.claude.com/docs/en/api/errors lists both beside the types already mapped.
  test('billing_error is a 402 and conflict_error a 409', () => {
    expect(pushed({ type: 'billing_error', message: 'pay' })).toMatchObject({ status: 402 });
    expect(pushed({ type: 'conflict_error', message: 'again' })).toMatchObject({ status: 409 });
  });

  test('a proxy that states a numeric code in a 200 is believed', async () => {
    let calls = 0;
    const gateway = providerGateway({
      providers: [
        anthropicProvider({
          models: [FIXTURE_MODEL],
          apiKey: 'k',
          fetch: async () => {
            calls += 1;
            return Response.json({ error: { code: 402, message: 'Insufficient credits' } });
          },
        }),
      ],
      retry: { attempts: 3, base: 0, max: 0, jitter: 'none' },
      breaker: 'off',
    });
    await expect(
      gateway.generate({
        model: FIXTURE_MODEL,
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 64,
      }),
    ).rejects.toThrow('returned 402');
    expect(calls).toBe(1);
  });
});
