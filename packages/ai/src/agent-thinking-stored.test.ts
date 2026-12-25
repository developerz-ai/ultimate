/**
 * Thinking in a transcript an app stored. `.continue()` sends it back only while it is still valid:
 * the API refuses a block once the system prompt or the tools it was written under have changed, and
 * a transcript written before thinking was kept, or by a build that wrote it otherwise, still loads.
 */

import { describe, expect, test } from 'bun:test';
import type { AgentTranscript } from './agent-continue';
import {
  MAX_TRANSCRIPT_CHARS,
  screenTranscript,
  sealTranscript,
  transcriptOf,
} from './agent-continue';
import {
  ANSWER,
  ctx,
  declare,
  INPUT,
  install,
  messagesApi,
  READ,
  THINKER,
  thinkingIn,
} from './agent-thinking-fixture';
import { useFixtureModels } from './model-fixture';
import type { AiMessage } from './provider';
import { ZERO_USAGE } from './wire';

useFixtureModels();

/** What an app does with a handle: JSON into a column, JSON out of it. */
const stored = (transcript: AgentTranscript): AgentTranscript =>
  JSON.parse(JSON.stringify(transcript)) as AgentTranscript;
const user = 'A shorter title.';

describe('a stored transcript and its thinking', () => {
  test('continued under the same system and tools, every block goes back unchanged', async () => {
    const api = messagesApi([[{ think: 'a' }, READ], [{ think: 'b' }, ANSWER], [ANSWER]]);
    install(api);
    const writer = declare();
    const run = await writer.run(INPUT, { ctx: ctx() });
    await writer.continue(INPUT, { transcript: stored(run.transcript), user }, { ctx: ctx() });
    expect(api.refused).toEqual([]);
    expect(thinkingIn(api.sent[2]).map((block) => block['thinking'])).toEqual(['a', 'b']);
  });

  test('a failed run leaves its thinking on the handle too', async () => {
    // The second turn is cut off at its ceiling: the handle ends on the first turn's result.
    const api = messagesApi([[{ think: 'a' }, READ], [ANSWER]]);
    let calls = 0;
    install({
      ...api,
      fetch: async (url, init) => {
        const response = await api.fetch(url, init);
        calls += 1;
        if (calls !== 2) return response;
        return Response.json({ ...(await response.json()), stop_reason: 'max_tokens' });
      },
    });
    const writer = declare();
    const failed: unknown = await writer.run(INPUT, { ctx: ctx() }).catch((error) => error);
    const transcript = transcriptOf(failed) ?? expect.unreachable('the failure left no handle');
    await writer.continue(INPUT, { transcript: stored(transcript), user }, { ctx: ctx() });
    expect(api.refused).toEqual([]);
    expect(thinkingIn(api.sent[2])).toHaveLength(1);
  });

  test('a system() that says something else since leaves it out, and the run goes on', async () => {
    const api = messagesApi([
      [{ think: 'a' }, READ],
      [{ think: 'b' }, ANSWER],
      [{ think: 'c' }, READ],
      [ANSWER],
    ]);
    install(api);
    let today = '2026-12-24';
    const writer = declare({ today: () => today });
    const run = await writer.run(INPUT, { ctx: ctx() });
    today = '2026-12-25';
    const next = await writer.continue(
      INPUT,
      { transcript: stored(run.transcript), user },
      { ctx: ctx() },
    );
    expect(next.output).toEqual({ title: 'Tides' });
    expect(api.refused).toEqual([]);
    expect(thinkingIn(api.sent[2])).toEqual([]);
    // Thinking written under the new prompt is kept from there on.
    expect(thinkingIn(api.sent[3]).map((block) => block['thinking'])).toEqual(['c']);
  });

  test('a transcript with no thinking loads, and the turns after it keep theirs', async () => {
    const api = messagesApi([[READ], [ANSWER], [{ think: 'c' }, READ], [ANSWER]]);
    install(api);
    const writer = declare();
    const run = await writer.run(INPUT, { ctx: ctx() });
    expect(JSON.stringify(run.transcript)).not.toContain('thinking"');
    await writer.continue(INPUT, { transcript: stored(run.transcript), user }, { ctx: ctx() });
    expect(api.refused).toEqual([]);
    expect(thinkingIn(api.sent[3])).toHaveLength(1);
  });
});

describe('the handle itself', () => {
  const binding = { agent: 'a@1', model: THINKER, tools: ['readDoc'], org: null };
  const turnWith = (thinking: unknown): readonly AiMessage[] => [
    { role: 'user', content: 'Go.' },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
      thinking,
    } as AiMessage,
  ];
  const kept = (signature: string) => ({
    model: THINKER,
    under: 'u',
    blocks: [{ at: 0, block: { type: 'thinking', thinking: '', signature } }],
  });
  const reread = (messages: readonly AiMessage[]): readonly AiMessage[] =>
    screenTranscript(
      binding,
      stored(sealTranscript(binding, { messages, turns: 1, usage: ZERO_USAGE })),
    ).messages;

  test('comes back with the thinking it was sealed with', () => {
    expect(reread(turnWith(kept('sig')))).toEqual(turnWith(kept('sig')));
  });

  test('that thinking alone takes over the ceiling is written without it, and still continues', () => {
    const messages = reread(turnWith(kept('s'.repeat(MAX_TRANSCRIPT_CHARS))));
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
    });
  });

  test("another build's shape is left out whole, never read in part", () => {
    const good = kept('sig');
    const odd: readonly unknown[] = [
      'text',
      { ...good, model: undefined },
      { ...good, blocks: [] },
      { ...good, blocks: [{ at: 2, block: good.blocks[0]?.block }] },
      { ...good, blocks: [{ at: 0, block: { type: 'thinking', thinking: '' } }] },
      { ...good, blocks: [{ at: 0, block: { type: 'musing', text: 'x' } }] },
    ];
    for (const thinking of odd) {
      const [head, ...rest] = turnWith(thinking);
      const messages = reread([
        ...turnWith(good),
        { role: 'user', content: head?.content ?? '' },
        ...rest,
      ]);
      expect(messages.map((message) => message.thinking)).toEqual(Array(4).fill(undefined));
    }
  });
});
