/**
 * The unit an app reads a bill in. `cost.minor` is stored as cents, so a bill that starts to carry a
 * `scale` is a figure a million times too large, with nothing red. Every `cost` below without a
 * `scale` had none in 33.4.2, and every one with a `scale` had that one: measured by running these
 * calls on that release. The amounts are exact sums of quarter cents, rounded up once.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import type { Money } from '@ultimat3/money';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { AgentTurn } from './agent';
import { agent } from './agent';
import { billedOf } from './billed';
import { providerGateway } from './gateway';
import { inProcessTool } from './in-process-tool';
import { llm } from './llm';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { definePrompt } from './prompt';
import type { Provider } from './provider';
import { anthropicProvider } from './provider';
import { sseResponse } from './provider-fixture';
import { meteredRun } from './run-meter';
import { installAiGateway, installedGateway, resetAiRuntime } from './runtime';

useFixtureModels();
beforeEach(resetAiRuntime);
afterEach(resetAiRuntime);

/** The model a chain falls over to, at two fifths of the price: 500 tokens are a tenth of a cent. */
const CHEAP = 'claude-sonnet-5';
const cents = (minor: number): Money => ({ minor, currency: 'USD' });
const exactly = (minor: number): Money => ({ minor, currency: 'USD', scale: 8 });

type Reply = readonly [tool: string, args: string, stop: string] | 'overloaded';
const ANSWER: Reply = ['respond', '{"title":"Tides"}', 'tool_use'];
const WRONG: Reply = ['respond', '{"no":1}', 'tool_use'];
const BROKEN: Reply = ['respond', '{"title":', 'tool_use'];
const MISSED: Reply = ['respond', '{"title":"Tides"}', 'schema_enforcement_failed'];
const TOOL: Reply = ['sub', '{}', 'tool_use'];

let ids = 0;
/** Every reply reads 500 tokens and writes none: exactly 0.25 cents. */
function respond(reply: Reply): Response {
  if (reply === 'overloaded') return Response.json({ error: { type: 'x' } }, { status: 529 });
  const [name, partial_json, stop_reason] = reply;
  ids += 1;
  const content_block = { type: 'tool_use', id: `t${ids}`, name, input: {} };
  return sseResponse([
    { type: 'message_start', message: { usage: { input_tokens: 500 } } },
    { type: 'content_block_start', index: 0, content_block },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 0 } },
    { type: 'message_stop' },
  ]);
}

function install(replies: readonly Reply[]): Provider {
  const left = [...replies];
  const provider = anthropicProvider({
    apiKey: 'k',
    models: [FIXTURE_MODEL, CHEAP],
    fetch: () => Promise.resolve(respond(left.shift() ?? expect.unreachable('one call too many'))),
  });
  installAiGateway(
    providerGateway({
      defaultModel: FIXTURE_MODEL,
      providers: [provider],
      retry: { attempts: 1, base: 0, max: 0, jitter: 'none' },
      breaker: 'off',
    }),
  );
  return provider;
}

const ctx = () => ctxOf({ actor: userActor({ id: 'u-1' }) });
const Input = t.object({});
const Output = t.object({ title: t.string });
/** Above the ceiling a provider streams at, so every reply is read off the same frames. */
const maxTokens = 100_000;
const shared = () => {
  ids += 1;
  return {
    input: Input,
    output: Output,
    prompt: definePrompt({ id: `billed-unit-${ids}`, version: '1.0.0', template: 'Go.' }),
    vars: () => ({}),
    policy: allow(),
    maxTokens,
  };
};
const ask = (fallbackModels: readonly string[] = []) =>
  llm({ ...shared(), fallbackModels }).named(`billedUnit${ids}`)({}, { ctx: ctx() });
