// What a bust the store has not confirmed does, beyond rule c of `render-isr-rules.test.ts`: who is
// told again and how often, and what a read, a write or a render that was under way meanwhile may
// still do.

import { describe, expect, test } from 'bun:test';
// why: the scope a store may hear, `db()`'s transaction, is one of these.
import { AsyncLocalStorage } from 'node:async_hooks';
import { ctxOf, runWithContext } from '@ultimat3/core';
import type { BuildPages } from './render-isr-builds';
import { storeBusts } from './render-isr-busts';
import { storePulse } from './render-isr-calls';
import { isrKeyIn } from './render-isr-fixture';
import {
  AGAIN_MS,
  everyTestDeployed,
  MINUTE,
  oldAsFresh,
  PURGE,
  pagesOf,
  post,
  routesOf,
  STORE_MS,
  turns,
} from './render-isr-rules-fixture';
import type { IsrStore } from './render-isr-store';
import { memoryIsrStore } from './render-isr-store';
import type { RevalidateConfig } from './route';

const world = everyTestDeployed();
const modes: [string, RevalidateConfig][] = [
  ['stale', { tags: [post] }],
  ['purge', PURGE],
];

describe('a bust the store has not confirmed', () => {
  test('nobody asks for the page meanwhile: the store is told all the same', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().filled(pod, pagesOf('blog', 40));
    world().at.refuses.add('any');
    world().write(pod, 'v2', post);
    await world().pass(10 * MINUTE, 1_000);
    world().at.refuses.clear();
    await world().pass(AGAIN_MS);
    for (const page of pagesOf('blog', 40)) {
      expect((await world().now(world().pod(), page)).saw).toBe('stale');
    }
    // And told once: a page rendered since is left alone.
    await world().pass(1_000);
    await world().pass(10 * AGAIN_MS);
    expect((await world().now(pod, '/blog/0')).saw).toBe('hit');
  });

  test('one page the store cannot take down costs the others nothing', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().filled(pod, ['/blog/hung', '/blog/a', '/blog/b']);
    world().at.hungObject = '/blog/hung';
    world().write(pod, 'v2', post);
    await world().pass(STORE_MS);
    await world().filled(pod, ['/blog/a', '/blog/b']);
    for (let second = 0; second < 30; second += 1) {
      await world().pass(1_000);
      expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'hit', html: 'one v2' });
      expect(await world().now(pod, '/blog/b')).toMatchObject({ saw: 'hit', html: 'one v2' });
    }
  });

  test.each([
    ['with a fence', true],
    ['without one', false],
  ])(
    'a page of before the write that lands long after it, in a store %s',
    async (_what, fenced) => {
      routesOf({ tags: [post] });
      const pod = world().pod('one', fenced ? world().store : world().unfenced);
      world().at.hangs.add('set');
      const visitor = world().visit(pod, '/blog/a');
      await world().pass(STORE_MS);
      expect(visitor).toMatchObject({ saw: 'miss', html: 'one v1', leased: 'private, no-store' });
      world().at.hangs.clear();
      world().write(pod, 'v2', post);
      await world().pass(1_000);
      world().land();
      await turns();
      expect(
        oldAsFresh({ tags: [post] })(
          await world().now(
            world().pod('one', fenced ? world().store : world().unfenced),
            '/blog/a',
          ),
        ),
      ).toBe(false);
    },
  );

  test.each(modes)(
    'a copy the store was still handing over when the write came: %s',
    async (_m, how) => {
      routesOf(how);
      const pod = world().pod();
      await world().now(pod, '/blog/a');
      world().at.snapshots = true;
      world().at.hangs.add('get');
      const visitor = world().visit(pod, '/blog/a');
      await turns();
      const bust = world().write(pod, 'v2', post);
      await world().pass(1_000);
      expect(bust.ended).toBe('confirmed');
      world().at.hangs.clear();
      world().land();
      await turns();
      expect(visitor.saw).not.toBe('nothing yet');
      expect(oldAsFresh(how)(visitor)).toBe(false);
    },
  );

  // Nothing is owed any more by the time the copy arrives, and no newer bust has come.
  test.each(modes)(
    'a copy asked for before the bust was confirmed, and handed over after: %s',
    async (_m, how) => {
      routesOf(how);
      const pod = world().pod();
      await world().now(pod, '/blog/a');
      world().at.snapshots = true;
      for (const call of ['markStale', 'delete', 'get'] as const) world().at.hangs.add(call);
      const bust = world().write(pod, 'v2', post);
      await turns();
      const visitor = world().visit(pod, '/blog/a');
      await turns();
      world().at.hangs.clear();
      world().land('markStale');
      world().land('delete');
      await turns();
      expect(bust.ended).toBe('confirmed');
      expect(visitor.saw).toBe('nothing yet');
      world().land('get');
      await turns();
      expect(visitor.saw).not.toBe('nothing yet');
      expect(oldAsFresh(how)(visitor)).toBe(false);
    },
  );

  // A full disk. Taken for a page that may be older than a write, the copy was marked, which is a write
  // too, and then deleted: and with the upstream down its visitors got the error.
  test('a store that refuses every write keeps the copy it has, for as long as that lasts', async () => {
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.refuses.add('set').add('markStale');
    await world().pass(2 * MINUTE, MINUTE);
    for (let minute = 0; minute < 5; minute += 1) {
      expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'stale', html: 'one v1' });
      await world().pass(MINUTE);
    }
    world().at.upstream = () => 'answers 503';
    expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'stale', status: 200 });
  });

  test('a store that hears the request it is asked in: told, and written, when that is long over', async () => {
    routesOf({ tags: [post] });
    world().at.hearsRequests = true;
    const pod = world().pod();
    // Rendered for a visitor who has left by the time the page is there to be kept.
    world().at.renderMs = 1_000;
    const left = world().visit(pod, '/blog/a');
    await turns();
    left.leave();
    await world().pass(1_000);
    expect((await world().now(pod, '/blog/a')).saw).toBe('hit');
    // Or while the store is asked what fences it, others still waiting for the page.
    world().at.renderMs = 0;
    world().at.storeMs = 500;
    const [gone, stays] = [world().visit(pod, '/blog/b'), world().visit(pod, '/blog/b')];
    await world().pass(600);
    gone.leave();
    await world().pass(2_000);
    expect(stays).toMatchObject({ saw: 'miss', html: 'one v1' });
    expect(stays.leased).toContain('public');
    // A write whose visitor hangs up while the store is being told.
    const tab = new AbortController();
    const bust = runWithContext(ctxOf({ signal: tab.signal }), () =>
      world().write(pod, 'v2', post),
    );
    await world().pass(500);
    tab.abort();
    await world().pass(3_000);
    expect(bust.ended).toBe('confirmed');
    world().at.storeMs = 0;
    // And one whose request ends before the store is back.
    const action = new AbortController();
    world().at.refuses.add('any');
    runWithContext(ctxOf({ signal: action.signal }), () => world().write(pod, 'v3', post));
    await turns();
    action.abort();
    world().at.refuses.clear();
    await world().pass(AGAIN_MS);
    expect((await world().now(world().pod(), '/blog/a')).saw).toBe('stale');
  });

  test('a visitor who joins a render of before a mark, once its write has hung, is not answered it', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    world().at.hangs.add('set');
    const first = world().visit(pod, '/blog/a');
    await turns();
    // `markStale` alone: a bust would have ended the flight, and nobody could join it.
    world().at.rows = 'v2';
    await pod.isr.markStale(isrKeyIn('/blog/a'));
    const joiner = world().visit(pod, '/blog/a');
    await world().pass(3 * STORE_MS);
    expect([first.html, first.leased]).toEqual(['one v1', 'private, no-store']);
    expect(joiner.html).toBe('one v2');
  });

  test.each(modes)(
    "the other build's copy: a write while the store is down reaches it: %s",
    async (_m, how) => {
      routesOf(how);
      await world().now(world().pod('one'), '/blog/a');
      const next = world().pod('two');
      await world().now(next, '/blog/a');
      world().at.refuses.add('any');
      world().write(next, 'v2', post);
      await world().pass(MINUTE);
      world().at.refuses.clear();
      await world().pass(AGAIN_MS);
      const back = world().pod('one');
      expect(oldAsFresh(how)(await world().now(back, '/blog/a'))).toBe(false);
      expect(await world().now(back, '/blog/a')).toMatchObject({ saw: 'hit', html: 'one v2' });
    },
  );
});

