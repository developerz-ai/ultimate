// `meteredRun`: one total across every `llm()` and `agent()` call a piece of work makes — summed
// once however deep the calls nest, still readable from the error when the work fails.

import { describe, expect, test } from 'bun:test';
import { ctxOf, isUltimateError, UltimateError, userActor } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { agent } from './agent';
import { AiProviderUnexpectedError } from './answer-errors';
import { billedCall, billedOf, writeTotal } from './billed';
import { exactCostOf } from './cost';
import { AiProviderUnavailableError } from './errors';
import { providerGateway } from './gateway';
import { declare, POST_ID, promptFor } from './llm-fixture';
import { generateOverModels } from './model-fallback';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { definePrompt } from './prompt';
import type { Provider, TokenUsage } from './provider';
import { meteredRun } from './run-meter';
import { installAiGateway, installedGateway, resetAiRuntime } from './runtime';
import type { ScriptedTurn } from './scripted-provider';
import { scriptedProvider } from './scripted-provider';
import { SCHEMA_MISS } from './wire';

useFixtureModels();

const USAGE: TokenUsage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};
const ANSWER = { summary: 'a post about caching', tags: ['cache'] };
const WRONG: ScriptedTurn = { answer: { wrong: 1 } };

function install(...turns: readonly ScriptedTurn[]) {
  resetAiRuntime();
  const provider = scriptedProvider({ turns, usage: USAGE });
  installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [provider] }));
  return provider;
}

/** A provider that throws the one `error` it was made with, or does what `generate` says. */
function throwing(
  error: unknown,
  generate: Provider['generate'] = () => Promise.reject(error),
): void {
  resetAiRuntime();
  const stream = () => expect.unreachable('nothing here streams');
  installAiGateway(
    providerGateway({
      defaultModel: FIXTURE_MODEL,
      providers: [{ name: 'p', models: [FIXTURE_MODEL], generate, stream }],
    }),
  );
}

/** One answer that missed its strict schema, billed. */
const missedSchema = () =>
  new AiProviderUnexpectedError({
    provider: 'p',
    model: FIXTURE_MODEL,
    reason: SCHEMA_MISS,
    billed: billedCall(USAGE, exactCostOf(FIXTURE_MODEL, USAGE)),
  });

const failure = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => expect.unreachable('the run answered'),
    (thrown: unknown) => thrown,
  );

const ctx = () => ctxOf({ actor: userActor({ id: 'u-1' }) });

const writer = (summarize: ReturnType<typeof declare>) =>
  agent({
    input: t.object({ topic: t.string }),
    output: t.object({ title: t.string }),
    prompt: definePrompt<{ topic: string }>({
      id: `metered-agent-${crypto.randomUUID()}`,
      version: '1.0.0',
      template: 'Write about {{topic}}.',
    }),
    vars: ({ input }) => ({ topic: input.topic }),
    // The agent's tool is itself an `llm()`: a call two levels below the metered run.
    tools: [
      {
        name: 'summarize',
        description: 'Summarise the post',
        mcp: { expose: true },
        run: ({ actor }) => summarize({ postId: POST_ID }, { ctx: ctxOf({ actor }) }),
      },
    ],
    policy: allow(),
  }).named(`meteredWriter${crypto.randomUUID().slice(0, 8)}`);

