/**
 * A tool whose answer comes from outside the run. The failure first: an agent that needed a person
 * had to END with a made-up "park" answer, and the decision came back as a user turn — text the
 * model reads as an instruction, tied to no call. `inProcessTool({ defer: true })` ends the run on
 * the open call, and `.continue({ transcript, toolResults })` answers that call.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { stringField, userActor } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { AgentCheckpoint } from './agent-continue';
import { transcriptOf } from './agent-continue';
import { ANSWER, ctx, INPUT, model, READ, ran, resetRan, USAGE } from './agent-continue-fixture';
import { parkedOf } from './agent-deferred';
import { ASK, askOwner, declare, park, stored } from './agent-deferred-fixture';
import { billedOf } from './billed';
import { AI_ERROR_RETRY } from './errors-retry';
import { inProcessTool } from './in-process-tool';
import { useFixtureModels } from './model-fixture';
import type { AiMessage } from './provider';
import { configureAi } from './runtime';
import { runLlmToolCall } from './tools';

useFixtureModels();
beforeEach(resetRan);

const thrown = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => expect.unreachable('it answered'),
    (error: unknown) => error,
  );
const resultsIn = (message: AiMessage | undefined) =>
  typeof message?.content === 'string' || message === undefined
    ? []
    : message.content.flatMap((b) =>
        b.type === 'tool_result' ? [[b.tool_use_id, b.content]] : [],
      );

describe('a deferred call parks the run', () => {
  test('one provider call, a signed handle, and the call it waits on', async () => {
    const { seen } = model(ASK);
    const writer = declare();
    const error = await thrown(writer.run(INPUT, { ctx: ctx() }));

    expect(stringField(error, 'code')).toBe('X_AGENT_PARKED');
    const parked = parkedOf(error) ?? expect.unreachable('no park on the error');
    expect(parked.pending).toEqual([
      { id: 'call-1', name: 'askOwner', input: { question: 'Publish it?' } },
    ]);
    expect(parked.transcript.pending).toEqual(['call-1']);
    expect(parked.transcript.turns).toBe(1);
    expect(seen).toHaveLength(1);
    expect(billedOf(error)).toMatchObject({ calls: 1, unsettled: 0 });
    // A job must not start the run over: that asks the person twice and buys every turn again.
    expect(AI_ERROR_RETRY.X_AGENT_PARKED).toBe('terminal');
  });

  // What `execute` would have been given: a person approves what the schema read, default
  // and all, and never sees a key it dropped.
  test('the call carries the arguments its `input` parsed; the handle, what the model wrote', async () => {
    const { seen } = model({ call: 'approve', input: { count: 2, admin: true } }, ANSWER);
    const approve = inProcessTool({
      name: 'approve',
      description: 'Ask for approval.',
      input: t.object({ count: t.number, note: t.string.default('none') }),
      defer: true,
    });
    const events: AgentCheckpoint[] = [];
    const writer = declare({
      tools: [approve],
      onCheckpoint: (event) => {
        events.push(structuredClone(event));
        // The hook's own copy: what it does to the call is not on the error either.
        for (const call of event.pending ?? []) Reflect.set(call.input, 'count', 99);
      },
    });
    const { pending, transcript } = await park(writer);
    const parsed = { id: 'call-1', name: 'approve', input: { count: 2, note: 'none' } };
    expect(pending).toEqual([parsed]);
    expect(events.map((event) => event.pending)).toEqual([[parsed]]);
    const asked = JSON.stringify(transcript.messages[1]);
    expect(asked).toContain('"input":{"count":2,"admin":true}');
    const toolResults = [{ toolUseId: 'call-1', content: 'Yes.' }];
    await writer.continue(INPUT, { transcript: stored(transcript), toolResults }, { ctx: ctx() });
    expect(JSON.stringify(seen[1]?.messages[1])).toBe(asked);
  });

  // A schema may make of the arguments what neither a copy nor a stored row holds. The turn is paid
  // for by then, so that ends in a park too, with `pending` as the JSON the app stores.
  test.each([
    [
      'a URL, a date and a function',
      { link: new URL('https://a.test/x'), at: new Date(0), ask: () => 'x' },
      { link: 'https://a.test/x', at: '1970-01-01T00:00:00.000Z' },
    ],
    ['a bigint, which JSON cannot write', { count: 2n }, { count: 2 }],
    ['no object', 'two', { count: 2 }],
  ])('a schema that parses to %s parks as any other', async (_, value, input) => {
    const Count = t.object({ count: t.number });
    const parsing = { ...Count['~standard'], validate: () => ({ value }) };
    const approve = inProcessTool({
      name: 'approve',
      description: 'Ask for approval.',
      input: { ...Count, '~standard': parsing },
      defer: true,
    });
    for (const hooked of [false, true]) {
      model({ call: 'approve', input: { count: 2 } });
      const events: AgentCheckpoint[] = [];
      const onCheckpoint = (event: AgentCheckpoint) => void events.push(event);
      const { pending } = await park(
        declare({ tools: [approve], ...(hooked ? { onCheckpoint } : {}) }),
      );
      expect(pending).toStrictEqual([{ id: 'call-1', name: 'approve', input }]);
      expect(events.map((event) => event.pending)).toEqual(hooked ? [pending] : []);
    }
  });

  test('the answer goes back as that call’s result, behind the same bytes', async () => {
    const { seen } = model(READ, ASK, ANSWER);
    const writer = declare();
    const parked = await park(writer);

    const done = await writer.continue(
      INPUT,
      {
        transcript: stored(parked.transcript),
        toolResults: [{ toolUseId: 'call-2', content: 'Yes, publish.' }],
      },
      { ctx: ctx() },
    );

    expect(done.output).toEqual({ title: 'Tides' });
    expect(done.turns).toBe(3);
    expect(done.usage.usage.inputTokens).toBe(3 * USAGE.inputTokens);
    expect(done.transcript.pending).toBeUndefined();
    expect(ran).toBe(1);
    const [, asked, resumed] = seen;
    const prefix = asked?.messages ?? [];
    const sent = resumed?.messages ?? [];
    // What a provider's prompt cache keys on: every message up to the turn that asked.
    expect(JSON.stringify(sent.slice(0, prefix.length))).toBe(JSON.stringify(prefix));
    expect(JSON.stringify(resumed?.system)).toBe(JSON.stringify(asked?.system));
    expect(sent.slice(prefix.length)).toEqual([
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'call-2',
            name: 'askOwner',
            input: { question: 'Publish it?' },
          },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-2', content: 'Yes, publish.' }],
      },
    ]);
  });

  test('beside parallel calls: those run once, and every call is answered in its own order', async () => {
    const { seen } = model({ calls: [READ, ASK, READ] }, ANSWER);
    const writer = declare();
    const parked = await park(writer);
    expect(ran).toBe(2);
    expect(parked.pending.map((call) => call.id)).toEqual(['call-1-2']);

    await writer.continue(
      INPUT,
      {
        transcript: stored(parked.transcript),
        toolResults: [{ toolUseId: 'call-1-2', content: 'Yes.' }],
        user: 'Keep it short.',
      },
      { ctx: ctx() },
    );
    expect(ran).toBe(2);
    const last = seen[1]?.messages.at(-1);
    expect(resultsIn(last)).toEqual([
      ['call-1-1', '"page 1"'],
      ['call-1-2', 'Yes.'],
      ['call-1-3', '"page 2"'],
    ]);
    expect(last?.content.at(-1)).toEqual({ type: 'text', text: 'Keep it short.' });
  });

  test('beside an early answer: that `respond` is still answered as not taken', async () => {
    const { seen } = model({ calls: [ANSWER, ASK] }, ANSWER);
    const writer = declare();
    const parked = await park(writer);
    await writer.continue(
      INPUT,
      {
        transcript: stored(parked.transcript),
        toolResults: [{ toolUseId: 'call-1-2', content: 'Yes.' }],
      },
      { ctx: ctx() },
    );
    const last = resultsIn(seen[1]?.messages.at(-1));
    expect(last.map(([id]) => id)).toEqual(['call-1-2', 'call-1-1']);
    expect(last[1]?.[1]).toContain('written before their results existed');
  });

  test('a run can park again, and each park waits on its own call', async () => {
    model(ASK, ASK, ANSWER);
    const writer = declare();
    const first = await park(writer);
    const second = parkedOf(
      await thrown(
        writer.continue(
          INPUT,
          {
            transcript: first.transcript,
            toolResults: [{ toolUseId: 'call-1', content: 'Ask again tomorrow.' }],
          },
          { ctx: ctx() },
        ),
      ),
    );
    expect(second?.pending.map((call) => call.id)).toEqual(['call-2']);
    const done = await writer.continue(
      INPUT,
      {
        transcript: second?.transcript ?? expect.unreachable('no second park'),
        toolResults: [{ toolUseId: 'call-2', content: 'No.', isError: true }],
      },
      { ctx: ctx() },
    );
    expect(done.turns).toBe(3);
  });
});

describe('what a deferred call never does', () => {
  test('arguments its schema refuses are answered at once, and nobody is asked', async () => {
    const { seen } = model({ call: 'askOwner', input: { question: 7 } }, ANSWER);
    const run = await declare().run(INPUT, { ctx: ctx() });
    expect(run.output).toEqual({ title: 'Tides' });
    expect(resultsIn(seen[1]?.messages.at(-1))[0]?.[1]).toContain('X_INPUT_INVALID');
  });

  test('on the last turn the run ends at its ceiling: no turn is left to read an answer', async () => {
    model(ASK);
    const error = await thrown(declare({ maxTurns: 1 }).run(INPUT, { ctx: ctx() }));
    expect(stringField(error, 'code')).toBe('X_AGENT_MAX_TURNS');
    expect(parkedOf(error)).toBeUndefined();
    expect(transcriptOf(error)?.pending).toBeUndefined();
  });

  test('outside an agent the call is answered as unanswered, never as a value', async () => {
    const call = { id: 'c1', name: 'askOwner', input: { question: 'Publish it?' } };
    const result = await runLlmToolCall([askOwner], call, userActor({ id: 'u-1' }));
    expect(result).toMatchObject({ toolUseId: 'c1', isError: true });
    expect(result.content).toStartWith('Not answered:');
  });

  test('a declaration with both an execute and defer: true is refused', () => {
    const both = {
      name: 'askOwner',
      description: 'Ask.',
      input: t.object({}),
      defer: true,
      execute: () => 'never',
    } as const;
    expect(() => inProcessTool(both)).toThrow('declares both defer: true and an execute');
  });
});

describe('a plain call keeps no handle', () => {
  test('the error says so, and onCheckpoint is where the handle goes', async () => {
    const events: AgentCheckpoint[] = [];
    model({ calls: [READ, ASK] }, ANSWER);
    const writer = declare({ onCheckpoint: (event) => void events.push(event) });
    const error = await thrown(writer(INPUT, { ctx: ctx() }));
    expect(stringField(error, 'code')).toBe('X_AGENT_PARKED');
    expect(parkedOf(error)).toBeUndefined();
    expect(stringField(error, 'fix')).toStartWith('agent.run(input, { ctx })');

    const [event] = events;
    expect(event?.pending?.map((call) => call.id)).toEqual(['call-1-2']);
    const done = await writer.continue(
      INPUT,
      {
        transcript: event?.transcript ?? expect.unreachable('no checkpoint'),
        toolResults: [{ toolUseId: 'call-1-2', content: 'Yes.' }],
      },
      { ctx: ctx() },
    );
    expect(done.output).toEqual({ title: 'Tides' });
    expect(ran).toBe(1);
  });
});

describe('the answer is a tool result like any other', () => {
  test('redacted, cut to maxToolResultChars and flagged', async () => {
    const { seen } = model(ASK, ANSWER);
    configureAi({ redact: (text) => text.replaceAll('555-0100', '[phone]') });
    const writer = declare({ maxToolResultChars: 20 });
    const parked = await park(writer);
    await writer.continue(
      INPUT,
      {
        transcript: parked.transcript,
        toolResults: [
          { toolUseId: 'call-1', content: 'No. Call 555-0100 to discuss it first.', isError: true },
        ],
      },
      { ctx: ctx() },
    );
    const [block] = seen[1]?.messages.at(-1)?.content ?? [];
    expect(block).toMatchObject({ type: 'tool_result', is_error: true });
    const content = resultsIn(seen[1]?.messages.at(-1))[0]?.[1] ?? '';
    expect(content).toStartWith('No. Call [phone] to');
    expect(content).toContain('[truncated:');
    expect(content).not.toContain('555-0100');
  });

  test('a resume whose provider call fails keeps the answers, so nobody is asked twice', async () => {
    model(ASK);
    const writer = declare();
    const parked = await park(writer);
    // No turn scripted: the provider refuses the resumed call.
    model();
    const failed = await thrown(
      writer.continue(
        INPUT,
        {
          transcript: parked.transcript,
          toolResults: [{ toolUseId: 'call-1', content: 'Yes.' }],
        },
        { ctx: ctx() },
      ),
    );
    const handle = transcriptOf(failed) ?? expect.unreachable('the failure left no handle');
    expect(handle.pending).toBeUndefined();
    expect(resultsIn(handle.messages.at(-1))).toEqual([['call-1', 'Yes.']]);
    model(ANSWER);
    const done = await writer.continue(
      INPUT,
      { transcript: stored(handle), user: 'Go on.' },
      { ctx: ctx() },
    );
    expect(done.output).toEqual({ title: 'Tides' });
  });
});
