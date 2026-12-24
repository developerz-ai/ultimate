// The form-key cases on the process default, the memory store. The same lists run on Postgres in
// `form-gate.live.test.ts`.

import { formAgainCases } from './form-again-fixture';
import { formGateCases } from './form-gate-fixture';
import type { FormStore } from './form-harness-fixture';
import { memoryIdempotencyStore } from './idempotency-memory';

const memory = (): Promise<FormStore> => {
  let ahead = 0;
  return Promise.resolve({
    store: memoryIdempotencyStore({ now: () => Date.now() + ahead }),
    age: (ms) => {
      ahead += ms;
      return Promise.resolve();
    },
  });
};

formGateCases('memory', memory);
formAgainCases('memory', memory);
