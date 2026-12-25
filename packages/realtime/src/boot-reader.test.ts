// The boot of an app no island of which reads the outbox. It carries none, so what is pinned here is
// the write an earlier build left on the disk: its page fetches the outbox and delivers it, once.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { rescope } from '@ultimat3/core';
import { CLIENT_PERSIST_META } from '@ultimat3/core/page';
import { bootPage } from './boot';
import { bootReader, outboxFetcher } from './boot-reader';
import { holdFirstPaint } from './first-paint-hold';
import { resetPage, signal } from './hooks-fixture';
import { type LocalStore, memoryLocalStore } from './local-store-idb';
import type { QueuedMutation } from './offline-queue-store';
import { queuedAs } from './offline-queue-store';
import { seatedOutbox } from './outbox-slot';
import { installedPage, pageRealtime } from './page-store';
import { installRealtime } from './reactivity';
import { useMutation } from './use-mutation';
import { useOutbox } from './use-outbox';

const DISK = Symbol.for('ultimate.local-store');

afterEach(() => {
  Reflect.deleteProperty(globalThis, DISK);
  resetPage();
  rescope(null);
});

function seatDisk(disk: LocalStore): LocalStore {
  Object.defineProperty(globalThis, DISK, { value: Promise.resolve(disk), configurable: true });
  return disk;
}

const left = (key: string, over: Partial<QueuedMutation> = {}): QueuedMutation => ({
  ...queuedAs(1, { key, name: 'likePost', input: { id: 'p1' }, at: 1 }),
  ...over,
});

const leave = (disk: LocalStore, scope: string, ...puts: readonly QueuedMutation[]) =>
  disk.writeQueue(scope, { puts, deletes: [], nextSeq: 9 });

const drain = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** The reader's boot for `u1`, and how often it asked for the outbox. */
async function boot(): Promise<{ readonly asked: () => number }> {
  let asked = 0;
  await bootReader(
    () => {
      asked += 1;
    },
    { principal: 'u1' },
  );
  await drain();
  return { asked: () => asked };
}

describe("the reader's boot", () => {
  test('is a boot: the runtime, the records back from the disk, and no outbox', async () => {
    seatDisk(memoryLocalStore());
    const { asked } = await boot();
    expect(installedPage('useQuery').store).toBeDefined();
    await pageRealtime().booted;
    expect(seatedOutbox()).toBeUndefined();
    expect(asked()).toBe(0);
  });

  test.each([
    ['still to send', {}],
    ['on the wire when its page went', { status: 'inflight', faultedAt: 1 }],
  ] as const)('a write %s asks for the outbox, once', async (_what, over) => {
    await leave(seatDisk(memoryLocalStore()), 'p:u1', left('a', over), left('b', { seq: 2 }));
    expect((await boot()).asked()).toBe(1);
  });

  test('one the server refused for good asks for nothing: no page of this app shows it', async () => {
    const error = { code: 'X_FORBIDDEN', cause: 'no', fix: 'ask' };
    await leave(seatDisk(memoryLocalStore()), 'p:u1', left('a', { status: 'failed', error }));
    expect((await boot()).asked()).toBe(0);
  });

  test('one of a principal that left is wiped with its queue, and asks for nothing', async () => {
    const disk = seatDisk(memoryLocalStore());
    await leave(disk, 'p:u2', left('a'));
    expect((await boot()).asked()).toBe(0);
    expect(await disk.queue('p:u2')).toBeUndefined();
  });

  test('a hook the build never saw has the outbox fetched as it is made, not at its first write', async () => {
    seatDisk(memoryLocalStore());
    const { asked } = await boot();
    installRealtime({ signal });
    useMutation({ name: 'likePost' });
    await drain();
    expect(asked()).toBe(1);
    useOutbox();
    useMutation({ name: 'likePost', local: () => undefined });
    await drain();
    expect(asked()).toBe(1);
  });

  test('what only follows an outbox asks for none: the first paint, a socket, a reset', async () => {
    seatDisk(memoryLocalStore());
    const { asked } = await boot();
    await holdFirstPaint();
    expect(seatedOutbox()).toBeUndefined();
    resetPage();
    expect(asked()).toBe(0);
  });

  test('the outbox it asked for opens on the same page, holding what was left', async () => {
    rescope('u1');
    await leave(seatDisk(memoryLocalStore()), 'p:u1', left('a'));
    await boot();
    const { store } = installedPage('before');
    await bootPage();
    const outbox = seatedOutbox();
    await outbox?.ready;
    expect(outbox?.pending().map((entry) => entry.key)).toEqual(['a']);
    expect(installedPage('after').store).toBe(store);
  });
});

