// `models` bounds every model a run may answer on, its failover chain included: a `fallbackModels`
// id the set leaves out would let a 429 or a 529 move the run onto a model the agent was never
// declared (or evaluated) for — so the declaration that names one fails at boot.

import { describe, expect, test } from 'bun:test';
import { agent } from './agent';
import { definition, OTHER_MODEL } from './agent-per-run-fixture';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';

useFixtureModels();

describe('models bounds fallbackModels', () => {
  test('a fallback model outside the declared set fails the declaration', () => {
    const def = { ...definition({ models: [FIXTURE_MODEL] }), fallbackModels: [OTHER_MODEL] };
    expect(() => agent(def)).toThrow(
      expect.objectContaining({
        code: 'X_AI_REQUEST_INVALID',
        fix: expect.stringContaining(OTHER_MODEL),
      }),
    );
  });

  test('a chain inside the set, or with no set at all, declares', () => {
    const inside = {
      ...definition({ models: [FIXTURE_MODEL, OTHER_MODEL], model: FIXTURE_MODEL }),
      fallbackModels: [OTHER_MODEL],
    };
    const unbounded = { ...definition(), fallbackModels: [OTHER_MODEL] };
    expect(() => agent(inside)).not.toThrow();
    expect(() => agent(unbounded)).not.toThrow();
  });
});
