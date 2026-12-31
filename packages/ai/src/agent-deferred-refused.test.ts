/**
 * What a parked run refuses. The handle waits on named calls under its signature, so an answer to
 * another call, a missing one, a second one or an edited wait is refused before anything is loaded,
 * reserved or sent — never matched by position, never filled in.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import type { AgentTranscript } from './agent-continue';
import { sealTranscript } from './agent-continue';
import { ANSWER, ctx, INPUT, model, READ, resetRan } from './agent-continue-fixture';
import { waitingOn } from './agent-deferred';
import { ASK, declare, park, stored } from './agent-deferred-fixture';
import { Deferral, deferredResult } from './deferred-tool';
import { providerGateway } from './gateway';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import type { Provider } from './provider';
import { installAiGateway, resetAiRuntime } from './runtime';
import { scriptedProvider } from './scripted-provider';
import type { LlmToolResult } from './tools';
import { ZERO_USAGE } from './wire';

useFixtureModels();
beforeEach(resetRan);

const yes = (toolUseId: string): LlmToolResult => ({ toolUseId, content: 'Yes.' });

/** Park on two questions and a read, resume with what `with_` makes of the handle: the refusal. */
async function refused(
  resume: (handle: AgentTranscript) => object,
  as: ReturnType<typeof ctx> = ctx(),
): Promise<string> {
  const { seen } = model({ calls: [ASK, READ, ASK] }, ANSWER);
  const writer = declare();
  const parked = await park(writer);
  expect(parked.pending.map((call) => call.id)).toEqual(['call-1-1', 'call-1-3']);
  const outcome: unknown = await writer
    .continue(INPUT, resume(stored(parked.transcript)) as never, { ctx: as })
    .then(
      () => expect.unreachable('the resume was accepted'),
      (error: unknown) => error,
    );
  expect(outcome).toMatchObject({ code: 'X_AGENT_TRANSCRIPT_INVALID' });
  expect(seen).toHaveLength(1);
  return (outcome as { cause: string }).cause;
}

const BOTH = [yes('call-1-1'), yes('call-1-3')];

describe('the answers have to be the ones it waits for', () => {
  test.each([
    ['an id it never asked', [yes('call-1-1'), yes('call-9')], 'answers "call-9"'],
    ['the id of a call that ran', [...BOTH, yes('call-1-2')], 'answers "call-1-2"'],
    ['one of two', [yes('call-1-1')], 'answers 1 of the 2 calls'],
    ['none', [], 'answers 0 of the 2 calls'],
    ['one call twice', [yes('call-1-1'), yes('call-1-1')], 'answers one call twice'],
    [
      'a result with no text',
      [{ toolUseId: 'call-1-1' }, yes('call-1-3')],
      'not { toolUseId, content }',
    ],
    ['no list at all', 'yes', 'toolResults is not a list'],
    ['a list with a hole in it', new Array(2), 'not { toolUseId, content }'],
  ])('%s', async (_, toolResults, said) => {
    expect(await refused((transcript) => ({ transcript, toolResults }))).toContain(said);
  });

  test('a user turn alone does not talk past the wait', async () => {
    const cause = await refused((transcript) => ({ transcript, user: 'Never mind.' }));
    expect(cause).toContain('waits for the answer of tool call "call-1-1", "call-1-3"');
  });

  test('a blank user turn beside the answers is refused, as it is alone', async () => {
    const cause = await refused((transcript) => ({ transcript, toolResults: BOTH, user: ' ' }));
    expect(cause).toContain('the user turn is empty');
  });

  test('a finished run takes no tool results', async () => {
    model(ANSWER);
    const writer = declare();
    const run = await writer.run(INPUT, { ctx: ctx() });
    await expect(
      writer.continue(
        INPUT,
        { transcript: run.transcript, toolResults: [yes('call-1')] },
        { ctx: ctx() },
      ),
    ).rejects.toMatchObject({
      code: 'X_AGENT_TRANSCRIPT_INVALID',
      cause: expect.stringContaining('waits on no tool call'),
    });
  });
});

describe('the wait is under the signature', () => {
  test.each([
    ['dropped', (h: AgentTranscript) => ({ ...h, pending: undefined })],
    ['narrowed', (h: AgentTranscript) => ({ ...h, pending: ['call-1-1'] })],
    [
      'pointed at another call',
      (h: AgentTranscript) => ({ ...h, pending: ['call-1-1', 'call-1-2'] }),
    ],
  ])('%s', async (_, edit) => {
    const cause = await refused((handle) => ({ transcript: edit(handle), toolResults: BOTH }));
    expect(cause).toContain('signature does not match');
  });

  test('another tenant’s actor cannot answer it', async () => {
    const other = ctxOf({ actor: userActor({ id: 'u-2', orgId: 'org-2' }) });
    const cause = await refused((transcript) => ({ transcript, toolResults: BOTH }), other);
    expect(cause).toContain('another tenant');
  });

  // Signed by this process all the same: an older build's, or a bug's, is still screened by shape.
  test.each([
    ['waits on a call its last turn never made', ['call-1', 'call-2'], true],
    ['leaves a call open it does not wait on', ['call-1'], false],
  ])('a signed handle that %s is refused', async (_, pending, single) => {
    model(ANSWER);
    const writer = declare();
    const agent = (await writer.run(INPUT, { ctx: ctx() })).transcript.agent;
    const ask = (id: string) => ({
      type: 'tool_use' as const,
      id,
      name: 'askOwner',
      input: { question: 'Publish it?' },
    });
    const handle = sealTranscript(
      { agent, model: FIXTURE_MODEL, tools: ['readDoc', 'askOwner', 'respond'], org: null },
      {
        messages: [
          { role: 'user', content: 'Go.' },
          { role: 'assistant', content: single ? [ask('call-1')] : [ask('call-1'), ask('call-2')] },
        ],
        turns: 1,
        usage: ZERO_USAGE,
        pending,
      },
    );
    await expect(
      writer.continue(INPUT, { transcript: handle, toolResults: pending.map(yes) }, { ctx: ctx() }),
    ).rejects.toMatchObject({
      code: 'X_AGENT_TRANSCRIPT_INVALID',
      cause: expect.stringContaining('are not the ones its last turn left open'),
    });
  });
});

describe('waitingOn', () => {
  const call = (id: string) => ({ id, name: 'askOwner', input: {} });

  // Parked, its stored `respond` rejection already answered that id, so the handle was one the next
  // `.continue()` refuses: a wait nobody could ever end.
  test('nor a question that shares its id with an answer of the same turn', async () => {
    resetAiRuntime();
    const host = scriptedProvider({ turns: [{ calls: [ASK, ANSWER] }, ANSWER] });
    const sharing: Provider = {
      name: 'one-id',
      models: [FIXTURE_MODEL],
      generate: async (request) => {
        const result = await host.generate(request);
        return {
          ...result,
          toolCalls: result.toolCalls.map((call) => ({ ...call, id: 'call-x' })),
        };
      },
      stream: (request) => host.stream(request),
    };
    installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [sharing] }));
    const run = await declare().run(INPUT, { ctx: ctx() });
    expect(run.output).toEqual({ title: 'Tides' });
    expect(run.turns).toBe(2);
  });

  test('two calls an endpoint gave one id wait for nobody: an answer could not say which', () => {
    const calls = [call(''), call('')];
    expect(
      waitingOn(
        calls,
        calls.map((c) => deferredResult(c.id, new Deferral({}))),
        false,
      ),
    ).toEqual([]);
    expect(waitingOn([call('')], [deferredResult('', new Deferral({}))], false)).toHaveLength(1);
  });
});