test("the other build's copy of a page marked by itself, while the store is down: told once it is back", async () => {
  routesOf({ tags: [post] });
  await world().now(world().pod('one'), '/blog/a');
  const next = world().pod('two');
  await world().now(next, '/blog/a');
  world().at.refuses.add('any');
  let ended = '';
  next.isr.markStale(isrKeyIn('/blog/a')).catch((error: Error) => {
    ended = error.message;
  });
  await world().pass(MINUTE);
  expect(ended).toContain('refused');
  world().at.refuses.clear();
  await world().pass(2 * AGAIN_MS);
  expect((await world().now(world().pod('one'), '/blog/a')).saw).toBe('stale');
  expect((await world().now(world().pod('two'), '/blog/a')).saw).toBe('stale');
});

test("nor is it settled by its own build's copy while the listing alone is refused", async () => {
  routesOf({ tags: [post] });
  await world().now(world().pod('one'), '/blog/a');
  const next = world().pod('two');
  await world().now(next, '/blog/a');
  world().at.refuses.add('paths');
  next.isr.markStale(isrKeyIn('/blog/a')).catch(() => undefined);
  await world().pass(4 * AGAIN_MS);
  world().at.refuses.clear();
  await world().pass(2 * AGAIN_MS);
  expect((await world().now(world().pod('one'), '/blog/a')).saw).toBe('stale');
});

