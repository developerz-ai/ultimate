// The memory driver's cancel against a claim that lands between its read and its write. The rule it
// shares with the other two is `cancel-pg.ts`'s and the conformance suite's; this is the interleaving
// only this store can be stopped in, its step store answering on a later turn.

import { expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
import type { StepStore } from './steps';
import { memoryStepStore } from './steps-memory';

const clock = frozenClock('2026-12-23T00:00:00.000Z');
const ASK = { queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' };

test('a waiting row claimed while the cancel reads its steps is cancelled all the same', async () => {
  const inner = memoryStepStore();
  let meanwhile: (() => Promise<unknown>) | undefined;
  const steps: StepStore = {
    ...inner,
    async list(runId) {
      const at = meanwhile;
      meanwhile = undefined;
      await at?.();
      return inner.list(runId);
    },
  };
  const driver = memoryJobDriver({ clock, steps });
  const { id } = await driver.enqueue({
    name: 'checkout',
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: 3,
  });
  let taken = 0;
  meanwhile = async () => {
    taken = (await driver.claim(ASK)).length;
  };
  expect((await driver.introspect?.cancel?.(id))?.state).toBe('cancelled');
  expect(taken).toBe(1);
  // The worker that took it learns at its next settle, as of any cancel under it.
  expect(await driver.ack(id, { workerId: 'w', claim: 1 })).toBe(false);
});
