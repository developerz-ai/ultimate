// The thinking a turn came with, at its edges: what counts as replayable, what the estimate charges
// for it, and that no wire but the Messages API's ever carries it. The loop's half is
// `agent-thinking.test.ts`.

import { describe, expect, test } from 'bun:test';
import { useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import type { AiMessage, GenerateRequest } from './provider';
import { estimateInputTokens } from './provider';
import { thinkingScope, thinkingTurn } from './thinking-blocks';
import { MessageStream } from './wire';

useFixtureModels();

const scope = () => ({ model: 'claude-opus-5', under: 'u' });
const signed = { type: 'thinking', thinking: '', signature: 's'.repeat(400) } as const;
const text = { type: 'text', text: 'Done.' } as const;

describe('thinkingTurn', () => {
  test('nothing to keep, and nothing but thinking, are both no turn of their own', () => {
    expect(thinkingTurn([text], scope)).toBeUndefined();
    expect(thinkingTurn([signed], scope)).toBeUndefined();
    expect(thinkingTurn(['text', signed, text], scope)).toBeUndefined();
  });

  test('a blank text block is never sent back; the API refuses one', () => {
    const turn = thinkingTurn([signed, { type: 'text', text: ' \n' }, text], scope);
    expect(turn?.content).toEqual([text]);
  });
});

test('the scope ignores where the cache marks are, and nothing else', () => {
  const body = { model: 'm', system: [text], tools: [{ name: 'a' }] };
  const mark = { cache_control: { type: 'ephemeral' } };
  expect(thinkingScope({ ...body, system: [{ ...text, ...mark }] })).toEqual(thinkingScope(body));
  expect(thinkingScope({ ...body, tools: [{ name: 'b' }] })).not.toEqual(thinkingScope(body));
  expect(thinkingScope({ ...body, system: 'Done.' })).not.toEqual(thinkingScope(body));
  // A mark sits on the tool. The same name in its schema is an argument the model was offered.
  const offers = (properties: object) => ({
    ...body,
    tools: [{ name: 'a', input_schema: { type: 'object', properties } }],
  });
  expect(thinkingScope(offers({ cache_control: { type: 'string' } }))).not.toEqual(
    thinkingScope(offers({})),
  );
});

describe('a request carrying thinking', () => {
  const answer = thinkingTurn([signed, text], scope) as AiMessage;
  const request = (message: AiMessage, model = 'claude-opus-5'): GenerateRequest => ({
    model,
    messages: [{ role: 'user', content: 'Go.' }, message, { role: 'user', content: 'On.' }],
    maxTokens: 100,
  });

  test('is estimated with it for the model that wrote it, and without it for another', () => {
    const bare = request({ role: 'assistant', content: answer.content });
    expect(estimateInputTokens(request(answer)) - estimateInputTokens(bare)).toBe(100);
    expect(estimateInputTokens(request(answer, 'claude-sonnet-5'))).toBe(estimateInputTokens(bare));
  });

  test('is a chat-completions request with no trace of it', async () => {
    let body = '';
    const provider = openAiProvider({
      models: ['claude-opus-5'],
      apiKey: 'k',
      fetch: async (_url, init) => {
        body = String(init?.body);
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      },
    });
    await provider.generate(request(answer));
    expect(body).toContain('Done.');
    expect(body).not.toContain('thinking');
    expect(body).not.toContain(signed.signature);
  });
});

test('a stream whose frames name no block lists none: a list with a hole is not the answer', () => {
  const message = new MessageStream();
  const push = (payload: Record<string, unknown>) =>
    message.push({ event: String(payload['type']), data: JSON.stringify(payload) });
  push({ type: 'content_block_start', index: 0, content_block: { ...signed } });
  expect(message.content()).toEqual([signed]);
  push({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done.' } });
  expect(message.state().text).toBe('Done.');
  expect(message.content()).toBeUndefined();
});
