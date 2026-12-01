// What a long offline session costs the queue (finding R7, plan 101 `13-realtime.md`). A key is
// found by a lookup, never a scan, and the queue is HELD in sequence order, so reading it in that
// order sorts nothing — the queue a UI renders as "unsynced" on every change.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { OfflineQueue, type QueueChange, type QueueState, type QueueStore } from './offline-queue';

/** A store whose own cost is constant per call, so what is timed is the queue and nothing else. */
class FlatStore implements QueueStore {
  #nextSeq = 1;
  async load(): Promise<QueueState> {
    return { mutations: [], nextSeq: this.#nextSeq };
  }
  async write(change: QueueChange): Promise<void> {
    this.#nextSeq = Math.max(this.#nextSeq, change.nextSeq);
  }
}

async function filled(count: number): Promise<OfflineQueue> {
  const queue = await OfflineQueue.open(new FlatStore());
  for (let i = 0; i < count; i += 1) {
    await queue.enqueue({ key: `k${String(i)}`, name: 'likePost', input: { i } });
  }
  return queue;
}

/**
 * Every collection the queue walks while settling all `count` entries by key, counted by size: a
 * Map, Set or array iterated (spread, `for…of`, `values()`, `find`, `filter`, `indexOf`, …)
 * adds its length. A deterministic count, never a clock: a lookup per ack adds nothing for the
 * queue, a scan per ack adds the queue's length for every one of them.
 */
async function walkedSettling(count: number): Promise<number> {
  const queue = await filled(count);
  let walked = 0;
  const spies: { mockRestore(): void }[] = [];
  const countWalks = <T extends object>(
    proto: T,
    names: readonly PropertyKey[],
    size: (self: T) => number,
  ) => {
    for (const name of names) {
      const original = Reflect.get(proto, name) as (...args: unknown[]) => unknown;
      const spy = spyOn(
        proto as Record<PropertyKey, (...args: unknown[]) => unknown>,
        name as never,
      );
      spy.mockImplementation(function (this: T, ...args: unknown[]) {
        walked += size(this);
        return original.apply(this, args);
      });
      spies.push(spy);
    }
  };
  countWalks(
    Map.prototype,
    ['values', 'keys', 'entries', 'forEach', Symbol.iterator],
    (self) => self.size,
  );
  countWalks(
    Set.prototype,
    ['values', 'keys', 'entries', 'forEach', Symbol.iterator],
    (self) => self.size,
  );
  countWalks(
    Array.prototype,
    [
      'find',
      'findIndex',
      'findLast',
      'filter',
      'indexOf',
      'includes',
      'some',
      'every',
      'splice',
      'forEach',
      'map',
      'reduce',
      Symbol.iterator,
    ],
    (self) => self.length,
  );
  try {
    // Newest first: a scan from the front pays the whole queue for every one of these.
    for (let i = count - 1; i >= 0; i -= 1) await queue.ack(`k${String(i)}`);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  expect(queue.size).toBe(0);
  return walked;
}

let sorts: ReturnType<typeof spyOn<unknown[], 'sort'>> | null = null;
afterEach(() => {
  sorts?.mockRestore();
  sorts = null;
});

describe('offline queue at scale', () => {
  test('settling by key walks the same at any size: a lookup per ack, never a scan', async () => {
    const small = await walkedSettling(1_000);
    const large = await walkedSettling(16_000);
    // A lookup per ack walks nothing of the queue, so the total is the same small constant at both
    // sizes. A scan per ack walks the queue for each entry: ~n²/2, half a million at 1,000.
    expect(large).toBe(small);
    expect(small).toBeLessThan(1_000);
  });

  test('reading the queue in sequence order sorts nothing: it is held in that order', async () => {
    const queue = await filled(50);
    await queue.ack('k10');
    await queue.fail('k20', { code: 'X_POLICY_DENIED', cause: 'denied', fix: 'none' });
    // A failed key re-issued is a new intent at the BACK, with a new sequence number.
    await queue.enqueue({ key: 'k20', name: 'likePost', input: { again: true } });
    sorts = spyOn(Array.prototype, 'sort');
    const pending = queue.pending().map((mutation) => mutation.seq);
    const all = queue.all().map((mutation) => mutation.seq);
    expect(sorts).toHaveBeenCalledTimes(0);
    expect(pending).toEqual([...pending].sort((a, b) => a - b));
    expect(all).toEqual(pending);
    expect(queue.find('k20')?.seq).toBe(51);
    expect(queue.find('k10')).toBeUndefined();
  });
});
