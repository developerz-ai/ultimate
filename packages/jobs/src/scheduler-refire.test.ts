// An occurrence fired twice, over the memory queue (`scheduler-refire-fixture.ts`).

import { expect, test } from 'bun:test';
import { isUuid } from '@ultimat3/core';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { refireScenarios } from './scheduler-refire-fixture';
import { memorySchedulerState } from './scheduler-state';

refireScenarios('memory', (clock) => memoryJobDriver({ clock }));

test('the id is the same from every build: one that derives it otherwise fires a cut occurrence twice', async () => {
  const asked: (string | undefined)[] = [];
  const inner = memoryJobDriver();
  const driver: JobDriver = {
    ...inner,
    enqueue: (request) => {
      asked.push(request.id);
      return inner.enqueue(request);
    },
  };
  const at = { name: 'digest', queue: 'default', input: {}, maxAttempts: 1 };
  await memorySchedulerState().fire(driver, {
    task: 'nightly',
    occurrenceMs: Date.parse('2026-01-05T03:00:00.000Z'),
    jobs: [
      { ...at, idempotencyKey: 'nightly:1767582000000:a' },
      { ...at, idempotencyKey: 'nightly:1767582000000:a', tenantId: 'org-1' },
      { ...at, idempotencyKey: 'nightly:1767582000000:b', id: 'the-callers-own' },
    ],
  });
  expect(asked).toEqual([
    '019b8c18-e380-76e3-86ed-36b4673b162a',
    '019b8c18-e380-7d37-8b83-004e219d7603',
    'the-callers-own',
  ]);
  expect(asked.slice(0, 2).map(isUuid)).toEqual([true, true]);
});
