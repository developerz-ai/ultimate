// A disk that is full, and what this tab knows better than it: a change the disk refused is in memory
// alone. Refusing one write must not take another along, and what memory alone knows is written down as
// soon as there is room. The disk here refuses every put while `full`, still reads, and still deletes.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { LocalStore } from './local-store-idb';
import {
  memoryQueueStore,
  OfflineQueue,
  type QueueChange,
  type QueueState,
  type QueueStore,
} from './offline-queue';
import {
  dropped,
  HOUR_MS,
  note,
  outboxWorld,
  problem,
  settle,
  silent,
  type World,
} from './outbox-world-fixture';
import type { OutboxOptions } from './page-outbox';

const quota = () => new DOMException('full', 'QuotaExceededError');
const denied = { code: 'X_FORBIDDEN', cause: 'no', fix: 'ask' };

class FillingStore implements QueueStore {
  readonly inner = memoryQueueStore();
  full = false;
  /** Puts the disk took. */
  puts = 0;

  load(): Promise<QueueState> {
    return this.inner.load();
  }

  async write(change: QueueChange): Promise<void> {
    if (this.full && change.puts.length > 0) throw quota();
    this.puts += change.puts.length;
    await this.inner.write(change);
  }
}

const like = (input: string) => ({ key: 'like:p1', name: 'likePost', input });

describe('a key queued again on a full disk', () => {
  /** One refused write, in doubt, kept for the person to see. */
  async function refusedOnce() {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    const first = await queue.enqueue(like('what they wrote'));
    await queue.enqueue({ key: 'like:p2', name: 'likePost', input: 'behind it' });
    first.mayHaveLanded = true;
    await queue.fail('like:p1', denied);
    return { store, queue, kept: { ...first } };
  }

  test('keeps the refused write the key held, in its place, across a read of the disk', async () => {
    const { store, queue, kept } = await refusedOnce();
    store.full = true;
    await expect(queue.enqueue(like('again'))).rejects.toThrow('full');
    expect(queue.all().map(({ key }) => key)).toEqual(['like:p1', 'like:p2']);
    expect(queue.find('like:p1')).toEqual(kept);
    await queue.reload();
    expect(queue.find('like:p1')).toEqual(kept);
  });

  test('and goes on hearing of it: one another tab dismissed is gone here too', async () => {
    const { store, queue } = await refusedOnce();
    store.full = true;
    await expect(queue.enqueue(like('again'))).rejects.toThrow('full');
    await (await OfflineQueue.open(store.inner)).dismiss('like:p1');
    await queue.refresh();
    expect(queue.find('like:p1')).toBeUndefined();
  });

  test('a refusal the disk does not know either stays what this tab says it is', async () => {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like('what they wrote'));
    store.full = true;
    await expect(queue.fail('like:p1', denied)).rejects.toThrow('full');
    await expect(queue.enqueue(like('again'))).rejects.toThrow('full');
    await queue.reload();
    expect(queue.find('like:p1')).toMatchObject({ status: 'failed', input: 'what they wrote' });
  });

  test('does not take the write another tab queued under it: this one still sends that', async () => {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    await (await OfflineQueue.open(store.inner)).enqueue(like('theirs'));
    store.full = true;
    await expect(queue.enqueue(like('mine'))).rejects.toThrow('full');
    await queue.reload();
    expect(queue.pending().map(({ input }) => input)).toEqual(['theirs']);
  });
});

