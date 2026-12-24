// An online write that failed: did it land? A queued one says so (`mayHaveLanded`), and an online one
// said nothing, so an app that offered "send again" after a 500 made the write twice. Answers are real
// responses read by the page's own transport; the server here saves before it fails, as a real one can.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { rescope } from '@ultimat3/core/page';
import { pageHarness, resetPage } from './hooks-fixture';
import { mayHaveLanded } from './index';
import { type LocalStore, memoryLocalStore } from './local-store-idb';
import { OUTBOX_KEY, type OutboxEntry } from './outbox-slot';
import { localOutbox, type PageOutbox } from './page-outbox';
import type { InstalledPage } from './page-store';
import type { LocalTx } from './record-tx';
import { type MutatorLike, useMutation } from './use-mutation';

let fetching: { mockRestore(): void } | undefined;

afterEach(() => {
  fetching?.mockRestore();
  resetPage();
  // The principal a case signed in as: signing in as the same one again is no change.
  Reflect.deleteProperty(globalThis, Symbol.for('ultimate.client'));
});

/** What `mutate` rejects with when the server answers this. The page has no outbox. */
async function refusal(answer: () => Response | Promise<never>): Promise<unknown> {
  pageHarness();
  fetching = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    answer()) as unknown as typeof fetch);
  return useMutation({ name: 'addNote' })({ text: 'milk' }).then(
    () => expect.unreachable('the write was refused, and resolved'),
    (error: unknown) => error,
  );
}

const problem = (status: number, code: string): Response =>
  Response.json({ code, status, cause: 'c', fix: 'x' }, { status });

const lost = (): Promise<never> => Promise.reject(new TypeError('fetch failed'));

/** What `mutate` rejects with on a page whose outbox is over `local`, once `answer` had the POST. */
async function unqueued(
  answer: () => Response | Promise<never>,
  mutator: MutatorLike = { name: 'addNote' },
  seat: (page: InstalledPage) => PageOutbox | undefined = () => outboxOver(memoryLocalStore()),
): Promise<unknown> {
  const { page } = pageHarness();
  const outbox = seat(page);
  if (outbox !== undefined) {
    Object.defineProperty(globalThis, OUTBOX_KEY, { value: outbox, configurable: true });
    await outbox.ready;
  }
  fetching = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    answer()) as unknown as typeof fetch);
  return useMutation(mutator)({ text: 'milk' }).then(
    (value) => ({ resolved: value }),
    (error: unknown) => error,
  );
}

const outboxOver = (local: LocalStore, maxQueued?: number): PageOutbox =>
  localOutbox({
    local,
    principal: () => 'u1',
    warn: () => undefined,
    overlays: () => undefined,
    ...(maxQueued === undefined ? {} : { maxQueued }),
  });

const fullDisk = (): LocalStore => {
  const local = memoryLocalStore();
  return {
    kind: 'indexeddb',
    rows: (scope) => local.rows(scope),
    write: (scope, puts, deletes) => local.write(scope, puts, deletes),
    queue: (scope) => local.queue(scope),
    writeQueue: () => Promise.reject(new DOMException('full', 'QuotaExceededError')),
    wipe: (scope) => local.wipe(scope),
    wipeOthers: (keep) => local.wipeOthers(keep),
  };
};

