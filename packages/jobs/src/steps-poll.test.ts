// The step a batch waits by: where its record says it began, which is what a retry from a step goes by.

import { expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { droppedOnRequeue } from './requeue-steps';
import { isStepSuspension, stepRunner } from './steps';
import { memoryStepStore } from './steps-memory';

/** A poll whose first answer takes `tookMs`, and a step that begins beside it meanwhile. */
async function besideASlowPoll(answer: 'asks again' | 'answers') {
  const clock = frozenClock('2026-12-29T00:00:00.000Z');
  const store = memoryStepStore();
  const runner = stepRunner({ runId: 'r-1', jobName: 'month', store, clock });
  await runner.step.run('open', () => 'ok');
  const beganAt = clock.now().getTime();
  const asked = Promise.withResolvers<void>();
  const looked = Promise.withResolvers<void>();
  const polled = runner.poll('letters', async (at) => {
    asked.resolve();
    await looked.promise;
    return answer === 'answers' ? { answer: 'all sent' } : { againAt: at + 1_000 };
  });
  await asked.promise;
  clock.advance(10);
  await runner.step.run('beside', () => 'ok');
  clock.advance(10);
  looked.resolve();
  const ended = await polled.catch((thrown: unknown) => isStepSuspension(thrown));
  expect(ended).toBe(answer === 'answers' ? 'all sent' : true);
  return { beganAt, steps: await store.list('r-1') };
}

for (const answer of ['asks again', 'answers'] as const) {
  test(`a poll that ${answer} began when it was asked, however long the answer took`, async () => {
    const { beganAt, steps } = await besideASlowPoll(answer);
    const startOf = (name: string) => steps.find((step) => step.name === name)?.startedAt;
    expect(startOf('letters')).toBeGreaterThanOrEqual(beganAt);
    expect(startOf('letters')).toBeLessThan(startOf('beside') ?? 0);
  });

  test(`a retry from a poll that ${answer} drops the step that began behind it, and none before`, async () => {
    const { steps } = await besideASlowPoll(answer);
    const dropped = droppedOnRequeue(steps, { fromStep: 'letters', cancelled: false });
    expect(dropped.toSorted()).toEqual(['beside', 'letters']);
  });
}