describe('meteredRun', () => {
  test('two llm() calls and an agent() whose tool calls a third sum once', async () => {
    install(
      { answer: ANSWER },
      { answer: ANSWER },
      { call: 'summarize' },
      { answer: ANSWER },
      { answer: { title: 'Tides' } },
    );
    const summarize = declare(promptFor());
    const write = writer(summarize);

    const { value, billed } = await meteredRun(async () => {
      await summarize({ postId: POST_ID }, { ctx: ctx() });
      await summarize({ postId: POST_ID }, { ctx: ctx() });
      return write({ topic: 'tides' }, { ctx: ctx() });
    });

    expect(value).toEqual({ title: 'Tides' });
    // Five provider calls, each counted exactly once: two direct, two agent turns, one in its tool.
    expect(billed?.calls).toBe(5);
    expect(billed?.unsettled).toBe(0);
    expect(billed?.usage).toEqual({
      inputTokens: 5_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    // Summed exact, never five round-ups: the price of the summed usage.
    expect(billed?.cost).toEqual(
      exactCostOf(FIXTURE_MODEL, { ...USAGE, inputTokens: 5_000, outputTokens: 1_000 }),
    );
  });

  test('a failing call still carries the whole total on the error it throws', async () => {
    // One good answer, then an answer that fails its schema twice: X_LLM_OUTPUT_INVALID.
    install({ answer: ANSWER }, { answer: { wrong: 1 } }, { answer: { wrong: 2 } });
    const summarize = declare(promptFor());

    const error = await meteredRun(async () => {
      await summarize({ postId: POST_ID }, { ctx: ctx() });
      return summarize({ postId: POST_ID }, { ctx: ctx() });
    }).then(
      () => expect.unreachable('the second call fails its schema twice'),
      (thrown: unknown) => thrown,
    );

    expect(isUltimateError(error) ? error.code : error).toBe('X_LLM_OUTPUT_INVALID');
    expect(billedOf(error)?.calls).toBe(3);
    expect(billedOf(error)?.usage.inputTokens).toBe(3_000);
  });

  // A call that never reported usage (transport failure, abort, deadline) is UNSETTLED: counted,
  // never priced. The script running out is one such failure: no answer, no usage.
  test('an unsettled call caught inside the work still reaches the total', async () => {
    install({ answer: ANSWER });
    const summarize = declare(promptFor());

    const { billed } = await meteredRun(async () => {
      await summarize({ postId: POST_ID }, { ctx: ctx() });
      await summarize({ postId: POST_ID }, { ctx: ctx() }).catch(() => undefined);
    });

    expect({ calls: billed?.calls, unsettled: billed?.unsettled }).toEqual({
      calls: 1,
      unsettled: 1,
    });
  });

  test('an unsettled failure beside settled siblings is on the error the work throws', async () => {
    install({ answer: ANSWER }, { answer: ANSWER });
    const summarize = declare(promptFor());

    const error = await meteredRun(async () => {
      await summarize({ postId: POST_ID }, { ctx: ctx() });
      await summarize({ postId: POST_ID }, { ctx: ctx() });
      return summarize({ postId: POST_ID }, { ctx: ctx() });
    }).then(
      () => expect.unreachable('the third call has no turn left'),
      (thrown: unknown) => thrown,
    );

    expect(isUltimateError(error) ? error.code : error).toBe('X_AI_SCRIPT_EXHAUSTED');
    expect({ calls: billedOf(error)?.calls, unsettled: billedOf(error)?.unsettled }).toEqual({
      calls: 2,
      unsettled: 1,
    });
  });

  // A test double throws one error it made once. Each call was billed all the same.
  test('one error object thrown by two billed calls is two calls', async () => {
    throwing(missedSchema());
    const error = await failure(declare(promptFor())({ postId: POST_ID }, { ctx: ctx() }));
    expect(billedOf(error)).toMatchObject({ calls: 2, unsettled: 0 });
    expect(billedOf(error)?.usage.inputTokens).toBe(2 * USAGE.inputTokens);
  });

  // A failed run writes its total on the error it throws. The next run read it as the bill of one call.
  test('and thrown again in the next run, it carries that run alone', async () => {
    throwing(missedSchema());
    const summarize = declare(promptFor());
    const once = { calls: 2, unsettled: 0, usage: { inputTokens: 2 * USAGE.inputTokens } };
    for (const _run of [1, 2, 3]) {
      const error = await failure(summarize({ postId: POST_ID }, { ctx: ctx() }));
      expect(billedOf(error)).toMatchObject(once);
    }
    // Beneath a metered run as well: each total is its own, and theirs is the sum.
    const { billed } = await meteredRun(async () => {
      for (const _run of [1, 2]) {
        const error = await failure(summarize({ postId: POST_ID }, { ctx: ctx() }));
        expect(billedOf(error)).toMatchObject(once);
      }
    });
    expect(billed).toMatchObject({ calls: 4, unsettled: 0 });
    expect(billed?.cost).toEqual(
      exactCostOf(FIXTURE_MODEL, { ...USAGE, inputTokens: 4_000, outputTokens: 800 }),
    );
  });

  test('the budget of the next run is charged for its own calls alone', async () => {
    throwing(missedSchema());
    const gateway = installedGateway() ?? expect.unreachable('no gateway was installed');
    const summarize = declare(promptFor());
    const spent = () =>
      gateway.scope({}, async () => {
        await failure(summarize({ postId: POST_ID }, { ctx: ctx() }));
        return gateway.spent();
      });
    expect(await spent()).toEqual(await spent());
  });

  // One abort reason ends every call that hears it, so two runs throw the same object.
  test('an error with no bill of its own does not bring the first run into the second', async () => {
    const stopped = new UltimateError({
      code: 'X_ABORTED',
      cause: 'the process is stopping',
      fix: 'x jobs list --json',
    });
    const wrong = scriptedProvider({ turns: [WRONG, WRONG], usage: USAGE });
    let sent = 0;
    throwing(stopped, (request) => {
      sent += 1;
      return sent % 2 === 1 ? wrong.generate(request) : Promise.reject(stopped);
    });
    const summarize = declare(promptFor());
    for (const _run of [1, 2]) {
      const error = await failure(summarize({ postId: POST_ID }, { ctx: ctx() }));
      expect(error).toBe(stopped);
      expect(billedOf(error)).toMatchObject({ calls: 1, unsettled: 1 });
      expect(billedOf(error)?.usage.inputTokens).toBe(USAGE.inputTokens);
    }
  });

  test('nor into one that ends before its first call', async () => {
    const stopped = new UltimateError({
      code: 'X_ABORTED',
      cause: 'the process is stopping',
      fix: 'x jobs list --json',
      meta: { by: 'deploy' },
    });
    const wrong = scriptedProvider({ turns: [WRONG], usage: USAGE });
    let sent = 0;
    throwing(stopped, (request) => {
      sent += 1;
      return sent === 1 ? wrong.generate(request) : Promise.reject(stopped);
    });
    const summarize = declare(promptFor());
    expect(billedOf(await failure(summarize({ postId: POST_ID }, { ctx: ctx() })))).toBeDefined();

    // The work heard the same reason while it still loaded what it would have asked about.
    const error = await failure(meteredRun(() => Promise.reject(stopped)));
    expect(error).toBe(stopped);
    expect(billedOf(error)).toBeUndefined();
    expect(stopped.meta).toEqual({ by: 'deploy' });
    expect(sent).toBe(2);
    // And the next one that does call says what it was billed, on the same object.
    expect(billedOf(await failure(summarize({ postId: POST_ID }, { ctx: ctx() })))).toMatchObject({
      calls: 0,
      unsettled: 1,
    });
  });

  test('nor into what the next run says of a model it fell over from', async () => {
    const down = new AiProviderUnavailableError({
      model: FIXTURE_MODEL,
      attempts: ['p: 503'],
      fallback: 'unavailable',
    });
    writeTotal(down, { ...billedCall(USAGE, exactCostOf(FIXTURE_MODEL, USAGE)), unsettled: 1 });
    expect(billedOf(down)).toMatchObject({ calls: 1, unsettled: 1 });
    const provider = scriptedProvider({ turns: [{ answer: ANSWER }], usage: USAGE });
    const { fallbacks } = await generateOverModels([FIXTURE_MODEL, 'another'], (_model, index) =>
      index === 0
        ? Promise.reject(down)
        : provider.generate({ model: FIXTURE_MODEL, messages: [], maxTokens: 100 }),
    );
    expect(fallbacks).toEqual([
      { model: FIXTURE_MODEL, reason: 'unavailable', cause: expect.any(String) },
    ]);
  });

  test('work that starts no model call is billed nothing, not zero', async () => {
    const { value, billed } = await meteredRun(() => 42);
    expect(value).toBe(42);
    expect(billed).toBeUndefined();
  });
});
