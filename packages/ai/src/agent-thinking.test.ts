/**
 * The reasoning a turn came with goes back with it. A Messages API model writes `thinking` blocks
 * ahead of a tool call and needs them, unchanged, when the result comes back; the loop replayed the
 * text and the call alone, so every tool turn started from a model that had forgotten why it asked.
 * Driven through the real `agent()`, gateway and `anthropicProvider()` against an API that refuses a
 * block sent back after anything but what it was written after.
 */

import { describe, expect, test } from 'bun:test';
import type { AgentCompaction } from './agent-compact-def';
import type { Said, WireBlock } from './agent-thinking-fixture';
import {
  ANSWER,
  ctx,
  declare,
  INPUT,
  install,
  isSummary,
  messagesApi,
  OTHER,
  READ,
  THINKER,
  thinkingIn,
} from './agent-thinking-fixture';
import { anthropicProvider } from './anthropic-provider';
import { AiTransportError } from './errors';
import { useFixtureModels } from './model-fixture';
import type { Provider } from './provider';

useFixtureModels();

const types = (content: string | readonly WireBlock[] | undefined): readonly unknown[] =>
  typeof content === 'string' ? [content] : (content ?? []).map((block) => block['type']);

// Over 16,000 the provider streams the answer; under it, one JSON body. The same rule on both.
describe.each([
  ['blocking', 500],
  ['streamed', 20_000],
])('thinking between tool turns, %s', (_name, maxTokens) => {
  test('each block returns unchanged, ahead of its own call, on every later request', async () => {
    const api = messagesApi([
      [{ think: 'Read the table first.' }, READ],
      // The default display: no text, and the reasoning in the signature alone.
      [{ think: '' }, { redacted: true }, READ],
      [ANSWER],
    ]);
    install(api);
    const run = await declare({ maxTokens }).run(INPUT, { ctx: ctx() });

    expect(run.output).toEqual({ title: 'Tides' });
    expect(api.refused).toEqual([]);
    const last = api.sent[2]?.messages ?? [];
    expect(types(last[1]?.content)).toEqual(['thinking', 'tool_use']);
    expect(types(last[3]?.content)).toEqual(['thinking', 'redacted_thinking', 'tool_use']);
    expect(thinkingIn(api.sent[2])[0]).toEqual({
      type: 'thinking',
      thinking: 'Read the table first.',
      signature: expect.stringContaining(THINKER),
    });
    const call = last[1]?.content;
    expect(Array.isArray(call) && call[1]).toMatchObject({
      name: 'readDoc',
      input: { id: 'kb-1' },
    });
    // Nothing of it beside the blocks: the field the transcript keeps it in is not the wire's.
    for (const message of last) expect(Object.keys(message).sort()).toEqual(['content', 'role']);
  });

  test('a turn with text around its thinking keeps every block in the order it was said', async () => {
    const said: readonly Said[] = [
      { think: 'a' },
      { text: 'Looking at the table.' },
      { text: ' One moment.' },
      { think: 'b' },
      READ,
    ];
    const api = messagesApi([said, [{ think: 'c' }, ANSWER]]);
    install(api);
    await declare({ maxTokens })(INPUT, { ctx: ctx() });
    expect(api.refused).toEqual([]);
    expect(types(api.sent[1]?.messages[1]?.content)).toEqual([
      'thinking',
      'text',
      'text',
      'thinking',
      'tool_use',
    ]);
  });

  test('a turn that cannot be replayed whole goes back without its thinking, never in part', async () => {
    const unsigned: Said = { raw: { type: 'thinking', thinking: 'x', signature: '' } };
    const unknown: Said = { raw: { type: 'container_upload', file_id: 'f-1' } };
    for (const odd of [unsigned, unknown]) {
      const api = messagesApi([[{ think: 'a' }, odd, READ], [ANSWER]]);
      install(api);
      await declare({ maxTokens })(INPUT, { ctx: ctx() });
      expect(api.refused).toEqual([]);
      expect(types(api.sent[1]?.messages[1]?.content)).toEqual(['tool_use']);
    }
  });
});

describe('thinking and another model', () => {
  test("a fallback model is not sent the first model's thinking, and each gets its own back", async () => {
    const api = messagesApi([
      [{ think: 'a' }, READ],
      [{ think: 'b' }, READ],
      [{ think: 'c' }, READ],
      [ANSWER],
    ]);
    // Overloaded for the second turn alone: turn 2 is the fallback's, turn 3 the first model's again.
    const provider = anthropicProvider({ models: [THINKER], apiKey: 'k', fetch: api.fetch });
    const flaky: Provider = {
      name: 'flaky',
      models: [THINKER],
      generate: async (request) => {
        if (api.sent.length !== 1) return provider.generate(request);
        throw new AiTransportError({ provider: 'flaky', status: 529, detail: 'overloaded' });
      },
      stream: (request) => provider.stream(request),
    };
    install(api, { more: [flaky], models: [OTHER] });
    await declare({ fallbackModels: [OTHER] })(INPUT, { ctx: ctx() });
    expect(api.refused).toEqual([]);
    expect(api.sent.map((body) => body.model)).toEqual([THINKER, OTHER, THINKER, THINKER]);
    const seen = api.sent.map((body) => thinkingIn(body).map((block) => block['thinking']));
    expect(seen).toEqual([[], [], ['a'], ['a', 'c']]);
  });
});

describe('thinking and compaction', () => {
  test('the summary call reads it as sent, the kept turns drop it, and later turns keep theirs', async () => {
    const page = 'The tide table for the bay, hour by hour. '.repeat(40);
    const api = messagesApi([
      ...Array.from({ length: 7 }, (): readonly Said[] => [{ think: 'why' }, READ]),
      [{ think: 'done' }, ANSWER],
    ]);
    install(api, { contextWindow: 3_000 });
    const events: AgentCompaction[] = [];
    await declare({ page, compact: { keepTurns: 2 }, events })(INPUT, { ctx: ctx() });

    expect(events.some((event) => event.outcome === 'compacted')).toBe(true);
    expect(events.filter((event) => event.outcome === 'failed')).toEqual([]);
    // The API refuses a kept turn's block: the turns it was written after are gone.
    expect(api.refused).toEqual([]);
    const summary = api.sent.findIndex(isSummary);
    expect(thinkingIn(api.sent[summary]).length).toBeGreaterThan(0);
    const after = api.sent[summary + 1];
    expect(thinkingIn(after)).toEqual([]);
    expect(after?.messages.length).toBe(5);
    expect(thinkingIn(api.sent[summary + 2])).toHaveLength(1);
  });
});
