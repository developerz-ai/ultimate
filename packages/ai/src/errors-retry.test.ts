// May a client run this model call again? The classification every ai code carries into `--json`,
// asserted on the RENDERED document — and the one code that is BOTH, decided at its throw site.

import { beforeEach, describe, expect, test } from 'bun:test';
import type { ErrorRetry } from '@ultimat3/core';
import { breaker, classifyThrown, declaredErrorRetry, registerErrorRetry } from '@ultimat3/core';
import { AgentDeadlineError, AgentToolLoopError } from './agent-errors';
import { AiProviderUnexpectedError, LlmTruncatedError } from './answer-errors';
import { AI_ERROR_CODES } from './error-codes';
import {
  AiBudgetExceededError,
  AiKeyMissingError,
  AiProviderUnavailableError,
  AiTransportError,
} from './errors';
import { AI_ERROR_RETRY } from './errors-retry';
import { providerGateway } from './gateway';
import { FIXTURE_ANTHROPIC_IDS, FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import type { GenerateResult, Provider, StreamChunk } from './provider';
import { ZERO_USAGE } from './wire';

// The framework registers no model: this suite registers the rows it names (`model-fixture.ts`).
useFixtureModels();

/**
 * Sampled at MODULE SCOPE, before any hook: "does importing this package classify its codes" is a
 * question a `beforeEach` that re-registers would answer for a module that registers nothing.
 */
const atImport = new Map<string, ErrorRetry | undefined>(
  AI_ERROR_CODES.map((code) => [code, declaredErrorRetry(code)]),
);

beforeEach(() => {
  // Another file's `resetErrorRetry` cannot leave this suite reading an empty registry.
  registerErrorRetry(AI_ERROR_RETRY);
});

const rendered = (error: unknown): unknown =>
  (JSON.parse(JSON.stringify(error)) as { retry?: unknown }).retry;

describe('a provider that could not answer is retryable', () => {
  test('a 503 from the provider renders retryable, where it rendered terminal', () => {
    expect(rendered(new AiTransportError({ provider: 'down', status: 503, detail: 'oh' }))).toBe(
      'retryable',
    );
  });

  test('retryable, not retry-after, when the host named no wait', () => {
    // `statedDelayMs` and `@ultimat3/http`'s `retryAfterOf` read ONE spelling —
    // `meta.retryAfterSeconds`. Without a `Retry-After` header there is none to read, and
    // `retry-after` would name a time nobody supplied (`gateway-retry-after.test.ts` owns the rest).
    const rateLimited = new AiTransportError({ provider: 'p', status: 429, detail: 'slow down' });
    expect(rendered(rateLimited)).toBe('retryable');
    expect(rateLimited.meta?.['retryAfterSeconds']).toBeUndefined();
  });

  test('every candidate failing collects into one retryable refusal', () => {
    expect(
      rendered(new AiProviderUnavailableError({ model: 'm', attempts: ['down#1: 503'] })),
    ).toBe('retryable');
  });
});

// The same code is raised for "every provider I tried was down" and for "nothing I am configured
// with serves this model". The first is a moment, the second is an edit to app.config.ts, and a
// worker that retries the second burns its whole policy proving the config is still wrong.
describe('the same code is terminal where the throw site knows better', () => {
  test('no configured provider serves the model is terminal, per instance', () => {
    const unserved = new AiProviderUnavailableError({
      model: 'm',
      attempts: ['anthropic: does not serve m'],
      unserved: true,
    });
    expect(rendered(unserved)).toBe('terminal');
  });

  test('the gateway raises the terminal one when no provider serves the model', async () => {
    const gateway = providerGateway({ providers: [] });
    let thrown: unknown;
    try {
      await gateway.generate({ messages: [{ role: 'user', content: 'x' }], maxTokens: 8 });
    } catch (error) {
      thrown = error;
    }
    expect(rendered(thrown)).toBe('terminal');
  });

  test('the gateway raises the retryable one when a provider served it and failed', async () => {
    const down: Provider = {
      name: 'down',
      models: FIXTURE_ANTHROPIC_IDS,
      generate: (): Promise<GenerateResult> =>
        Promise.reject(new AiTransportError({ provider: 'down', status: 503, detail: 'oh' })),
      // biome-ignore lint/correctness/useYield: unused by this test
      async *stream(): AsyncIterable<StreamChunk> {
        throw new AiTransportError({ provider: 'down', status: 503, detail: 'oh' });
      },
    };
    const gateway = providerGateway({
      providers: [down],
      retry: { attempts: 1, base: 0, max: 0, jitter: 'none' },
      sleep: async () => undefined,
    });
    let thrown: unknown;
    try {
      await gateway.generate({ model: FIXTURE_MODEL, messages: [], maxTokens: 8 });
    } catch (error) {
      thrown = error;
    }
    expect(rendered(thrown)).toBe('retryable');
  });
});

describe('the permanent codes stay terminal', () => {
  test('a missing key, an exceeded budget and a truncated answer all fail the same way twice', () => {
    expect(rendered(new AiKeyMissingError({ provider: 'a', envVar: 'A_KEY' }))).toBe('terminal');
    expect(
      rendered(new AiBudgetExceededError({ scope: 'org', requested: 10, remaining: 1, limit: 10 })),
    ).toBe('terminal');
    expect(rendered(new LlmTruncatedError({ prompt: 'p', maxTokens: 100 }))).toBe('terminal');
  });
});

describe('the table', () => {
  test('one retryable code, the transport one; and eleven deterministic stops registered terminal', () => {
    expect(Object.keys(AI_ERROR_RETRY)).toEqual([
      'X_AI_PROVIDER_UNAVAILABLE',
      'X_AGENT_TOOL_LOOP',
      'X_AGENT_DEADLINE',
      'X_LLM_TRUNCATED',
      'X_LLM_OUTPUT_INVALID',
      'X_LLM_TOOL_ARGUMENTS_INVALID',
      'X_AGENT_TRANSCRIPT_INVALID',
      'X_AGENT_TOOL_UNDECLARED',
      'X_AGENT_CONTEXT_EXHAUSTED',
      'X_AI_CONTEXT_OVERFLOW',
      'X_AGENT_PARKED',
      'X_AI_PROVIDER_UNEXPECTED',
    ]);
    expect(AI_ERROR_RETRY.X_AI_PROVIDER_UNAVAILABLE).toBe('retryable');
  });

  // The turn was already sent twice: a job that starts over buys the whole run to reach it again.
  test('a schema missed twice ends the job; a finish reason nobody knows leaves it its attempts', () => {
    const ended = (reason: string) =>
      new AiProviderUnexpectedError({
        provider: 'p',
        model: 'm',
        reason,
        billed: { usage: ZERO_USAGE, cost: { minor: 0, currency: 'USD' }, calls: 1, unsettled: 0 },
      });
    expect(classifyThrown(ended('schema_enforcement_failed'))).toBe('terminal');
    expect(classifyThrown(ended('blocked_by_policy'))).toBe('retryable');
    // Neither says the provider is down: a breaker that counted them would shut out one that is up.
    const gate = breaker({ name: 'ai.p', failures: 5, cooldownMs: 1_000 });
    for (const reason of ['schema_enforcement_failed', 'blocked_by_policy']) {
      expect(gate.judge(ended(reason))).toBe('success');
    }
  });

  test('a looped or deadlined run is never re-run by a job: terminal on attempt one', () => {
    // Unclassified, a job with `attempts: 3` bought the same repeating run three times.
    const stops = [
      new AgentToolLoopError({ agent: 'a@1', repeats: 3, cycle: 1, tools: ['status'] }),
      new AgentDeadlineError({ agent: 'a@1', deadlineMs: 30 }),
    ];
    for (const error of stops) {
      expect(classifyThrown(error), error.code).toBe('terminal');
      expect(rendered(error)).toBe('terminal');
    }
  });

  test('nothing ELSE is registered as terminal, and that is the decision, not an oversight', () => {
    // `@ultimat3/jobs` dead-letters a REGISTERED `terminal` on attempt 1, where an unclassified
    // code keeps the job's own attempt count. That is probably right for `X_LLM_REFUSED` and
    // `X_AI_BUDGET_EXCEEDED` and it is a change to how every app's jobs fail, so it is somebody's
    // deliberate decision — and this test is what makes adding one a decision.
    // The two agent stops are that decision made (2026-10): re-running a run that repeats itself,
    // or one that outlived its declared deadline, buys the same run again at full price.
    const classified: readonly string[] = Object.keys(AI_ERROR_RETRY);
    for (const code of AI_ERROR_CODES) {
      if (classified.includes(code)) continue;
      expect(atImport.get(code), code).toBeUndefined();
    }
  });

  test('IMPORTING the package registers every entry — a table nobody registers classifies nothing', () => {
    for (const [code, retry] of Object.entries(AI_ERROR_RETRY)) {
      expect(atImport.get(code), code).toBe(retry);
    }
  });
});
