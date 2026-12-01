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
 * How much of the queue is touched while settling all `count` entries by key, newest first, as a
 * count, never a clock. Two things are counted:
 * - every read of a stored entry's `key`, `seq` or `status`. They become counting accessors on the
 *   objects the queue itself holds, so a search by index or by iterator is counted.
 * - every walk of a Map, Set or array that holds those entries, at its size. A copy of the backing
 *   map reads no field, but it walks the map.
 * Work that never touches the queue's entries (a small array of statuses, a one-off read) adds a
 * constant per ack, or nothing.
 */
async function queueTouchedSettling(count: number): Promise<number> {
  const queue = await filled(count);
  const held = new WeakSet<object>();
  let touched = 0;
  for (let i = 0; i < count; i += 1) {
    const entry = queue.find(`k${String(i)}`);
    if (entry === undefined) return expect.unreachable('every enqueued key is held');
    held.add(entry);
    for (const field of ['key', 'seq', 'status'] as const) {
      let value: unknown = entry[field];
      Object.defineProperty(entry, field, {
        get: () => {
          touched += 1;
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
  const firstOf = (values: Iterator<unknown>): unknown => values.next().value;
  const mapValues = Map.prototype.values;
  const setValues = Set.prototype.values;
  const holdsEntries = (first: unknown): boolean =>
    typeof first === 'object' && first !== null && held.has(first);
  const spies = [
    ...(['values', 'keys', 'entries', 'forEach', Symbol.iterator] as const).map((name) =>
      walkSpy(Map.prototype, name, (self: Map<unknown, unknown>) =>
        holdsEntries(firstOf(mapValues.call(self))) ? self.size : 0,
      ),
    ),
    ...(['values', 'keys', 'entries', 'forEach', Symbol.iterator] as const).map((name) =>
      walkSpy(Set.prototype, name, (self: Set<unknown>) =>
        holdsEntries(firstOf(setValues.call(self))) ? self.size : 0,
      ),
    ),
    ...(
      [
        'find',
        'findIndex',
        'findLast',
        'filter',
        'indexOf',
        'includes',
        'some',
        'every',
        'forEach',
        'map',
        'reduce',
        'slice',
        Symbol.iterator,
      ] as const
    ).map((name) =>
      walkSpy(Array.prototype, name, (self: unknown[]) =>
        holdsEntries(self[0]) || holdsEntries(self.at(-1)) ? self.length : 0,
      ),
    ),
  ];
  const charge = (walked: number): void => {
    touched += walked;
  };
  for (const spy of spies) spy.onWalk(charge);
  touched = 0;
  try {
    // Newest first: a scan from the front pays the whole queue for every one of these.
    for (let i = count - 1; i >= 0; i -= 1) await queue.ack(`k${String(i)}`);
  } finally {
    for (const spy of spies) spy.restore();
  }
  expect(queue.size).toBe(0);
  return touched;
}

/** One prototype method that reports how much a call walks, and puts the original back. */
function walkSpy<T extends object>(
  proto: T,
  name: PropertyKey,
  size: (self: never) => number,
): { onWalk(charge: (walked: number) => void): void; restore(): void } {
  let charge: (walked: number) => void = () => undefined;
  const original = Reflect.get(proto, name) as (...args: unknown[]) => unknown;
  const spy = spyOn(proto as Record<PropertyKey, (...args: unknown[]) => unknown>, name as never);
  spy.mockImplementation(function (this: never, ...args: unknown[]) {
    charge(size(this));
    return original.apply(this, args);
  });
  return {
    onWalk: (next) => {
      charge = next;
    },
    restore: () => spy.mockRestore(),
  };
}

let sorts: ReturnType<typeof spyOn<unknown[], 'sort'>> | null = null;
afterEach(() => {
  sorts?.mockRestore();
  sorts = null;
});

describe('offline queue at scale', () => {
  test('settling by key grows linearly with the queue, not with its square', async () => {
    const small = await queueTouchedSettling(1_000);
    const large = await queueTouchedSettling(16_000);
    // A lookup per ack touches a few fields of its own entry: the same small cap per entry at
    // both sizes. A scan or a copy per ack touches the rest of the queue for each entry: about
    // 500 per entry at 1,000 and 8,000 at 16,000.
    expect(small / 1_000).toBeLessThan(10);
    expect(large / 16_000).toBeLessThan(10);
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
