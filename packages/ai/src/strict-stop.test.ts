/**
 * How a strict tool call ends when it does not finish. Read 2026-12-29:
 * platform.claude.com/docs/en/agents-and-tools/tool-use/strict-tool-use ("Streaming strict tool
 * calls") and structured-outputs/troubleshooting (`schema_enforcement_failed`).
 *
 * Every tool this package sends asks for `strict`, so both are the ordinary shape of a cut `llm()`
 * answer. The failures first: a block left OPEN by `max_tokens` read as a cut connection, so a
 * truncation was reported as the provider being unavailable — the one code a job retries — and
 * bought again on every attempt; and the stop reason that says "the answer broke its schema" read as `max_tokens`, whose fix doubles a ceiling
 * that was never reached.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import {
  classifyThrown,
  ctxOf,
  isUltimateError,
  registerErrorRetry,
  userActor,
} from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { agent } from './agent';
import { billedOf } from './billed';
import { exactCostOf } from './cost';
import { AI_ERROR_RETRY } from './errors-retry';
import { providerGateway } from './gateway';
import { inProcessTool } from './in-process-tool';
import { llm } from './llm';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { definePrompt } from './prompt';
import { anthropicProvider } from './provider';
import { sseResponse } from './provider-fixture';
import { meteredRun } from './run-meter';
import { installAiGateway, installedGateway, resetAiRuntime } from './runtime';
import { ZERO_USAGE } from './wire';

useFixtureModels();

const MISS = 'schema_enforcement_failed';
const usage = { input_tokens: 100, output_tokens: 40 };
interface Reply {
  /** The tool the turn calls. `respond` unless said. */
  readonly tool?: string;
  /** The `respond` call's arguments; absent, the turn made no call. */
  readonly args?: string;
  /** `false` leaves the block open, as a strict call that never matched is. */
  readonly closed?: boolean;
  readonly stop: string;
}

const streamedReply = ({ tool = 'respond', args, closed = true, stop }: Reply): Response =>
  sseResponse([
    { type: 'message_start', message: { usage: { input_tokens: usage.input_tokens } } },
    ...(args === undefined
      ? []
      : [
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 't1', name: tool, input: {} },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: args },
          },
          ...(closed ? [{ type: 'content_block_stop', index: 0 }] : []),
        ]),
    {
      type: 'message_delta',
      delta: { stop_reason: stop },
      usage: { output_tokens: usage.output_tokens },
    },
    { type: 'message_stop' },
  ]);

const plainReply = ({ tool = 'respond', args, closed = true, stop }: Reply): Response =>
  Response.json({
    type: 'message',
    role: 'assistant',
    content:
      args === undefined || !closed
        ? []
        : [{ type: 'tool_use', id: 't1', name: tool, input: JSON.parse(args) }],
    stop_reason: stop,
    usage,
  });

/** Call N gets `replies[N-1]`, on whichever transport the request asked for. */
function install(...replies: readonly Reply[]): { calls: () => number; bodies: string[] } {
  const bodies: string[] = [];
  resetAiRuntime();
  const provider = anthropicProvider({
    apiKey: 'k',
    models: [FIXTURE_MODEL],
    fetch: (_url, init) => {
      const body = String(init?.body);
      bodies.push(body);
      const reply = replies[bodies.length - 1] ?? expect.unreachable('one call too many');
      const streaming = (JSON.parse(body) as { stream: boolean }).stream;
      return Promise.resolve(streaming ? streamedReply(reply) : plainReply(reply));
    },
  });
  installAiGateway(
    providerGateway({
      defaultModel: FIXTURE_MODEL,
      providers: [provider],
      sleep: () => Promise.resolve(),
    }),
  );
  return { calls: () => bodies.length, bodies };
}

const ctx = ctxOf({ actor: userActor({ id: 'u-1' }) });
let seq = 0;
const prompt = () => {
  seq += 1;
  return definePrompt<{ topic: string }>({
    id: `strict-stop-${seq}`,
    version: '1.0.0',
    template: 'Write about {{topic}}.',
  });
};
const declared = (maxTokens: number) =>
  llm({
    input: t.object({ topic: t.string }),
    output: t.object({ title: t.string }),
    prompt: prompt(),
    vars: ({ input }) => ({ topic: input.topic }),
    maxTokens,
    policy: allow(),
  }).named(`strictStop${seq}`);
const failure = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => expect.unreachable('it answered'),
    (error: unknown) => error,
  );
/** The streaming transport runs above 16k; below it the same answer is one JSON body. */
const TRANSPORTS = [
  ['streamed', 32_000],
  ['plain', 1_000],
] as const;

beforeEach(resetAiRuntime);

