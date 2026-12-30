// A retry of a run whose steps were undone, on the memory driver: the decisions.

import { describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
import { requeueUndone } from './requeue-undone-fixture';

describe('a retry of a run whose steps were undone', () => {
  const clock = frozenClock('2026-12-29T00:00:00.000Z');
  requeueUndone('memory', {
    clock,
    driver: () => Promise.resolve(memoryJobDriver({ clock })),
    elapse: (ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
});