describe('the key let go of while the disk decides on what took it over', () => {
  /** One refused write whose key is queued again, that put still on its way until `refuse`. */
  async function deciding() {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like('refused'));
    await queue.enqueue({ key: 'like:p2', name: 'likePost', input: 'behind it' });
    await queue.fail('like:p1', denied);
    const decision = Promise.withResolvers<void>();
    const write = store.write.bind(store);
    store.write = async () => {
      store.write = write;
      await decision.promise;
      throw quota();
    };
    // Sent once already, by the page: a pass has nothing to write down before it asks again.
    const again = { ...like('again'), faultedAt: 1 };
    const told = queue.enqueue(again).then(
      () => 'queued',
      () => 'refused',
    );
    await settle();
    const refuse = (): Promise<string> => {
      decision.resolve();
      return told;
    };
    return { queue, refuse };
  }

  test('all of them cleared: nothing comes back', async () => {
    const { queue, refuse } = await deciding();
    await queue.clear();
    expect(await refuse()).toBe('refused');
    expect(queue.all()).toEqual([]);
  });

  test('refused by the server and dismissed: the refusal of before does not come back', async () => {
    const { queue, refuse } = await deciding();
    await queue.fail('like:p1', denied);
    expect(await queue.dismiss('like:p1')).toBe(true);
    expect(await refuse()).toBe('refused');
    expect(queue.all().map(({ key }) => key)).toEqual(['like:p2']);
  });

  test('and queued once more: that write keeps its place, behind the others', async () => {
    const { queue, refuse } = await deciding();
    await queue.fail('like:p1', denied);
    await queue.enqueue(like('a third time'));
    expect(await refuse()).toBe('refused');
    expect(queue.pending().map(({ input }) => input)).toEqual(['behind it', 'a third time']);
  });
});

describe('one key queued twice while the disk decides', () => {
  /** The disk answers the first write of the key once `decide` is called. */
  async function twice(refuse: boolean) {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    let decide: () => void = () => undefined;
    const write = store.write.bind(store);
    store.write = async (change) => {
      await new Promise<void>((resolve) => {
        decide = resolve;
      });
      store.full = refuse;
      await write(change);
    };
    const told = [queue.enqueue(like('a')), queue.enqueue(like('a'))].map((one) =>
      one.then(
        () => 'queued',
        () => 'refused',
      ),
    );
    await settle();
    decide();
    return { queue, told: await Promise.all(told) };
  }

  test('neither caller is told it is queued when it is not', async () => {
    const { queue, told } = await twice(true);
    expect(told).toEqual(['refused', 'refused']);
    expect(queue.size).toBe(0);
  });

  test('both are when it is, and it is one write', async () => {
    const { queue, told } = await twice(false);
    expect(told).toEqual(['queued', 'queued']);
    expect([queue.size, queue.collapsed]).toEqual([1, 1]);
  });
});

describe('what the disk refused is said again', () => {
  test('the deletes by themselves: a disk that takes only those is not held to the rest', async () => {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like('a'));
    await queue.enqueue({ key: 'like:p2', name: 'likePost', input: 'b' });
    const write = store.write.bind(store);
    store.write = () => Promise.reject(quota());
    await expect(queue.ack('like:p1')).rejects.toThrow('full');
    await expect(queue.fail('like:p2', denied)).rejects.toThrow('full');
    store.write = write;
    store.full = true;
    await queue.reload();
    expect((await store.load()).mutations).toMatchObject([{ key: 'like:p2', status: 'pending' }]);
    store.full = false;
    await queue.reload();
    expect((await store.load()).mutations).toMatchObject([{ key: 'like:p2', status: 'failed' }]);
    expect(queue.owing).toBe(false);
  });

  // The pass is telling the disk of an older write in the very turn it refuses a new one.
  test('never a write whose caller is told it was not taken, whichever turn that falls in', async () => {
    const turns = async (count: number) => {
      for (let turn = 0; turn < count; turn += 1) await Promise.resolve();
    };
    for (let late = 0; late < 40; late += 1) {
      const store = new FillingStore();
      const queue = await OfflineQueue.open(store);
      await queue.enqueue({ key: 'older', name: 'likePost', input: 'b' });
      const write = store.write.bind(store);
      store.write = () => Promise.reject(quota());
      await expect(queue.ack('older')).rejects.toThrow('full');
      let news = 0;
      store.write = async (change) => {
        if (change.puts.length === 0) await turns(late);
        else if (++news === 1) return turns(20).then(() => Promise.reject(quota()));
        await write(change);
      };
      const told = queue.enqueue(like('a')).then(
        () => 'queued',
        () => 'refused',
      );
      await Promise.all([queue.reload(), told]);
      expect(await told).toBe('refused');
      expect([late, (await store.load()).mutations, queue.size]).toEqual([late, [], 0]);
    }
  });

  test('never of a key another tab has queued again since: that is another write', async () => {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    await queue.enqueue(like('refused'));
    await queue.enqueue({ key: 'like:p2', name: 'likePost', input: 'b' });
    await queue.fail('like:p1', denied);
    const write = store.write.bind(store);
    store.write = () => Promise.reject(quota());
    await expect(queue.dismiss('like:p1')).rejects.toThrow('full');
    // Nor is the number a refused write had here its own: the other tab's write gets the same one.
    await expect(queue.enqueue(like('not taken'))).rejects.toThrow('full');
    store.write = write;
    await (await OfflineQueue.open(store.inner)).enqueue(like('made again'));
    await queue.reload();
    expect((await store.load()).mutations.map(({ seq }) => seq).toSorted()).toEqual([2, 3]);
    expect(queue.pending().map(({ input }) => input)).toEqual(['b', 'made again']);
  });
});

