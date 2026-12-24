// The wire says when an answer is over — `[DONE]`, `message_stop` — and a proxy that keeps the
// upstream connection open after it must not hold `done` back until some idle timeout fails a
// complete, billed answer.

import { describe, expect, test } from 'bun:test';
import { FIXTURE_MODEL, FIXTURE_OPENAI_IDS, useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import type { StreamChunk } from './provider';
import { anthropicProvider } from './provider';
import { STREAM_EVENTS } from './provider-fixture';

useFixtureModels();

const MODEL = FIXTURE_OPENAI_IDS[0];

/** A body that delivers `text` and is then never closed; `cancelled` says the reader let it go. */
function heldOpen(text: string): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(body), cancelled: () => cancelled };
}

/** Turns of the event loop: the body is in memory, so a stream that ends at all ends in a few. */
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((next) => setTimeout(next, 0));
}

/** The last chunk, or `'held'` when the stream had not ended once everything sent was read. */
async function lastOf(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk | 'held'> {
  const drained = (async () => {
    let last: StreamChunk | undefined;
    for await (const chunk of stream) last = chunk;
    return last ?? expect.unreachable('the stream ended with no chunk');
  })();
  return Promise.race([drained, turns(200).then(() => 'held' as const)]);
}

describe('a finished answer on a connection that stays open', () => {
  test('[DONE] ends the stream, and the connection is let go', async () => {
    const frames = [
      { choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } },
    ];
    const text = `${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`;
    const { response, cancelled } = heldOpen(text);
    const provider = openAiProvider({ models: [MODEL], apiKey: 'k', fetch: async () => response });
    const last = await lastOf(
      provider.stream({ model: MODEL, messages: [{ role: 'user', content: 'x' }], maxTokens: 8 }),
    );
    expect(last).toMatchObject({
      type: 'done',
      result: { text: 'hi', usage: { inputTokens: 3, outputTokens: 1 } },
    });
    expect(cancelled()).toBe(true);
  });

  test('message_stop does the same on the Anthropic wire', async () => {
    const text = STREAM_EVENTS.map(
      (event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`,
    ).join('');
    const { response, cancelled } = heldOpen(text);
    const provider = anthropicProvider({
      models: [FIXTURE_MODEL],
      apiKey: 'k',
      fetch: async () => response,
    });
    const last = await lastOf(
      provider.stream({
        model: FIXTURE_MODEL,
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 8,
      }),
    );
    expect(last).toMatchObject({ type: 'done', result: { text: 'ship it' } });
    expect(cancelled()).toBe(true);
  });
});
