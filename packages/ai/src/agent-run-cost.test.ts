/**
 * What a run cost, across its handles. The failure first: a handle held tokens alone, so a turn a
 * dearer `fallbackModels` model answered was priced again at the run's own, cheaper rate as soon as
 * the run was continued — and `costPerRun` admitted a turn the run could no longer pay for.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import type { Money } from '@ultimat3/money';
import { allow } from '@ultimat3/policy';
import { agent } from './agent';
import type { AgentCheckpoint, AgentTranscript } from './agent-continue';
import { transcriptOf } from './agent-continue';
import { ANSWER, INPUT, Input, Output, READ, readDoc } from './agent-continue-fixture';
import type { AgentRunUsage } from './agent-usage';
import { runTotal, spentIn } from './agent-usage';
import { AiProviderUnexpectedError } from './answer-errors';
import { billedCall } from './billed';
import { addMoney, exactCostOf } from './cost';
import { AiTransportError } from './errors';
import { providerGateway } from './gateway';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { definePrompt } from './prompt';
import type { GenerateResult, Provider, TokenUsage } from './provider';
import { runMeter } from './run-meter';
import { installAiGateway, resetAiRuntime } from './runtime';
import type { ScriptedTurn } from './scripted-provider';
import { scriptedProvider } from './scripted-provider';

useFixtureModels();
beforeEach(resetAiRuntime);

/** The run's own model, and the dearer one it falls over to. */
const CHEAP = 'claude-sonnet-5';
const DEAR = FIXTURE_MODEL;
const usage: TokenUsage = {
  inputTokens: 3_000,
  outputTokens: 300,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};
const ctx = () => ctxOf({ actor: userActor({ id: 'u-1' }) });

/** `down`: the cheap host refuses, so the dear one answers. */
function hosts(down: boolean, ...turns: readonly ScriptedTurn[]): void {
  resetAiRuntime();
  const scripted = scriptedProvider({ turns, usage });
  const serving = (name: string, model: string): Provider => ({
    name,
    models: [model],
    generate: (request) =>
      down && model === CHEAP
        ? Promise.reject(new AiTransportError({ provider: name, status: 529, detail: 'busy' }))
        : scripted.generate(request),
    stream: (request) => scripted.stream(request),
  });
  installAiGateway(
    providerGateway({
      providers: [serving('cheap', CHEAP), serving('dear', DEAR)],
      retry: { attempts: 1, base: 0, max: 0, jitter: 'none' },
      breaker: 'off',
    }),
  );
}

let seq = 0;
const declare = (
  extra: {
    costPerRun?: Money;
    fallback?: boolean;
    onCheckpoint?: (event: AgentCheckpoint) => void;
  } = {},
) => {
  seq += 1;
  return agent({
    input: Input,
    output: Output,
    prompt: definePrompt<{ topic: string }>({
      id: `run-cost-${seq}`,
      version: '1.0.0',
      template: 'Write about {{topic}}.',
    }),
    vars: ({ input }) => ({ topic: input.topic }),
    model: CHEAP,
    ...(extra.fallback === false ? {} : { fallbackModels: [DEAR] }),
    maxTokens: 100,
    tools: [readDoc],
    policy: allow(),
    ...(extra.costPerRun === undefined ? {} : { budget: { costPerRun: extra.costPerRun } }),
    ...(extra.onCheckpoint === undefined ? {} : { onCheckpoint: extra.onCheckpoint }),
  }).named(`runCost${seq}`);
};
const stored = (transcript: AgentTranscript): AgentTranscript =>
  JSON.parse(JSON.stringify(transcript)) as AgentTranscript;
const sent = { user: 'Go on.' };

describe('a turn a dearer fallback answered, after the run is continued', () => {
  /** In the test, not beside it: the fixture models are registered by a hook. */
  const both = () => addMoney(exactCostOf(DEAR, usage), exactCostOf(CHEAP, usage));

  test('from the handle a finished run left', async () => {
    const writer = declare();
    hosts(true, ANSWER);
    const first = await writer.run(INPUT, { ctx: ctx() });
    expect(first.usage.costExact).toEqual(exactCostOf(DEAR, usage));
    hosts(false, ANSWER);
    const transcript = stored(first.transcript);
    const second = await writer.continue(INPUT, { transcript, ...sent }, { ctx: ctx() });
    expect(second.usage.costExact).toEqual(both());
  });

  test('the other way round: what the run paid at its own rate is not made dearer', async () => {
    const seen: AgentRunUsage[] = [];
    const writer = declare({ onCheckpoint: ({ run }) => void seen.push(run) });
    hosts(false, ANSWER);
    const { transcript } = await writer.run(INPUT, { ctx: ctx() });
    expect(transcript.cost).toBeUndefined();
    hosts(true, READ, ANSWER);
    const handle = stored(transcript);
    const run = await writer.continue(INPUT, { transcript: handle, ...sent }, { ctx: ctx() });
    expect(seen.map((one) => one.costExact)).toEqual([both()]);
    expect(run.usage.costExact).toEqual(addMoney(both(), exactCostOf(DEAR, usage)));
  });

  test('from a checkpoint, and from the handle a failure left', async () => {
    const handles: AgentTranscript[] = [];
    const writer = declare({ onCheckpoint: ({ transcript }) => void handles.push(transcript) });
    hosts(true, READ);
    const error: unknown = await writer.run(INPUT, { ctx: ctx() }).then(
      () => expect.unreachable('the script had one turn'),
      (thrown: unknown) => thrown,
    );
    const left = transcriptOf(error) ?? expect.unreachable('no handle');
    for (const transcript of [handles[0] ?? expect.unreachable('no checkpoint'), left]) {
      hosts(false, ANSWER);
      const handle = stored(transcript);
      const run = await writer.continue(INPUT, { transcript: handle, ...sent }, { ctx: ctx() });
      expect(run.usage.costExact).toEqual(both());
    }
  });

  test('costPerRun counts it: the turn that no longer fits is refused before it is sent', async () => {
    // One dear turn is 2.25 cents; the same tokens at the cheap rate, 0.9.
    const writer = declare({ costPerRun: { minor: 2, currency: 'USD' } });
    hosts(true, ANSWER);
    const { transcript } = await writer.run(INPUT, { ctx: ctx() });
    hosts(false, ANSWER);
    const outcome: unknown = await writer
      .continue(INPUT, { transcript: stored(transcript), ...sent }, { ctx: ctx() })
      .catch((error: unknown) => error);
    expect(outcome).toMatchObject({ code: 'X_AI_BUDGET_EXCEEDED' });
  });
});