describe('a delete on its way while another tab queues the key again', () => {
  for (const [what, repeated] of [
    ['one said again', true],
    ['the first one', false],
  ] as const) {
    test(`${what} leaves the write that tab was told is queued`, async () => {
      const store = new FillingStore();
      const mine = await OfflineQueue.open(store);
      await mine.enqueue(like('refused'));
      await mine.fail('like:p1', denied);
      const theirs = await OfflineQueue.open(store.inner);
      const write = store.write.bind(store);
      if (repeated) {
        store.write = () => Promise.reject(quota());
        await expect(mine.dismiss('like:p1')).rejects.toThrow('full');
      }
      const left = Promise.withResolvers<void>();
      const land = Promise.withResolvers<void>();
      store.write = async (change) => {
        left.resolve();
        await land.promise;
        await write(change);
      };
      const deleting = repeated ? mine.reload() : mine.dismiss('like:p1');
      await left.promise;
      await theirs.enqueue(like('made again'));
      land.resolve();
      await deleting;
      await theirs.reload();
      await mine.reload();
      for (const queue of [theirs, mine]) {
        expect(queue.pending().map(({ input }) => input)).toEqual(['made again']);
      }
      expect(mine.owing).toBe(false);
    });
  }
});

describe('that a write was sent, when the disk had no room for it', () => {
  test('is written with the next send, as of the first, and then never again', async () => {
    const store = new FillingStore();
    const queue = await OfflineQueue.open(store);
    const write = await queue.enqueue(like('a'));
    store.full = true;
    await expect(queue.leaving(write, 1_000)).rejects.toThrow('full');
    store.full = false;
    await queue.leaving(write, 2_000);
    expect((await store.load()).mutations).toMatchObject([{ status: 'pending', faultedAt: 1_000 }]);
    const { puts } = store;
    await queue.leaving(write, 3_000);
    expect(store.puts).toBe(puts);
  });
});