describe('a strict call cut off with its block still open', () => {
  test('max_tokens is X_LLM_TRUNCATED, bought once', async () => {
    const api = install({ args: '{"tit', closed: false, stop: 'max_tokens' });
    const error = await failure(declared(32_000)({ topic: 'x' }, { ctx }));
    expect(error).toMatchObject({ code: 'X_LLM_TRUNCATED' });
    expect(api.calls()).toBe(1);
    expect(billedOf(error)).toMatchObject({ calls: 1, usage: { outputTokens: 40 } });
  });

  test('the context window is named as the window: a higher maxTokens would not help', async () => {
    install({ args: '{"tit', closed: false, stop: 'model_context_window_exceeded' });
    const error = await failure(declared(32_000)({ topic: 'x' }, { ctx }));
    expect(error).toMatchObject({
      code: 'X_LLM_TRUNCATED',
      cause: expect.stringContaining("outgrew the model's context window"),
      fix: expect.not.stringContaining('maxTokens'),
    });
  });

  test('a refusal is the refusal', async () => {
    const api = install({ args: '{"tit', closed: false, stop: 'refusal' });
    const error = await failure(declared(32_000)({ topic: 'x' }, { ctx }));
    expect(error).toMatchObject({ code: 'X_LLM_REFUSED' });
    expect(api.calls()).toBe(1);
  });

  test('a finished turn with an open block is still a cut stream', async () => {
    install({ args: '{"tit', closed: false, stop: 'tool_use' });
    const error = await failure(declared(32_000)({ topic: 'x' }, { ctx }));
    expect(error).toMatchObject({ code: 'X_AI_PROVIDER_UNAVAILABLE' });
  });
});

describe('schema_enforcement_failed', () => {
  test.each(TRANSPORTS)(
    '%s: the same request is sent once more, and both are billed',
    async (_, max) => {
      const api = install(
        { args: '{"tit', closed: false, stop: MISS },
        { args: '{"title":"Tides"}', stop: 'tool_use' },
      );
      const { value, billed } = await meteredRun(() => declared(max)({ topic: 'x' }, { ctx }));
      expect(value).toEqual({ title: 'Tides' });
      // Byte for byte: the discarded answer is not in the conversation, and there is no repair turn.
      expect(api.bodies[1]).toBe(api.bodies[0] ?? '');
      expect(billed).toMatchObject({ calls: 2, unsettled: 0, usage: { outputTokens: 80 } });
    },
  );

  test.each(TRANSPORTS)(
    '%s: twice is a coded failure that blames the schema, not the ceiling',
    async (_, max) => {
      const miss = { args: '{"title":"T"}', stop: MISS };
      const api = install(miss, miss);
      const error = await failure(declared(max)({ topic: 'x' }, { ctx }));
      expect(error).toMatchObject({ code: 'X_AI_PROVIDER_UNEXPECTED', meta: { reason: MISS } });
      registerErrorRetry(AI_ERROR_RETRY);
      expect(classifyThrown(error)).toBe('terminal');
      expect(isUltimateError(error) ? `${error.cause} ${error.fix}` : '').not.toContain(
        'maxTokens',
      );
      expect(api.calls()).toBe(2);
      expect(billedOf(error)).toMatchObject({ calls: 2 });
    },
  );

  test('a stream hands over no call of a turn it then discards, and the calls of one it keeps', async () => {
    const drain = async (stop: string) => {
      install({ tool: 'send', args: '{}', stop });
      const seen: string[] = [];
      const run = async () => {
        for await (const chunk of installedGateway()?.stream({
          model: FIXTURE_MODEL,
          messages: [{ role: 'user', content: 'x' }],
          maxTokens: 100,
        }) ?? expect.unreachable('no gateway')) {
          seen.push(chunk.type);
        }
      };
      const error = await run().catch((thrown: unknown) => thrown);
      return { seen, code: isUltimateError(error) ? error.code : undefined };
    };
    expect(await drain(MISS)).toEqual({ seen: [], code: 'X_AI_PROVIDER_UNEXPECTED' });
    expect(await drain('tool_use')).toEqual({ seen: ['tool-call', 'done'], code: undefined });
  });

  test('an agent runs none of the discarded turn’s tools, and spends no turn on it', async () => {
    let sent = 0;
    const api = install(
      { tool: 'send', args: '{}', stop: MISS },
      { args: '{"title":"Tides"}', stop: 'tool_use' },
    );
    const writer = agent({
      input: t.object({ topic: t.string }),
      output: t.object({ title: t.string }),
      prompt: prompt(),
      vars: ({ input }) => ({ topic: input.topic }),
      tools: [
        inProcessTool({
          name: 'send',
          description: 'Send it.',
          input: t.object({}),
          execute: () => {
            sent += 1;
          },
        }),
      ],
      maxTurns: 1,
      policy: allow(),
    }).named(`strictAgent${seq}`);
    const run = await writer.run({ topic: 'x' }, { ctx });
    expect(run.output).toEqual({ title: 'Tides' });
    expect(run.turns).toBe(1);
    expect(run.usage.usage.outputTokens).toBe(80);
    // Exactly the two calls: the discarded one's bill was rounded up to a whole cent.
    expect(run.usage.costExact).toEqual(
      exactCostOf(FIXTURE_MODEL, { ...ZERO_USAGE, inputTokens: 200, outputTokens: 80 }),
    );
    expect([api.calls(), sent]).toEqual([2, 0]);
  });
});
