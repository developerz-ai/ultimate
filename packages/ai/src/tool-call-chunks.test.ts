/**
 * When a stream hands a tool call over: after the whole turn was read and found to stand, on both
 * wires. The failure first: the call went out at the stop reason, and a connection lost before the
 * end marker then failed a turn whose call a consumer had already acted on.
 */

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import type { Provider, StreamChunk } from './provider';
import { anthropicProvider } from './provider';

useFixtureModels();

/**
 * How a turn's connection ends: after its end marker; `lost` before it, so the read fails as a cut
 * socket's does; or `closed` before it as if all were said, which a proxy does to a server that died.
 */
type Ending = 'whole' | 'lost' | 'closed';

/** The frames of either wire, a string sent as it is: `[DONE]` is no JSON. */
const sse = (frames: readonly (string | Record<string, unknown>)[], ending: Ending): Response => {
  const text = frames
    .map((one) =>
      typeof one === 'string'
        ? `data: ${one}\n\n`
        : `${'type' in one ? `event: ${String(one['type'])}\n` : ''}data: ${JSON.stringify(one)}\n\n`,
    )
    .join('');
  const sent = [new TextEncoder().encode(text)];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = sent.shift();
      if (next !== undefined) controller.enqueue(next);
      else if (ending === 'lost') controller.error(new TypeError('the socket was closed'));
      else controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
};

/** One turn that wrote text and one whole call, ended by `stop`. */
type Turn = (stop: string, ending: Ending) => { provider: Provider; model: string };

const anthropic: Turn = (stop, ending) => ({
  model: FIXTURE_MODEL,
  provider: anthropicProvider({
    models: [FIXTURE_MODEL],
    apiKey: 'k',
    fetch: () =>
      Promise.resolve(
        sse(
          [
            { type: 'message_start', message: { usage: { input_tokens: 10 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hm.' } },
            { type: 'content_block_stop', index: 0 },
            {
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'tool_use', id: 't1', name: 'send', input: {} },
            },
            { type: 'content_block_stop', index: 1 },
            { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 4 } },
            ...(ending === 'whole' ? [{ type: 'message_stop' }] : []),
          ],
          ending,
        ),
      ),
  }),
});

const call = { index: 0, id: 't1', function: { name: 'send', arguments: '{}' } };
const openai: Turn = (stop, ending) => ({
  model: FIXTURE_MODEL,
  provider: openAiProvider({
    name: 'chat',
    baseUrl: 'https://chat.test/v1',
    models: [FIXTURE_MODEL],
    apiKey: 'k',
    fetch: () =>
      Promise.resolve(
        sse(
          [
            { choices: [{ delta: { content: 'Hm.' } }] },
            { choices: [{ delta: { tool_calls: [call] } }] },
            // On this wire the reason is an end marker too: servers close right after it.
            ...(ending === 'closed' ? [] : [{ choices: [{ delta: {}, finish_reason: stop }] }]),
            ...(ending === 'whole' ? ['[DONE]'] : []),
          ],
          ending,
        ),
      ),
  }),
});

async function read({ provider, model }: ReturnType<Turn>) {
  const seen: StreamChunk[] = [];
  const drain = async () => {
    for await (const chunk of provider.stream({
      model,
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 100,
    })) {
      seen.push(chunk);
    }
  };
  const error = await drain().catch((thrown: unknown) => thrown);
  const done = seen.at(-1);
  return {
    seen: seen.map((chunk) => chunk.type),
    calls: done?.type === 'done' ? done.result.toolCalls.map((one) => one.name) : undefined,
    // A read the network cut is a bare `TypeError` here: the gateway is what names it.
    code: isUltimateError(error) ? error.code : error instanceof Error ? error.name : undefined,
  };
}

describe.each([
  ['anthropic', anthropic, { finished: 'tool_use', cut: 'max_tokens', refused: 'refusal' }],
  [
    'chat-completions',
    openai,
    { finished: 'tool_calls', cut: 'length', refused: 'content_filter' },
  ],
] as const)('%s', (_name, turn, stop) => {
  test('a turn that stands hands its call over, just before the result', async () => {
    expect(await read(turn(stop.finished, 'whole'))).toEqual({
      seen: ['text', 'tool-call', 'done'],
      calls: ['send'],
      code: undefined,
    });
  });

  test('a schema the call broke is refused, streamed and not, with no call handed over', async () => {
    const missed = turn('schema_enforcement_failed', 'whole');
    const refused = { code: 'X_AI_PROVIDER_UNEXPECTED', reason: 'schema_enforcement_failed' };
    expect(await read(missed)).toEqual({ seen: ['text'], calls: undefined, code: refused.code });
    const request = { messages: [{ role: 'user' as const, content: 'x' }], maxTokens: 100_000 };
    const error: unknown = await missed.provider
      .generate({ model: missed.model, ...request })
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: refused.code, meta: { reason: refused.reason } });
  });

  test('a stream lost before its end marker hands over none', async () => {
    expect(await read(turn(stop.finished, 'lost'))).toEqual({
      seen: ['text'],
      calls: undefined,
      code: 'TypeError',
    });
  });

  test('nor does one closed there without an error, which is refused as cut', async () => {
    expect(await read(turn(stop.finished, 'closed'))).toEqual({
      seen: ['text'],
      calls: undefined,
      code: 'X_AI_PROVIDER_UNAVAILABLE',
    });
  });

  test.each([stop.cut, stop.refused])(
    'nor one ended by %s; the result still lists it',
    async (end) => {
      expect(await read(turn(end, 'whole'))).toEqual({
        seen: ['text', 'done'],
        calls: ['send'],
        code: undefined,
      });
    },
  );
});
