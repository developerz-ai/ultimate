/**
 * A parked run meeting the rest of the loop: the thinking a provider wants back unedited beside the
 * call being answered, a compaction between the park and the answer, an eval (whose double answers
 * where production would wait), and the agent's own streamed route.
 */

import { describe, expect, test } from 'bun:test';
import { toRoute } from '@ultimat3/action';
import { userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { INPUT as TOPIC, ctx as writerCtx } from './agent-continue-fixture';
import { parkedOf } from './agent-deferred';
import { ASK, askOwner, declare as declareWriter, stored } from './agent-deferred-fixture';
import {
  ANSWER,
  ctx,
  declare,
  INPUT,
  install,
  messagesApi,
  READ,
  thinkingIn,
} from './agent-thinking-fixture';
import { providerGateway } from './gateway';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { installAiGateway, resetAiRuntime, withEvalScope } from './runtime';
import { scriptedProvider } from './scripted-provider';

useFixtureModels();

const scripted = (...turns: Parameters<typeof scriptedProvider>[0]['turns']) =>
  providerGateway({ defaultModel: FIXTURE_MODEL, providers: [scriptedProvider({ turns })] });

const parkedBy = async (run: Promise<unknown>) =>
  parkedOf(await run.catch((error: unknown) => error)) ?? expect.unreachable('it did not park');

describe('resuming a parked run', () => {
  test('the thinking beside the open call goes back unedited, parallel results or not', async () => {
    const api = messagesApi([[{ think: 'a' }, READ, ASK], [{ think: 'b' }, ASK], [ANSWER]]);
    install(api);
    const writer = declare({ tools: [askOwner] });
    const first = await parkedBy(writer.run(INPUT, { ctx: ctx() }));
    const answer = (parked: typeof first) => ({
      transcript: stored(parked.transcript),
      toolResults: parked.pending.map((call) => ({ toolUseId: call.id, content: 'Yes.' })),
    });
    const second = await parkedBy(writer.continue(INPUT, answer(first), { ctx: ctx() }));
    const done = await writer.continue(INPUT, answer(second), { ctx: ctx() });
    expect(done.output).toEqual({ title: 'Tides' });
    // The double refuses a block that was edited, moved or lost a neighbour, as the API does.
    expect(api.refused).toEqual([]);
    expect(thinkingIn(api.sent[2]).map((block) => block['thinking'])).toEqual(['a', 'b']);
  });

  test('a transcript compacted while it waited still answers its call', async () => {
    const page = 'tide '.repeat(1_500);
    const api = messagesApi([[READ], [READ], [READ], [ASK], [ANSWER]]);
    install(api, { contextWindow: 3_000 });
    const events: { outcome: string }[] = [];
    const writer = declare({
      tools: [askOwner],
      page,
      compact: { at: 0.8, keepTurns: 1 },
      events: events as never,
    });
    const parked = await parkedBy(writer.run(INPUT, { ctx: ctx() }));
    expect(events.map((event) => event.outcome)).toContain('compacted');
    expect(parked.transcript.compacted).toBeGreaterThan(0);
    const [call] = parked.pending;
    const done = await writer.continue(
      INPUT,
      {
        transcript: stored(parked.transcript),
        toolResults: [{ toolUseId: call?.id ?? '', content: 'Yes.' }],
      },
      { ctx: ctx() },
    );
    expect(done.output).toEqual({ title: 'Tides' });
  });
});

describe('around a deferred tool', () => {
  test('an eval answers it from its double and goes on: nothing waits in CI', async () => {
    const calls: { name: string; input: Readonly<Record<string, unknown>> }[] = [];
    const gateway = scripted(ASK, { answer: { title: 'Tides' } });
    const run = await withEvalScope(
      { eval: 'writer', gateway, tools: { askOwner: () => 'Yes.' }, calls },
      () => declareWriter().run(TOPIC, { ctx: writerCtx() }),
    );
    expect(run.output).toEqual({ title: 'Tides' });
    expect(calls).toEqual([{ name: 'askOwner', input: ASK.input }]);
  });

  test('its route streams the call and no result, then ends as the coded refusal', async () => {
    resetAiRuntime();
    installAiGateway(scripted({ calls: [{ call: 'readDoc' }, ASK] }));
    const route = toRoute(declareWriter());
    const response = await httpServer({
      routes: [route],
      config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
      hooks: { authenticate: () => userActor({ id: 'u1' }) },
    }).fetch(
      new Request(`http://dev.test${route.path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://dev.test',
          accept: 'text/event-stream',
        },
        body: JSON.stringify(TOPIC),
      }),
    );
    const body = await response.text();
    expect(body.match(/"type":"tool_call"/g)).toHaveLength(2);
    expect(body.match(/"type":"tool_result"/g)).toHaveLength(1);
    expect(body).toContain('X_AGENT_PARKED');
    // What the model asked is the app's to store, never the client's to read off an error.
    expect(body).not.toContain('Publish it?');
  });
});