describe('a page marked by itself', () => {
  test('is fresh again once it is rendered, though the listing for the other builds is refused', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.refuses.add('paths');
    let said: unknown;
    void pod.isr.markStale(isrKeyIn('/blog/a')).then((held) => (said = held));
    await turns();
    expect(said).toBe(true);
    expect((await world().now(pod, '/blog/a')).saw).toBe('stale');
    for (let half = 0; half < 20; half += 1) {
      await world().pass(30_000, 1_000);
      expect((await world().now(pod, '/blog/a')).saw).toBe('hit');
    }
    world().at.refuses.clear();
    await world().pass(2 * AGAIN_MS);
    // Confirmed, so the store is listed no more.
    world().calls.begun.length = 0;
    await world().pass(5 * MINUTE, 1_000);
    expect(world().calls.begun).toEqual([]);
  });

  test('is confirmed after 2 s though the listing takes longer, and that marks the others', async () => {
    routesOf({ tags: [post] });
    await world().now(world().pod('one'), '/blog/a');
    const next = world().pod('two');
    await world().now(next, '/blog/a');
    world().at.hangs.add('paths');
    let said: unknown;
    void next.isr.markStale(isrKeyIn('/blog/a')).then(
      (held) => (said = held),
      () => (said = 'reported'),
    );
    await world().pass(STORE_MS);
    expect(said).toBe(true);
    await world().pass(1_000);
    world().at.hangs.clear();
    world().land('paths');
    await turns();
    expect((await world().now(world().pod('one'), '/blog/a')).saw).toBe('stale');
  });
});

// A confirmation is of what came before it: the bust behind it may have failed by then.
describe('one bust confirmed while a newer one is not', () => {
  /** The books alone, over a store whose listing waits for `list`, and refuses while `down`. */
  function books() {
    const at = { down: false };
    const listing: (() => void)[] = [];
    const disk = memoryIsrStore();
    const asked = async <T>(answer: () => T): Promise<T> =>
      at.down ? Promise.reject(new TypeError('refused')) : answer();
    const store: IsrStore = {
      ...disk,
      markStale: (path) => asked(() => disk.markStale(path)),
      delete: (path) => asked(() => disk.delete(path)),
    };
    const pages: BuildPages = {
      store,
      held: async () => {
        await asked(() => undefined);
        await new Promise<void>((land) => listing.push(land));
        return { mine: [], others: [] };
      },
      shared: store,
    };
    const pulse = storePulse(store);
    const busts = storeBusts({ pages, pulse, purges: () => false, ownedBy: () => () => true });
    const owes = (): boolean => busts.owes('/blog/a', [post], busts.count());
    return { at, busts, owes, list: () => listing.splice(0).map((land) => land()) };
  }

  test('of a tag', async () => {
    const { at, busts, owes, list } = books();
    const first = busts.bust([post]);
    await turns();
    at.down = true;
    await busts.bust([post]).catch(() => undefined);
    list();
    await first;
    expect(owes()).toBe(true);
    at.down = false;
    await world().pass(AGAIN_MS);
    list();
    await turns();
    expect(owes()).toBe(false);
  });

  test('of a page', async () => {
    const { at, busts, owes, list } = books();
    const first = busts.mark('/blog/a');
    await turns();
    at.down = true;
    await busts.mark('/blog/a').catch(() => undefined);
    list();
    await first;
    expect(owes()).toBe(true);
    at.down = false;
    await world().pass(AGAIN_MS);
    list();
    await turns();
    expect(owes()).toBe(false);
  });
});

