// `reload()` against this tab's own writes. The read is a disk transaction and a write made during it
// may not be in its answer: seated as read, the write fell out of memory ("nothing pending") and was
// not sent until some later trigger; a write dismissed during it came back. Every read and write here
// is released by hand. And `refresh()`: what another tab wrote of an entry is taken whole.

import { describe, expect, spyOn, test } from 'bun:test';
import {
  memoryQueueStore,
  OfflineQueue,
  type QueueChange,
  type QueuedMutation,
  type QueueState,
  type QueueStore,
} from './offline-queue';

const like = (n: number) => ({ key: `like:p${n}`, name: 'likePost', input: { postId: `p${n}` } });

/** A disk whose next read answers what it held when ASKED, once `release` is called; the same for a write. */
class SlowStore implements QueueStore {
  readonly inner = memoryQueueStore();
  #hold: 'load' | 'write' | undefined;
  readonly #parkedNow: (() => void)[] = [];

  hold(next: 'load' | 'write'): void {
    this.#hold = next;
  }

  /** The one parked longest. */
  release(): void {
    this.#parkedNow.shift()?.();
  }

  #parked(kind: 'load' | 'write'): Promise<void> {
    if (this.#hold !== kind) return Promise.resolve();
    this.#hold = undefined;
    return new Promise((resolve) => {
      this.#parkedNow.push(resolve);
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

  test('a write queued after the first of two overlapping reads ended outlives the second', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    store.hold('load');
    const first = queue.reload();
    await settle();
    store.hold('load');
    const second = queue.reload();
    await settle();
    store.release();
    await first;
    await queue.enqueue(like(1));
    store.release();
    await second;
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

  test('a refused write dismissed during the read stays dismissed', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like(1));
    await queue.enqueue(like(2));
    await queue.fail('like:p1', { code: 'X_FORBIDDEN', cause: 'no', fix: 'ask' });
    store.hold('load');
    const reloading = queue.reload();
    await settle();
    expect(await queue.dismiss('like:p1')).toBe(true);
    store.release();
    await reloading;
    expect(queue.all().map((one) => one.key)).toEqual(['like:p2']);
  });

  test('a write that reached the disk during the read, begun before it, stays queued', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    store.hold('write');
    const writing = queue.enqueue(like(1));
    await settle();
    store.hold('load');
    const reloading = queue.reload();
    await settle();
    store.release();
    await writing;
    store.release();
    await reloading;
    expect(keys(queue)).toEqual(['like:p1']);
  });

  test('a write still on its way is not forgotten because a later one landed first', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    store.hold('write');
    const writing = queue.enqueue(like(1));
    await settle();
    await queue.enqueue(like(2));
    await queue.reload();
    expect(keys(queue)).toEqual(['like:p1', 'like:p2']);
    store.release();
    await writing;
  });

  test('a refresh that ends first does not make the read forget what raced it', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    store.hold('load');
    const reloading = queue.reload();
    await settle();
    await queue.enqueue(like(1));
    await queue.refresh();
    store.release();
    await reloading;
    expect(keys(queue)).toEqual(['like:p1']);
  });

  test('a key dismissed BEFORE the read is taken from the disk: another tab queued it again', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like(1));
    await queue.fail('like:p1', { code: 'X_FORBIDDEN', cause: 'no', fix: 'ask' });
    await queue.dismiss('like:p1');
    const theirs = await OfflineQueue.open(store.inner);
    await theirs.enqueue(like(1));
    store.hold('load');
    const reloading = queue.reload();
    await settle();
    await queue.enqueue(like(2));
    store.release();
    await reloading;
    expect(keys(queue).toSorted()).toEqual(['like:p1', 'like:p2']);
  });

  test('a read the disk refused leaves nothing behind that a later one would trust', async () => {
    const store = new SlowStore();
    const queue = await OfflineQueue.open(store);
    const failing = spyOn(store, 'load').mockRejectedValueOnce(new TypeError('disk gone'));
    await expect(queue.reload()).rejects.toThrow('disk gone');
    failing.mockRestore();
    await queue.enqueue(like(1));
    await (await OfflineQueue.open(store.inner)).ack('like:p1');
    await queue.reload();
    expect(keys(queue)).toEqual([]);
  });
});

describe('a refresh', () => {
  const refused = { code: 'X_FORBIDDEN', cause: 'no', fix: 'ask' };

  /** One write both tabs hold. */
  async function shared() {
    const store = memoryQueueStore();
    const theirs = await OfflineQueue.open(store);
    await theirs.enqueue(like(1));
    const mine = await OfflineQueue.open(store);
    return { store, theirs, mine };
  }

  test('takes an entry WHOLE, a field nobody has written yet included, in the same object', async () => {
    const { store, mine } = await shared();
    const held = mine.find('like:p1');
    const { nextSeq, mutations } = await store.load();
    const theirs = {
      ...(mutations[0] as QueuedMutation),
      status: 'failed',
      error: refused,
      attempts: 3,
      faultedAt: 7,
      mayHaveLanded: true,
      addedLater: 'too',
    } as const;
    await store.write({ puts: [theirs], deletes: [], nextSeq });
    await mine.refresh();
    expect(mine.all()).toEqual([theirs]);
    expect(mine.find('like:p1')).toBe(held);
  });

  test("leaves alone what is on this tab's wire, whatever the disk says of it", async () => {
    const { theirs, mine } = await shared();
    const inFlight: (string | undefined)[] = [];
    await mine.drain(async (mutation) => {
      await mine.refresh();
      inFlight.push(mine.find(mutation.key)?.status);
      await theirs.ack(mutation.key);
      await mine.refresh();
      inFlight.push(mine.find(mutation.key)?.status);
    });
    expect(inFlight).toEqual(['inflight', 'inflight']);
  });

  test('takes away what the disk no longer says: a key issued again carries no old doubt', async () => {
    const { store, theirs, mine } = await shared();
    const entry = theirs.find('like:p1');
    if (entry !== undefined) entry.mayHaveLanded = true;
    await theirs.fail('like:p1', refused);
    await mine.refresh();
    expect(mine.find('like:p1')).toMatchObject({ status: 'failed', mayHaveLanded: true });

    await theirs.enqueue({ ...like(1), input: { postId: 'another' } });
    await mine.refresh();
    expect(mine.all()).toStrictEqual([...(await store.load()).mutations]);
    expect(mine.find('like:p1')).not.toHaveProperty('mayHaveLanded');
    expect(mine.find('like:p1')?.input).toEqual({ postId: 'another' });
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