describe('the page on a full disk', () => {
  let world: World;
  let full: boolean;
  /** It takes nothing at all, a delete included. */
  let stuck: boolean;
  beforeEach(() => {
    world = outboxWorld();
    full = false;
    stuck = false;
  });
  afterEach(() => {
    world.restore();
    for (const key of ['ultimate.client', 'ultimate.outbox-locks']) {
      Reflect.deleteProperty(globalThis, Symbol.for(key));
    }
  });

  const tab = (over: Partial<OutboxOptions> = {}) => {
    const { local } = world;
    let alive = true;
    const filling: LocalStore = {
      kind: local.kind,
      rows: (scope) => local.rows(scope),
      write: (scope, puts, deletes) => local.write(scope, puts, deletes),
      queue: (scope) => (alive ? local.queue(scope) : silent()),
      writeQueue: (scope, change) => {
        if (!alive) return silent();
        return stuck || (full && change.puts.length > 0)
          ? Promise.reject(quota())
          : local.writeQueue(scope, change);
      },
      wipe: (scope) => local.wipe(scope),
      wipeOthers: (keep) => local.wipeOthers(keep),
    };
    return world.tab({ local: filling, ...over }).then((opened) => ({
      ...opened,
      close: () => {
        alive = false;
        opened.close();
      },
    }));
  };

  test('a write sent while it was full, and again with room, is never sent past its day', async () => {
    const sender = await tab();
    await sender.outbox.enqueue(note('n1'));
    full = true;
    world.answer = (_key, commit) => {
      commit();
      return dropped();
    };
    await sender.outbox.replay().catch(() => undefined);
    full = false;
    // Asked about again with room on the disk, and the tab dies before the answer.
    world.answer = silent;
    void sender.outbox.replay();
    await settle();
    expect(world.posts).toHaveLength(2);
    sender.close();
    Reflect.deleteProperty(globalThis, Symbol.for('ultimate.outbox-locks'));

    world.asleep(25 * HOUR_MS);
    world.answer = (_key, commit) => commit();
    const other = await world.tab();
    await other.outbox.replay();
    expect(world.saved).toEqual(['n1']);
    expect(other.outbox.refused()).toMatchObject([{ key: 'n1', mayHaveLanded: true }]);
  });

  // Nobody writes, replays or reconnects once the disk is well again: the page's own timer does it.
  for (const [what, marked] of [
    ['nor that it was sent', false],
    ['though it had that it was sent', true],
  ] as const) {
    test(`a saved write the disk would not forget, ${what}, is forgotten later: one write, and no doubt`, async () => {
      const sender = await tab();
      await sender.outbox.enqueue(note('n1'));
      stuck = !marked;
      world.answer = (_key, commit) => {
        stuck = true;
        return commit();
      };
      await sender.outbox.replay().catch(() => undefined);
      expect([sender.outbox.size, sender.outbox.refused().length]).toEqual([0, 0]);
      stuck = false;
      world.answer = (_key, commit) => commit();
      await world.idle(HOUR_MS);
      expect(world.armed()).toEqual([]);
      sender.close();
      world.asleep(25 * HOUR_MS);
      const other = await world.tab();
      await other.outbox.replay();
      expect(world.saved).toEqual(['n1']);
      expect(world.posts).toHaveLength(1);
      expect(other.outbox.refused()).toEqual([]);
    });
  }

  test('a refusal the disk did not take is there for the next page, and not sent again', async () => {
    const sender = await tab();
    await sender.outbox.enqueue(note('n1'));
    stuck = true;
    world.answer = () => problem(403, 'X_FORBIDDEN');
    await sender.outbox.replay().catch(() => undefined);
    stuck = false;
    await world.idle(HOUR_MS);
    sender.close();
    world.answer = (_key, commit) => commit();
    const other = await world.tab();
    await other.outbox.replay();
    expect(world.saved).toEqual([]);
    expect(other.outbox.refused()).toMatchObject([{ key: 'n1', error: { code: 'X_FORBIDDEN' } }]);
  });

  test('a refusal is said, taken off the screen, and lets the next write go', async () => {
    const off: string[] = [];
    let heard = 0;
    const { outbox, warned } = await tab({
      overlays: () => ({ settle: () => undefined, drop: (key) => off.push(key) }),
    });
    await outbox.enqueue(note('n1'));
    await outbox.enqueue(note('n2'));
    outbox.subscribe(() => {
      heard = outbox.refused().length;
    });
    full = true;
    world.answer = (key, commit) => (key === 'n1' ? problem(403, 'X_FORBIDDEN') : commit());
    await outbox.replay().catch(() => undefined);
    expect(warned).toEqual(['X_FORBIDDEN']);
    expect(outbox.refused().map(({ key }) => key)).toEqual(['n1']);
    expect(heard).toBe(1);
    expect(off).toEqual(['n1']);
    expect(world.saved).toEqual(['n2']);
  });

  test('a yes is shown, and never asked for twice, where the disk will not even forget the write', async () => {
    const shown: string[] = [];
    const { outbox } = await tab({
      overlays: () => ({ settle: (key) => shown.push(key), drop: () => undefined }),
    });
    await outbox.enqueue(note('n1'));
    await outbox.enqueue(note('n2'));
    stuck = true;
    await outbox.replay().catch(() => undefined);
    expect(shown).toEqual(['n1', 'n2']);
    await outbox.replay().catch(() => undefined);
    expect(world.posts.map(({ key }) => key)).toEqual(['n1', 'n2']);
    expect(outbox.size).toBe(0);
  });
});