test('a page a bust is owed for goes, though a write of it since says that none came', async () => {
  const disk = memoryIsrStore();
  const at = { down: true };
  const store: IsrStore = {
    ...disk,
    markStale: async (path) =>
      at.down ? Promise.reject(new TypeError('refused')) : disk.markStale(path),
    delete: async (path) =>
      at.down ? Promise.reject(new TypeError('refused')) : disk.delete(path),
  };
  const pages: BuildPages = { store, held: async () => ({ mine: [], others: [] }), shared: store };
  const pulse = storePulse(store);
  const busts = storeBusts({ pages, pulse, purges: () => false, ownedBy: () => undefined });
  disk.set({ path: '/a', html: 'v1', hash: '', generatedAt: 0, ttlMs: null, stale: false });
  await busts.mark('/a').catch(() => undefined);
  busts.doubt('/a', async () => true);
  at.down = false;
  await world().pass(AGAIN_MS);
  expect(disk.get('/a')?.stale).toBe(true);
});

test('the listing for the other builds is owed until it was made, and no longer', async () => {
  const at = { down: true, listed: 0 };
  const disk = memoryIsrStore();
  const held = async () => {
    at.listed += 1;
    return at.down ? Promise.reject(new TypeError('refused')) : { mine: [], others: [] };
  };
  const pages: BuildPages = { store: disk, held, shared: disk };
  const pulse = storePulse(disk);
  const busts = storeBusts({ pages, pulse, purges: () => false, ownedBy: () => undefined });
  await busts.mark('/a');
  at.down = false;
  await world().pass(2 * AGAIN_MS);
  expect(at.listed).toBe(2);
  // Told again of something else, the store is not listed for it.
  busts.doubt('/b', async () => false);
  await world().pass(2 * AGAIN_MS);
  expect(busts.owes('/b', [], busts.count())).toBe(false);
  expect(at.listed).toBe(2);
});

// The write in doubt came after the bust, the copy the listing found may not have.
test('a bust under way takes a page down, though a write of it in doubt says that none came since', async () => {
  const disk = memoryIsrStore();
  const listing = Promise.withResolvers<void>();
  const held = async () => {
    await listing.promise;
    return { mine: ['/a'], others: [] };
  };
  const pages: BuildPages = { store: disk, held, shared: disk };
  const pulse = storePulse(disk);
  const busts = storeBusts({ pages, pulse, purges: () => false, ownedBy: () => () => true });
  disk.set({ path: '/a', html: 'v1', hash: '', generatedAt: 0, ttlMs: null, stale: false });
  const bust = busts.bust([post]);
  await turns();
  busts.doubt('/a', async () => true);
  listing.resolve();
  await bust;
  expect(disk.get('/a')?.stale).toBe(true);
});

// A store over `db()` runs in the transaction it is asked in, and refuses one that has ended: told again
// from there, a bust made in a transaction would never have been confirmed.
test('a bust is told again outside the scope it was made in', async () => {
  const scope = new AsyncLocalStorage<{ over: boolean }>();
  const disk = memoryIsrStore();
  const at = { down: true };
  const refusing = async <T>(answer: () => T): Promise<T> => {
    const over = scope.getStore()?.over === true;
    return at.down || over ? Promise.reject(new TypeError('refused')) : answer();
  };
  const store: IsrStore = {
    ...disk,
    markStale: (path) => refusing(() => disk.markStale(path)),
    delete: (path) => refusing(() => disk.delete(path)),
  };
  const held = async () => ({ mine: [], others: [] });
  const pages: BuildPages = { store, held, shared: store };
  const pulse = storePulse(store);
  const busts = storeBusts({ pages, pulse, purges: () => false, ownedBy: () => undefined });
  const transaction = { over: false };
  await scope.run(transaction, () => busts.mark('/blog/a').catch(() => undefined));
  transaction.over = true;
  at.down = false;
  await world().pass(AGAIN_MS);
  expect(busts.owes('/blog/a', [], busts.count())).toBe(false);
});
