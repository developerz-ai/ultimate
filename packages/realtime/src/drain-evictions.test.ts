// How long an eviction waits for the leaves it put on the bus: a chunk at a time while the bus
// answers, and not at all once it does not.

import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { evictInChunks } from './drain-evictions';
import { STOP_DEADLINE_MS } from './replicator-deadline';
import { turns } from './turns-fixture';

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

const SOCKETS = [1, 2, 3, 4, 5, 6];

test('the next chunk is let go when the leaves of the one before are in', async () => {
  const evicted: number[] = [];
  const leaves: (() => void)[] = [];
  const evict = (socket: number) => {
    evicted.push(socket);
    return [new Promise<void>((resolve) => void leaves.push(resolve))];
  };
  const done = evictInChunks(SOCKETS, evict, 2);
  for (const chunk of [2, 4, 6]) {
    await turns(20);
    expect(evicted).toHaveLength(chunk);
    for (const landed of leaves.splice(0)) landed();
  }
  await done;
  expect(jest.getTimerCount()).toBe(0);
});

test('a bus that never answers a leave holds nobody: one deadline, and the rest go at once', async () => {
  const evicted: number[] = [];
  const evict = (socket: number) => {
    evicted.push(socket);
    return [new Promise<never>(() => undefined)];
  };
  const done = evictInChunks(SOCKETS, evict, 2);
  await turns(20);
  jest.advanceTimersByTime(STOP_DEADLINE_MS - 1);
  await turns(20);
  expect(evicted).toEqual([1, 2]);
  jest.advanceTimersByTime(1);
  await done;
  expect(evicted).toEqual(SOCKETS);
});