// A reload inside the persister's 250 ms came back with the write queued and the row it changed gone.
describe('a queued write is on the disk with the rows it was made over', () => {
  const page = globalThis as { document?: unknown };

  test.each([
    ['the boot with the outbox', () => bootPage()],
    [
      "the outbox fetched to a page of the reader's boot",
      async () => {
        await bootReader(() => undefined);
        await bootPage();
      },
    ],
  ] as const)('through %s', async (_what, open) => {
    rescope('u1');
    const disk = seatDisk(memoryLocalStore());
    page.document = {
      querySelector: (selector: string) =>
        selector.includes(CLIENT_PERSIST_META) ? { content: 'posts' } : null,
    };
    const opened = open();
    delete page.document; // read as the boot starts; without one the outbox arms no listeners
    await opened;
    installedPage('adopt').store.adopt('posts', { p1: { id: 'p1', likeCount: 2 } });
    await seatedOutbox()?.enqueue({ key: 'a', name: 'likePost', input: { id: 'p1' } });
    // No wait: this is what a reload right after the write finds.
    expect((await disk.queue('p:u1'))?.mutations.map(({ key }) => key)).toEqual(['a']);
    expect((await disk.rows('p:u1')).get('posts')).toEqual({ p1: { id: 'p1', likeCount: 2 } });
  });
});

// The rule is the page's, whichever boot it was served: what a person typed does not outlive them here.
describe('a change of principal within the page wipes what the one before had queued', () => {
  const error = { code: 'X_FORBIDDEN', cause: 'no', fix: 'ask' };

  test.each([
    ['the boot with the outbox', () => bootPage()],
    ["the reader's boot", () => bootReader(() => undefined)],
  ] as const)('with %s', async (_what, open) => {
    rescope('u1');
    const disk = seatDisk(memoryLocalStore());
    await leave(disk, 'p:u1', left('refused', { status: 'failed', error }), left('unsent'));
    await open();
    await drain();
    expect((await disk.queue('p:u1'))?.mutations).toHaveLength(2);
    // Another tab of the next one, with the outbox: what it queues meanwhile is not this page's.
    await leave(disk, 'p:u2', left('theirs'));
    rescope('u2');
    await drain();
    expect(await disk.queue('p:u1')).toBeUndefined();
    expect((await disk.queue('p:u2'))?.mutations.map(({ key }) => key)).toEqual(['theirs']);
  });

  test('a sign-out is one, and a disk that refuses the wipe is said, not thrown', async () => {
    rescope('u1');
    const disk = seatDisk(memoryLocalStore());
    await leave(disk, 'p:u1', left('unsent'));
    await bootReader(() => undefined);
    rescope(null);
    await drain();
    expect(await disk.queue('p:u1')).toBeUndefined();

    rescope('u1');
    const refuses = new Error('the disk is full');
    seatDisk(Object.assign(memoryLocalStore(), { wipe: () => Promise.reject(refuses) }));
    const said = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      rescope('u2');
      await drain();
      expect(said).toHaveBeenCalledWith(refuses);
    } finally {
      said.mockRestore();
    }
  });
});

test('the boot with the outbox opens one and not two, however often it runs', async () => {
  rescope('u1');
  seatDisk(memoryLocalStore());
  const ran = bootPage();
  await bootPage();
  const first = seatedOutbox();
  await ran;
  expect(first).toBeDefined();
  expect(seatedOutbox()).toBe(first);
});

describe('the script it adds', () => {
  const page = globalThis as { document?: unknown };
  const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  afterEach(() => {
    delete page.document;
    if (own !== undefined) Object.defineProperty(globalThis, 'navigator', own);
  });

  let last: { onerror?: () => void } = {};

  /** A page with this network, and the `src` of each script added to its head. */
  function pageThatIs(onLine: boolean): string[] {
    const added: string[] = [];
    page.document = {
      createElement: () => ({ src: '' }),
      head: {
        append: (script: { readonly src: string; onerror?: () => void }) => {
          added.push(script.src);
          last = script;
        },
      },
    };
    Object.defineProperty(globalThis, 'navigator', { value: { onLine }, configurable: true });
    return added;
  }

  test('online it is added at once', () => {
    const added = pageThatIs(true);
    outboxFetcher('/_x/assets/page-boot/a.js')();
    expect(added).toEqual(['/_x/assets/page-boot/a.js']);
  });

  test('offline it waits for the network, and is added once', () => {
    const added = pageThatIs(false);
    outboxFetcher('/_x/assets/page-boot/a.js')();
    expect(added).toEqual([]);
    globalThis.dispatchEvent(new Event('online'));
    globalThis.dispatchEvent(new Event('online'));
    expect(added).toEqual(['/_x/assets/page-boot/a.js']);
  });

  test('one that did not arrive is asked for again when the network is back', () => {
    const added = pageThatIs(true);
    outboxFetcher('/a.js')();
    last.onerror?.();
    expect(added).toHaveLength(1);
    globalThis.dispatchEvent(new Event('online'));
    expect(added).toEqual(['/a.js', '/a.js']);
  });
});
