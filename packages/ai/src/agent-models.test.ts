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

describe('models is a dense list of ids', () => {
  // `some()` skips holes: `new Array(1)` once declared, and every run then refused its model.
  test('a sparse list fails the declaration; a hole is no model id', () => {
    const sparse = definition({ models: new Array<string>(1) });
    expect(() => agent(sparse)).toThrow(expect.objectContaining({ code: 'X_AI_REQUEST_INVALID' }));
    const holed = definition({
      models: Object.assign(new Array<string>(3), { 0: FIXTURE_MODEL, 2: OTHER_MODEL }),
    });
    expect(() => agent(holed)).toThrow(expect.objectContaining({ code: 'X_AI_REQUEST_INVALID' }));
  });
});

describe('models is screened without a copy', () => {
  // `Array.from` once materialised every slot before the first check: a huge sparse list stalled
  // the boot it should have failed.
  test('a billion-slot sparse list fails on its first hole, at once', () => {
    const huge = definition({ models: new Array<string>(1_000_000_000) });
    const started = performance.now();
    expect(() => agent(huge)).toThrow(expect.objectContaining({ code: 'X_AI_REQUEST_INVALID' }));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('a model id is quoted as a literal in the fix', () => {
  test('an id holding a quote leaves the suggested fix valid TypeScript', () => {
    const def = definition({ models: [FIXTURE_MODEL], model: "team's-model" });
    expect(() => agent(def)).toThrow(
      expect.objectContaining({ fix: expect.stringContaining(String.raw`'team\'s-model'`) }),
    );
  });
});