const run = (onTurn: (turn: AgentTurn) => void = () => {}) => {
  const sub = inProcessTool({
    name: 'sub',
    description: 'Ask another model.',
    input: Input,
    execute: () => ask(),
  });
  return agent({ ...shared(), tools: [sub], onTurn }).named(`billedUnit${ids}`)({}, { ctx: ctx() });
};
const request = { model: FIXTURE_MODEL, messages: [{ role: 'user', content: 'x' }], maxTokens };

/** The bill on what `work` threw, whole: a key an app never saw would show up here. */
const billOf = (work: Promise<unknown>) =>
  work.then(
    () => expect.unreachable('it answered'),
    (error: unknown) => billedOf(error),
  );
const bill = (cost: Money, calls: number) => ({
  usage: expect.objectContaining({ inputTokens: 500 * calls, outputTokens: 0 }),
  cost,
  calls,
  unsettled: 0,
});

describe('a run whose own calls are the whole bill: cents, rounded up once', () => {
  test.each<[string, Reply[], Money]>([
    ['one call, broken arguments', [BROKEN], cents(1)],
    ['two quarter cents, the second broken', [WRONG, BROKEN], cents(1)],
    ['two answers of the wrong shape', [WRONG, WRONG], cents(1)],
    ['a schema missed twice', [MISSED, MISSED], cents(1)],
    ['four misses and answers on the way to one failure', [MISSED, WRONG, MISSED, WRONG], cents(1)],
  ])('llm(): %s', async (_, replies, cost) => {
    install(replies);
    expect(await billOf(ask())).toEqual(bill(cost, replies.length));
  });

  // The nested call gave no answer, only a refusal, whose bill is in cents.
  test('agent(): a call beneath it that broke as well', async () => {
    install([TOOL, BROKEN, BROKEN]);
    expect(await billOf(run())).toEqual(bill(cents(1), 3));
  });
});

describe('a run with an answer from beneath it: exact, with its scale', () => {
  test('a tool that asked another model', async () => {
    install([TOOL, ANSWER, BROKEN]);
    expect(await billOf(run())).toEqual(bill(exactly(750_000), 3));
  });

  test('a tool whose model missed its schema twice', async () => {
    install([TOOL, MISSED, MISSED, BROKEN]);
    expect(await billOf(run())).toEqual(bill(exactly(1_000_000), 4));
  });

  test('a fallback that answered before the call broke', async () => {
    install(['overloaded', WRONG, 'overloaded', BROKEN]);
    const { cost } = (await billOf(ask([CHEAP]))) ?? expect.unreachable('no bill');
    expect(cost.scale).toBe(8);
  });

  test('meteredRun(): on the value and on the throw; one refusal alone is cents', async () => {
    install([ANSWER, ANSWER, ANSWER, BROKEN, BROKEN]);
    const { billed } = await meteredRun(() => Promise.all([ask(), ask()]));
    expect(billed).toEqual(bill(exactly(500_000), 2));
    expect(await billOf(meteredRun(async () => [await ask(), await ask()]))).toEqual(
      bill(exactly(500_000), 2),
    );
    expect(await billOf(meteredRun(() => ask()))).toEqual(bill(cents(1), 1));
  });
});

describe('a provider or the gateway called directly: cents', () => {
  test.each([
    ['broken arguments', BROKEN],
    ['a missed schema', MISSED],
  ] as const)('%s', async (_, reply) => {
    const provider = install([reply, reply]);
    expect(await billOf(provider.generate(request as never))).toEqual(bill(cents(1), 1));
    const gateway = installedGateway() ?? expect.unreachable('no gateway');
    expect(await billOf(gateway.generate(request as never))).toEqual(bill(cents(1), 1));
  });
});

test('a run’s running total keeps both: `cost` in cents, `costExact` with its scale', async () => {
  install([TOOL, ANSWER, ANSWER]);
  const totals: { cost: Money; costExact: Money }[] = [];
  await run(({ run: { cost, costExact } }) => void totals.push({ cost, costExact }));
  expect(totals).toEqual([
    { cost: cents(1), costExact: exactly(250_000) },
    { cost: cents(1), costExact: exactly(750_000) },
  ]);
});
