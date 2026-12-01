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
 * How many times the queue reads a field of one of its entries while settling all `count` of them
 * by key, newest first. Each stored entry's `key`, `seq` and `status` become counting accessors on
 * the object the queue itself holds, so any way of walking the queue (an iterator, an index, a
 * search) is counted, and work that never touches an entry is not. A count, never a clock: a
 * lookup per ack reads a constant number of fields per entry; a scan per ack reads the queue.
 */
async function entryReadsSettling(count: number): Promise<number> {
  const queue = await filled(count);
  let reads = 0;
  for (let i = 0; i < count; i += 1) {
    const entry = queue.find(`k${String(i)}`);
    if (entry === undefined) return expect.unreachable('every enqueued key is held');
    for (const field of ['key', 'seq', 'status'] as const) {
      let value: unknown = entry[field];
      Object.defineProperty(entry, field, {
        get: () => {
          reads += 1;
          return value;
        },
        set: (next: unknown) => {
          value = next;
        },
        enumerable: true,
        configurable: true,
      });
    }
  }
  reads = 0;
  // Newest first: a scan from the front pays the whole queue for every one of these.
  for (let i = count - 1; i >= 0; i -= 1) await queue.ack(`k${String(i)}`);
  expect(queue.size).toBe(0);
  return reads;
}

let sorts: ReturnType<typeof spyOn<unknown[], 'sort'>> | null = null;
afterEach(() => {
  sorts?.mockRestore();
  sorts = null;
});

describe('offline queue at scale', () => {
  test('settling by key grows linearly with the queue, not with its square', async () => {
    const small = await entryReadsSettling(1_000);
    const large = await entryReadsSettling(16_000);
    // Per entry settled, a lookup reads the same few fields at both sizes. A scan per ack reads
    // the rest of the queue for each entry, so its reads per entry grow with the queue.
    expect(large / 16_000).toBe(small / 1_000);
    expect(small / 1_000).toBeLessThan(10);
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
