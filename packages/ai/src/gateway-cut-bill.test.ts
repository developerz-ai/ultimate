// `generate()` above `STREAM_ONLY_MAX_TOKENS` runs the streaming transport, so an answer cut half way
// was billed exactly as a cut `stream()` is — and the ledger must say so. Every failed attempt of one
// call is counted: a retry or a second provider is a second bill, never a replacement for the first.

import { describe, expect, test } from 'bun:test';
import { currentBudget } from './budget';
import { providerGateway } from './gateway';
import { FIXTURE_MODEL, FIXTURE_OPENAI_IDS, useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import type { Provider } from './provider';
import { anthropicProvider } from './provider';
import { fakeFetch, sseResponse } from './provider-fixture';

useFixtureModels();

const OPENAI_MODEL = FIXTURE_OPENAI_IDS[0];
/** Above the ceiling a non-streamed request is sent under, so `generate()` streams. */
const LONG = 20_000;

/** 1,000 prompt tokens reported, 400 characters (~100 tokens) streamed, then nothing. */
const ANTHROPIC_CUT = [
  { type: 'message_start', message: { id: 'm', usage: { input_tokens: 1_000, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(400) } },
];
const OVERLOADED = { type: 'error', error: { type: 'overloaded_error', message: 'busy' } };
const ANTHROPIC_WHOLE = [
  ...ANTHROPIC_CUT,
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 120 } },
  { type: 'message_stop' },
];

const anthropic = (reply: (attempt: number) => Response): Provider =>
  anthropicProvider({
    models: [FIXTURE_MODEL],
    apiKey: 'k',
    fetch: fakeFetch([], (_call, index) => reply(index)),
  });

const openai = (body: string): Provider =>
  openAiProvider({
    models: [OPENAI_MODEL],
    apiKey: 'k',
    fetch: fakeFetch([], () => new Response(body)),
  });

interface Spent {
  readonly tokens: number;
  readonly minor: number;
}

/** What the scope's ledger holds after one call, whether it answered or threw. */
async function spentBy(
  providers: readonly Provider[],
  model: string,
  how: 'generate' | 'stream',
): Promise<Spent> {
  const gateway = providerGateway({
    defaultModel: FIXTURE_MODEL,
    providers,
    retry: { attempts: 3, base: 0, max: 0, jitter: 'none' },
    breaker: 'off',
  });
  const request = { model, messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: LONG };
  return gateway.scope({}, async () => {
    try {
      if (how === 'generate') await gateway.generate(request);
      else for await (const _chunk of gateway.stream(request));
    } catch {
      // The ledger is what is asserted.
    }
    const report = await currentBudget()?.report();
    return { tokens: report?.requestTokens ?? -1, minor: report?.costExact.minor ?? -1 };
  });
}

describe('a generate() whose long answer was cut', () => {
  test('books what stream() books for the same bytes, on the Anthropic wire', async () => {
    const cut = () => [anthropic(() => sseResponse(ANTHROPIC_CUT))];
    const generated = await spentBy(cut(), FIXTURE_MODEL, 'generate');
    expect(generated.tokens).toBe(1_100);
    expect(generated.minor).toBeGreaterThan(0);
    expect(generated).toEqual(await spentBy(cut(), FIXTURE_MODEL, 'stream'));
  });

  test('and on the chat-completions wire', async () => {
    const delta = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'y'.repeat(40) } }] })}\n\n`;
    const generated = await spentBy([openai(delta)], OPENAI_MODEL, 'generate');
    // No usage frame arrived: `hi` estimates at one token, plus ten streamed.
    expect(generated.tokens).toBe(11);
    expect(generated).toEqual(await spentBy([openai(delta)], OPENAI_MODEL, 'stream'));
  });

  test('every attempt is counted: two overloaded mid-answer, then a whole one', async () => {
    const spent = await spentBy(
      [
        anthropic((attempt) =>
          sseResponse(attempt < 2 ? [...ANTHROPIC_CUT, OVERLOADED] : ANTHROPIC_WHOLE),
        ),
      ],
      FIXTURE_MODEL,
      'generate',
    );
    expect(spent.tokens).toBe(1_100 + 1_100 + 1_120);
  });

  test('a last attempt that was refused does not hide, or repeat, the one that was cut', async () => {
    const refused = () => new Response('{"error":{"message":"bad key"}}', { status: 401 });
    const spent = await spentBy(
      [
        anthropic((attempt) =>
          attempt === 0 ? sseResponse([...ANTHROPIC_CUT, OVERLOADED]) : refused(),
        ),
      ],
      FIXTURE_MODEL,
      'generate',
    );
    expect(spent.tokens).toBe(1_100);
  });

  test('refused before any answer: nothing was billed, nothing is booked', async () => {
    const spent = await spentBy(
      [anthropic(() => new Response('{"error":{"message":"bad key"}}', { status: 401 }))],
      FIXTURE_MODEL,
      'generate',
    );
    expect(spent).toEqual({ tokens: 0, minor: 0 });
  });
});