// The server has it, or may have: the error is the queue's or the merge's own, and says nothing of that.
describe('mayHaveLanded: a write that was sent, and then failed in the page', () => {
  test('its answer was lost, and the disk is full', async () => {
    const error = await unqueued(lost, undefined, () => outboxOver(fullDisk()));
    expect(error).toMatchObject({ name: 'QuotaExceededError' });
    expect(mayHaveLanded(error)).toBe(true);
  });

  test('its answer was lost, and the queue is at its ceiling', async () => {
    let outbox: PageOutbox | undefined;
    const error = await unqueued(
      async () => {
        await outbox?.enqueue({ key: 'other', name: 'other', input: {} });
        return lost();
      },
      undefined,
      () => {
        outbox = outboxOver(memoryLocalStore(), 1);
        return outbox;
      },
    );
    expect(error).toMatchObject({ code: 'X_OFFLINE_QUEUE_FULL' });
    expect(mayHaveLanded(error)).toBe(true);
  });

  test('its answer was lost, and another person signed in meanwhile', async () => {
    const error = await unqueued(() => {
      rescope('somebody-else');
      return lost();
    });
    expect(error).toMatchObject({ code: 'X_OFFLINE_QUEUE_ABANDONED' });
    expect(mayHaveLanded(error)).toBe(true);
  });

  test('it was saved, and the custom merge answered no row', async () => {
    const merges = {
      name: 'addNote',
      local(tx: LocalTx, input: { readonly text: string }) {
        tx['note']?.update('n1', () => ({ text: input.text }));
      },
      conflict: { kind: 'custom', merge: () => undefined },
    } as unknown as MutatorLike;
    const row = { note: { n1: { id: 'n1', text: 'milk' } } };
    const error = await unqueued(
      () => Response.json({ data: null, records: row }, { headers: { 'x-ultimate-records': '1' } }),
      merges,
      (page) => {
        page.store.adopt('note', { n1: { id: 'n1', text: 'a' } });
        return undefined;
      },
    );
    expect(error).toMatchObject({ code: 'X_REBASE_CONFLICT' });
    expect(mayHaveLanded(error)).toBe(true);
  });

  test('it was saved, and the records of its answer cannot be read', async () => {
    const error = await unqueued(() =>
      Response.json({ records: 7 }, { headers: { 'x-ultimate-records': '1' } }),
    );
    expect(mayHaveLanded(error)).toBe(true);
  });

  test('but not one the browser never let out: it was offline, and the disk is full', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: false },
      configurable: true,
    });
    try {
      const error = await unqueued(lost, undefined, () => outboxOver(fullDisk()));
      expect(error).toMatchObject({ name: 'QuotaExceededError' });
      expect(mayHaveLanded(error)).toBe(false);
    } finally {
      if (real !== undefined) Object.defineProperty(globalThis, 'navigator', real);
    }
  });
});

describe('a write queued after its answer was lost', () => {
  /** What the outbox is handed by `mutate`, on a page whose boot seats it only after the POST. */
  async function handed(onLine: boolean): Promise<OutboxEntry | undefined> {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { onLine }, configurable: true });
    let entry: OutboxEntry | undefined;
    const late = {
      ...outboxOver(memoryLocalStore()),
      enqueue: async (made: OutboxEntry) => {
        entry = made;
      },
    };
    try {
      await unqueued(
        () => {
          Object.defineProperty(globalThis, OUTBOX_KEY, { value: late, configurable: true });
          return lost();
        },
        undefined,
        () => undefined,
      );
    } finally {
      if (real !== undefined) Object.defineProperty(globalThis, 'navigator', real);
    }
    return entry;
  }

  test('says when it was sent: its key is remembered from then', async () => {
    const before = Date.now();
    const { faultedAt } = (await handed(true)) ?? {};
    expect(faultedAt).toBeGreaterThanOrEqual(before);
    expect(faultedAt).toBeLessThanOrEqual(Date.now());
  });

  test('says nothing of the kind when the browser was offline: it never left', async () => {
    expect(await handed(false)).not.toHaveProperty('faultedAt');
  });
});

describe('mayHaveLanded: a write the page cannot call unsaved', () => {
  const IN_DOUBT: readonly (readonly [string, () => Response | Promise<never>])[] = [
    ['a handler that threw, before or after its commit', () => problem(500, 'X_INTERNAL')],
    ['a request the server gave up on', () => problem(504, 'X_TIMEOUT')],
    ['a failure replayed under the key', () => problem(500, 'X_IDEMPOTENCY_REPLAYED_FAILURE')],
    ["a gateway's 502", () => new Response('bad gateway', { status: 502 })],
    ["a proxy's 408", () => new Response('late', { status: 408 })],
    ['a 2xx nobody can read', () => new Response('<h1>hello</h1>', { status: 200 })],
    ['no answer at all', () => Promise.reject(new TypeError('fetch failed'))],
  ];
  for (const [what, answer] of IN_DOUBT) {
    test(what, async () => {
      expect(mayHaveLanded(await refusal(answer))).toBe(true);
    });
  }

  const REFUSED: readonly (readonly [string, () => Response])[] = [
    ['an input the server would not take', () => problem(422, 'X_INPUT_INVALID')],
    ['a denial', () => problem(403, 'X_FORBIDDEN')],
    ['a duplicate row', () => problem(409, 'X_DB_UNIQUE_VIOLATION')],
    ['a rate limit', () => problem(429, 'X_RATE_LIMITED')],
    ["a proxy's own 413", () => new Response('too large', { status: 413 })],
  ];
  for (const [what, answer] of REFUSED) {
    test(`not ${what}: the server said no`, async () => {
      expect(mayHaveLanded(await refusal(answer))).toBe(false);
    });
  }

  test('nor anything that is no refusal of a write', () => {
    for (const other of [undefined, null, 'no', new TypeError('x'), { status: 500 }]) {
      expect(mayHaveLanded(other)).toBe(false);
    }
  });
});