describe('a handle with no cost in it: every one 33.4 wrote, and every run on one model', () => {
  test('is written as before, accepted, and priced from its tokens as before', async () => {
    const writer = declare({ fallback: false });
    hosts(false, ANSWER);
    const first = await writer.run(INPUT, { ctx: ctx() });
    expect(Object.keys(first.transcript).sort()).toEqual(
      ['agent', 'messages', 'model', 'org', 'sig', 'tools', 'turns', 'usage', 'v'].sort(),
    );
    hosts(false, ANSWER);
    const transcript = stored(first.transcript);
    const second = await writer.continue(INPUT, { transcript, ...sent }, { ctx: ctx() });
    const twice = { ...usage, inputTokens: 6_000, outputTokens: 600 };
    expect(second.usage).toMatchObject({ usage: twice, costExact: exactCostOf(CHEAP, twice) });
  });

  test('a cost edited into one, or edited in one, is refused by its signature', async () => {
    const writer = declare();
    hosts(true, ANSWER);
    const { transcript } = await writer.run(INPUT, { ctx: ctx() });
    const edited = { ...stored(transcript), cost: { minor: 0, currency: 'USD' } };
    const outcome: unknown = await writer
      .continue(INPUT, { transcript: edited, ...sent }, { ctx: ctx() })
      .catch((error: unknown) => error);
    expect(outcome).toMatchObject({ code: 'X_AGENT_TRANSCRIPT_INVALID' });
  });
});

// A cost in another currency cannot be added; the tokens beside it can, and `tokensPerRun` counts
// them. Left out, the handle of a failed run said less than the failed call was billed.
test('a call underneath, billed in another currency, still has its tokens counted', () => {
  const below = { usage, cost: { minor: 5, currency: 'EUR' }, calls: 1, unsettled: 0 };
  const total = runTotal(CHEAP, undefined, { usage }, [below]);
  expect(total.usage).toEqual({ ...usage, inputTokens: 6_000, outputTokens: 600 });
  expect(total.costExact).toEqual(exactCostOf(CHEAP, usage));
  // And the handle says so: its tokens alone would price the other call at this run's rate.
  expect(spentIn(CHEAP, total).cost).toEqual(exactCostOf(CHEAP, usage));
});

describe('what a run went on past, added to its own', () => {
  /** A quarter of a cent, which every separate round-up turns into a whole one. */
  const quarter: Money = { minor: 250_000, currency: 'USD', scale: 8 };
  const small: TokenUsage = { ...usage, inputTokens: 1_250, outputTokens: 0 };
  const failed = (cost: Money) =>
    new AiProviderUnexpectedError({
      provider: 'p',
      model: CHEAP,
      reason: 'schema_enforcement_failed',
      billed: billedCall(small, cost),
    });
  const answered = (costExact: Money): GenerateResult => ({
    model: CHEAP,
    text: 'x',
    toolCalls: [],
    stopReason: 'end_turn',
    stopDetails: undefined,
    usage: small,
    cost: costExact,
    costExact,
  });

  test('two quarters of a cent are one cent, not two', async () => {
    expect(exactCostOf(CHEAP, small)).toEqual(quarter);
    const meter = runMeter();
    await meter.call(() => Promise.reject(failed(quarter))).catch(() => undefined);
    await meter.call(() => Promise.resolve(answered(quarter)));
    const total = runTotal(CHEAP, undefined, meter.total(), meter.below());
    expect(total.costExact).toEqual(addMoney(quarter, quarter));
    expect(total.cost).toEqual({ minor: 1, currency: 'USD' });
    expect(meter.billed()?.cost).toEqual(addMoney(quarter, quarter));
  });

  test('with no answer the bill is in the currency of the call that failed', async () => {
    const euros: Money = { minor: 25, currency: 'EUR' };
    const meter = runMeter();
    // A call nobody answered has no price: the zero that stands for it names no currency.
    await meter.call(() => Promise.reject(new TypeError('gone'))).catch(() => undefined);
    await meter.call(() => Promise.reject(failed(euros))).catch(() => undefined);
    expect(meter.billed()).toMatchObject({ cost: euros, calls: 1, unsettled: 1 });
  });

  test('a bill in another currency does not put out one in the run’s own', async () => {
    const meter = runMeter();
    await meter.within(() =>
      runMeter().call(() => Promise.resolve(answered({ minor: 5, currency: 'EUR' }))),
    );
    await meter.call(() => Promise.reject(failed(quarter))).catch(() => undefined);
    await meter.call(() => Promise.resolve(answered(quarter)));
    const total = runTotal(CHEAP, undefined, meter.total(), meter.below());
    expect(total.costExact).toEqual(addMoney(quarter, quarter));
    expect(total.usage.inputTokens).toBe(3 * small.inputTokens);
    expect(meter.billed()).toMatchObject({ cost: addMoney(quarter, quarter), calls: 3 });
  });
});
