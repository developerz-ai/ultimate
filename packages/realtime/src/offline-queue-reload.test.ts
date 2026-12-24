// `reload()` against this tab's own writes. The read is a disk transaction and a write made during it
// may not be in its answer: seated as read, the write fell out of memory ("nothing pending") and was
// not sent until some later trigger. Every read and write here is released by hand.

import { describe, expect, test } from 'bun:test';
import {
  memoryQueueStore,
  OfflineQueue,
  type QueueChange,
  type QueueState,
  type QueueStore,
} from './offline-queue';

const like = (n: number) => ({ key: `like:p${n}`, name: 'likePost', input: { postId: `p${n}` } });

/** A disk whose next read answers what it held when ASKED, once `release` is called; the same for a write. */
class SlowStore implements QueueStore {
  readonly inner = memoryQueueStore();
  #hold: 'load' | 'write' | undefined;
  #release: () => void = () => undefined;

  hold(next: 'load' | 'write'): void {
    this.#hold = next;
  }

  release(): void {
    this.#release();
  }

  #parked(kind: 'load' | 'write'): Promise<void> {
    if (this.#hold !== kind) return Promise.resolve();
    this.#hold = undefined;
    return new Promise((resolve) => {
      this.#release = resolve;
    });
  }

  async load(): Promise<QueueState> {
    const answer = await this.inner.load();
    await this.#parked('load');
    return answer;
  }

  async write(change: QueueChange): Promise<void> {
    await this.#parked('write');
    await this.inner.write(change);
  }
}

const keys = (queue: OfflineQueue): readonly string[] => queue.pending().map((one) => one.key);

/** Lets everything not parked by hand run to its next wait. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('a reload that a write of this tab raced', () => {
  test('a write queued while the disk is being read stays queued, and the pass sends it', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like(1));
    store.hold('load');
    const reloading = queue.reload();
    await settle();
    await queue.enqueue(like(2));
    store.release();
    await reloading;
    expect(keys(queue)).toEqual(['like:p1', 'like:p2']);

    const sent: string[] = [];
    await queue.drain(async (mutation) => {
      sent.push(mutation.key);
      await queue.ack(mutation.key);
    });
    expect(sent).toEqual(['like:p1', 'like:p2']);
    expect((await store.inner.load()).mutations).toEqual([]);
  });

  test('a write still on its way to the disk when the read began stays queued', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    store.hold('write');
    const writing = queue.enqueue(like(1));
    await settle();
    await queue.reload();
    expect(keys(queue)).toEqual(['like:p1']);
    store.release();
    await writing;
    await queue.reload();
    expect(keys(queue)).toEqual(['like:p1']);
  });

  test('a refused key issued again during the read keeps its new intent, not the old refusal', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like(1));
    await queue.fail('like:p1', { code: 'X_FORBIDDEN', cause: 'no', fix: 'ask' });
    await queue.reload();
    store.hold('load');
    const reloading = queue.reload();
    await settle();
    await queue.enqueue(like(1));
    store.release();
    await reloading;
    expect(keys(queue)).toEqual(['like:p1']);
  });
});

describe('a reload nothing raced', () => {
  test('takes the disk as it is: what another tab sent is gone, what it queued is here', async () => {
    const store = memoryQueueStore();
    const mine = await OfflineQueue.open(store);
    await mine.enqueue(like(1));
    const theirs = await OfflineQueue.open(store);
    await theirs.ack('like:p1');
    await theirs.enqueue(like(2));
    await mine.reload();
    expect(keys(mine)).toEqual(['like:p2']);
  });
});
