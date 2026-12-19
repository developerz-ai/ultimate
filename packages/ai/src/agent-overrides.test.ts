/**
 * One run's overrides, each bounded by the declaration: a run may narrow it and never widen it.
 * The failure first: `model` as a function could answer ANY registered id, so a stored per-tenant
 * override reached a model the agent was never declared (or evaluated) for — the one per-run pick
 * the declaration did not bound. `models` is that bound; the other three axes (`offerTools`,
 * `limits()`, `budget.costPerRun`) are held here together, as one stored override sets them.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { agent } from './agent';
import {
  ANSWER,
  ctx,
  declare,
  definition,
  FREE,
  OTHER_MODEL,
  offeredIn,
  PRO,
  READ,
  resetRuns,
  runs,
  scripted,
} from './agent-per-run-fixture';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';

useFixtureModels();
beforeEach(resetRuns);

const usd = (minor: number) => ({ minor, currency: 'USD' });

/** A registered id the provider serves, deliberately left out of every `models` set below. */
const UNDECLARED = 'claude-haiku-4-5';

describe('models: the set a run may pick its model from', () => {
  test('a pick inside the declared set is the model the request is sent on', async () => {
    const { seen } = scripted(ANSWER, ANSWER);
    const write = declare({
      models: [FIXTURE_MODEL, OTHER_MODEL],
      model: ({ input }) => (input.tier === 'pro' ? OTHER_MODEL : FIXTURE_MODEL),
    });

    await write(FREE, { ctx: ctx() });
    await write(PRO, { ctx: ctx() });

    expect(seen.map((request) => request.model)).toEqual([FIXTURE_MODEL, OTHER_MODEL]);
  });

  test('a registered pick outside the set is X_AI_REQUEST_INVALID before anything is loaded', async () => {
    const { seen } = scripted(ANSWER);
    const write = declare({ models: [FIXTURE_MODEL, OTHER_MODEL], model: () => UNDECLARED });

    await expect(write(FREE, { ctx: ctx() })).rejects.toMatchObject({
      code: 'X_AI_REQUEST_INVALID',
      cause: expect.stringContaining(UNDECLARED),
      fix: expect.stringContaining(OTHER_MODEL),
    });
    expect(seen).toHaveLength(0);
    expect(runs.vars).toBe(0);
  });

  test('the fall-through is held too: a gateway default outside the set is refused', async () => {
    const { seen } = scripted(ANSWER);
    const write = declare({ models: [OTHER_MODEL], model: () => undefined });

    await expect(write(FREE, { ctx: ctx() })).rejects.toMatchObject({
      code: 'X_AI_REQUEST_INVALID',
      cause: expect.stringContaining(FIXTURE_MODEL),
    });
    expect(seen).toHaveLength(0);
  });

  test('an unregistered pick is still X_AI_MODEL_UNKNOWN, whatever the set says', async () => {
    scripted(ANSWER);
    const write = declare({
      models: ['gpt-nobody-registered'],
      model: () => 'gpt-nobody-registered',
    });
    await expect(write(FREE, { ctx: ctx() })).rejects.toMatchObject({ code: 'X_AI_MODEL_UNKNOWN' });
  });

  test('no set declared keeps today: any registered id', async () => {
    const { seen } = scripted(ANSWER);
    await declare({ model: () => UNDECLARED })(FREE, { ctx: ctx() });
    expect(seen[0]?.model).toBe(UNDECLARED);
  });

  test('a bad set fails the declaration, not the first run', () => {
    for (const models of [[], [''], [FIXTURE_MODEL, 7]] as unknown as readonly string[][]) {
      expect(() => agent(definition({ models }))).toThrow(
        expect.objectContaining({ code: 'X_AI_REQUEST_INVALID' }),
      );
    }
  });

  test('a fixed model outside its own set fails the declaration', () => {
    expect(() => agent(definition({ models: [OTHER_MODEL], model: FIXTURE_MODEL }))).toThrow(
      expect.objectContaining({ code: 'X_AI_REQUEST_INVALID' }),
    );
  });
});

describe('one stored override, every axis at once', () => {
  const ceiling = () => ({
    models: [FIXTURE_MODEL, OTHER_MODEL],
    maxTurns: 6,
    maxTokens: 2_000,
    budget: { costPerRun: usd(500) },
  });

  test('narrowed on every axis, the run takes each narrowing', async () => {
    const { seen } = scripted(READ, ANSWER);
    const write = declare({
      ...ceiling(),
      offerTools: () => ['readDoc'],
      model: () => OTHER_MODEL,
      limits: () => ({ maxTurns: 2, maxTokens: 300, budget: { costPerRun: usd(5) } }),
    });

    expect(await write(FREE, { ctx: ctx() })).toEqual({ title: 'Tides' });

    expect(seen.map((request) => request.model)).toEqual([OTHER_MODEL, OTHER_MODEL]);
    expect(seen.map((request) => request.maxTokens)).toEqual([300, 300]);
    expect(offeredIn(seen[0])).toEqual(['readDoc', 'respond']);
  });

  test('the narrowed cost cap is the one a turn is refused at', async () => {
    const { seen } = scripted(READ, ANSWER);
    const write = declare({
      ...ceiling(),
      maxTokens: 100,
      limits: () => ({ budget: { costPerRun: usd(1) } }),
    });

    await expect(write(FREE, { ctx: ctx() })).rejects.toMatchObject({
      code: 'X_AI_BUDGET_EXCEEDED',
    });
    // The first turn cost the whole cent; the second was never sent.
    expect(seen).toHaveLength(1);
  });

  test('each widening is refused before anything is loaded', async () => {
    const { seen } = scripted(ANSWER);
    const widenings = [
      { code: 'X_AGENT_TOOL_UNDECLARED', picks: { offerTools: () => ['readDoc', 'dropTables'] } },
      { code: 'X_AI_REQUEST_INVALID', picks: { model: () => UNDECLARED } },
      { code: 'X_AI_REQUEST_INVALID', picks: { limits: () => ({ maxTurns: 7 }) } },
      { code: 'X_AI_REQUEST_INVALID', picks: { limits: () => ({ maxTokens: 2_001 }) } },
      {
        code: 'X_AI_REQUEST_INVALID',
        picks: { limits: () => ({ budget: { costPerRun: usd(501) } }) },
      },
    ] as const;
    for (const { code, picks } of widenings) {
      const write = declare({ ...ceiling(), ...picks });
      await expect(write(FREE, { ctx: ctx() })).rejects.toMatchObject({ code });
    }
    expect(seen).toHaveLength(0);
    expect(runs.vars).toBe(0);
  });
});
