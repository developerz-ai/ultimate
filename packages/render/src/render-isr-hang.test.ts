// What a page store that hangs is left holding. A call it never answers keeps its connection long after
// anybody waits for it, and a process has 256 of those for everything it fetches: so what the busts have
// open is counted here, whatever is written, however long it lasts.

import { describe, expect, test } from 'bun:test';
import { isrKeyIn } from './render-isr-fixture';
import type { StoreCall } from './render-isr-rules-fixture';
import {
  AGAIN_MS,
  everyTestDeployed,
  item,
  MINUTE,
  oldAsFresh,
  PURGE,
  pagesOf,
  post,
  routesOf,
  STALE,
  STORE_MS,
  turns,
} from './render-isr-rules-fixture';
import type { RevalidateConfig } from './route';

const world = everyTestDeployed();
/** Of the 256 a process has. */
const CEILING = 64;
const AT_ONCE = 32;
const PAGES = pagesOf('blog', 300);

const begun = (call: string): number =>
  world().calls.begun.filter((one) => one.startsWith(call)).length;
const questions = (): number => begun('get x-does-the-store-answer');
/** Pages the store would still answer as fresh, but for their age. */
const unmarked = (): number =>
  world()
    .disk.paths()
    .filter((key) => world().disk.get(key)?.stale === false).length;
const forget = (): void => {
  world().calls.begun.length = 0;
};

describe('what the busts have open at a store that hangs', () => {
  test.each<[string, readonly StoreCall[]]>([
    ['every call', ['any']],
    ['a mark or a delete', ['markStale', 'delete']],
    ['every write, the reads answering', ['set', 'markStale', 'delete', 'bump']],
    ['the fence', ['bump']],
    ['the listing', ['paths']],
  ])(
    '%s: never more than 64 calls, with a write every second for three minutes',
    async (_what, calls) => {
      const pod = world().pod('one', world().store, PAGES);
      await world().filled(pod, PAGES);
      for (const call of calls) world().at.hangs.add(call);
      for (let second = 0; second < 180; second += 1) {
        world().write(pod, 'v2', post);
        await world().pass(1_000, 1_000);
      }
      expect(world().calls.most).toBeLessThanOrEqual(CEILING);
    },
    60_000,
  );

  test('a hundred writes in one second: the same', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.hangs.add('any');
    const writes = Array.from({ length: 100 }, () => world().write(pod, 'v2', post));
    await world().pass(MINUTE);
    expect(world().calls.most).toBeLessThanOrEqual(CEILING);
    expect(new Set(writes.map(({ ended }) => ended))).toEqual(new Set(['reported']));
  });

  test('it is asked whether it answers, a few times and then once a minute, and nothing besides', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.hangs.add('any');
    world().write(pod, 'v2', post);
    await world().pass(2 * STORE_MS);
    forget();
    await world().pass(60 * MINUTE, 1_000);
    expect(world().calls.begun.length).toBe(questions());
    expect(questions()).toBeLessThanOrEqual(8 + 60);
  });

  test('no page is begun once one of a telling was waited for in vain: the rest is owed', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.hangs.add('markStale').add('delete');
    forget();
    world().write(pod, 'v2', post);
    await world().pass(STORE_MS + 1_000);
    expect(begun('markStale') + begun('delete')).toBe(AT_ONCE);
    expect((await world().now(pod, '/blog/299')).saw).toBe('stale');
  });

  test('back again, it is told of each page once, though what hung before never comes back', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.hangs.add('any');
    world().write(pod, 'v2', post);
    await world().pass(5 * MINUTE, 1_000);
    world().at.hangs.clear();
    forget();
    // A minute at most to notice, for a store that gives no sign of its own.
    await world().pass(MINUTE + 2 * AGAIN_MS, 1_000);
    expect(begun('markStale')).toBe(PAGES.length);
    for (const page of ['/blog/0', '/blog/299']) {
      const next = await world().now(world().pod(), page);
      expect(oldAsFresh(STALE)(next)).toBe(false);
    }
    const again = world().write(pod, 'v3', post);
    await world().pass(1_000, 50);
    expect(again.ended).toBe('confirmed');
  });

  test('and at once when it answers what it was asked before', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.hangs.add('any');
    world().write(pod, 'v2', post);
    // Long before the next question is due.
    await world().pass(4 * MINUTE + 10_000, 1_000);
    world().at.hangs.clear();
    world().land();
    await world().pass(1_000);
    expect(unmarked()).toBe(0);
  });

  test('it went silent in the middle of a telling: the pages lost there are told too, once it is back', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.storeMs = 100;
    world().write(pod, 'v2', post);
    await world().pass(500, 50);
    world().at.hangs.add('any');
    await world().pass(MINUTE);
    // Back on connections of its own: what hung stays so.
    world().at.hangs.clear();
    world().at.storeMs = 0;
    await world().pass(MINUTE + 2 * AGAIN_MS);
    expect(unmarked()).toBe(0);
    expect(world().held()).toBeGreaterThan(0);
  });

  test('the fence of one tag that hangs is asked once a minute, and the busts of another are told', async () => {
    const pod = world().pod();
    await world().filled(pod, ['/blog/a', '/shop/a']);
    // Its tag's fence, which is asked for by a list of one.
    world().at.hungObject = 'post';
    for (let minute = 0; minute < 10; minute += 1) {
      world().write(pod, 'v2', post);
      await world().pass(MINUTE, 1_000);
      expect(world().held()).toBeLessThanOrEqual(minute + 2);
    }
    const other = world().write(pod, 'v2', item);
    await turns();
    expect(other.ended).toBe('confirmed');
    // Nor does it keep the pages of its own tag fresh for a process that heard nothing.
    expect((await world().now(world().pod(), '/blog/a')).saw).toBe('stale');
  });

  test('one object that hangs is asked once a minute, and costs the busts of the others nothing', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    const pages = pagesOf('blog', 100);
    await world().filled(pod, pages);
    world().at.hungObject = '/blog/50';
    world().write(pod, 'v2', post);
    await world().pass(10 * MINUTE, 1_000);
    expect(world().held()).toBeLessThanOrEqual(11);
    for (const page of pages) if (page !== '/blog/50') await world().now(pod, page);
    await world().pass(1_000);
    world().write(pod, 'v3', post);
    await world().pass(500, 50);
    expect(unmarked()).toBe(1);
  });
});

describe('calls that are never answered, the store being well for every new one', () => {
  /** The next `count` calls of these names go to connections that died. */
  const lose = async (count: number, calls: readonly StoreCall[], run: () => void) => {
    for (const call of calls) world().at.hangs.add(call);
    run();
    for (let step = 0; step < 200 && world().held() < count; step += 1) await world().pass(10, 10);
    for (const call of calls) world().at.hangs.delete(call);
  };

  test.each<[string, RevalidateConfig, StoreCall]>([
    ['marks', STALE, 'markStale'],
    ['deletes', PURGE, 'delete'],
  ])('thirty-two %s lost: their pages are told a minute later', async (_what, how, call) => {
    routesOf(how);
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    await lose(AT_ONCE, [call], () => void world().write(pod, 'v2', post));
    await world().pass(MINUTE + 3 * AGAIN_MS, 1_000);
    expect(unmarked()).toBe(0);
  });

  test('one fence lost: its tag is confirmed after a minute, not when the dead call ends', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    await lose(1, ['bump'], () => void world().write(pod, 'v2', post));
    await world().pass(MINUTE + 3 * AGAIN_MS, 1_000);
    await world().now(pod, '/blog/a');
    await world().pass(1_000);
    expect((await world().now(pod, '/blog/a')).saw).toBe('hit');
  });

  test('outage after outage in the middle of a bust: five minutes after the last, busts go out', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    for (let outage = 0; outage < 4; outage += 1) {
      world().at.storeMs = 50;
      world().write(pod, 'v2', post);
      await world().pass(200, 50);
      world().at.hangs.add('any');
      await world().pass(20_000, 1_000);
      world().at.hangs.clear();
      await world().pass(2 * MINUTE, 1_000);
    }
    world().at.storeMs = 0;
    await world().pass(5 * MINUTE + 2 * AGAIN_MS, 1_000);
    expect(unmarked()).toBe(0);
    const next = world().write(pod, 'v3', post);
    await world().pass(1_000, 50);
    expect(next.ended).toBe('confirmed');
  });
});

describe('what the renders have open at a store that hangs for them alone', () => {
  test.each<[string, StoreCall]>([
    ['every page write', 'set'],
    ['the fence', 'sample'],
  ])(
    '%s: a bound under the 256 a process has, and pages are kept again after it',
    async (_w, call) => {
      routesOf({ tags: [post], ttl: '1m' });
      const pod = world().pod('one', world().store, PAGES);
      await world().filled(pod, PAGES);
      await world().pass(2 * MINUTE, MINUTE);
      world().at.hangs.add(call);
      for (let second = 0; second < 120; second += 1) {
        for (let one = 0; one < 10; one += 1) {
          world().visit(pod, PAGES[(second * 10 + one) % PAGES.length] ?? '/blog/0');
        }
        await world().pass(1_000, 500);
      }
      // What was begun within the two seconds before the bound was reached comes on top.
      expect(world().calls.most).toBeLessThanOrEqual(128 + 40);
      world().at.hangs.delete(call);
      // The dead calls never end: their places come back all the same.
      await world().pass(5 * MINUTE + 2 * AGAIN_MS, 1_000);
      await world().now(pod, '/blog/0');
      await world().pass(1_000);
      expect((await world().now(pod, '/blog/0')).saw).toBe('hit');
    },
    60_000,
  );
});

describe('a store that refuses', () => {
  test('is asked one question before it is told again, not everything it is owed', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.refuses.add('any');
    world().write(pod, 'v2', post);
    await world().pass(AGAIN_MS - 1_000, 100);
    forget();
    await world().pass(MINUTE);
    expect(world().calls.begun.length).toBe(questions());
    expect(questions()).toBeLessThanOrEqual(MINUTE / AGAIN_MS);
    world().at.refuses.clear();
    await world().pass(2 * AGAIN_MS);
    expect((await world().now(world().pod(), '/blog/3')).saw).toBe('stale');
  });

  // Each refusal counted as an answer: an action over a thousand pages waited half a minute.
  test('slowly keeps an action for 2 s, however many pages it has', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.refuses.add('any');
    world().at.refuseMs = 900;
    const bust = world().write(pod, 'v2', post);
    await world().pass(40_000, 100);
    expect(bust).toEqual({ ended: 'reported', afterMs: STORE_MS });
  });
});

describe('while the store is asked whether it answers', () => {
  test('one object that hangs takes no copy and no place from another page', async () => {
    const pod = world().pod();
    await world().filled(pod, ['/blog/hung', '/blog/well']);
    world().at.storeMs = 50;
    world().at.hungObject = '/blog/hung';
    world().at.upstream = () => 'answers 503';
    world().visit(pod, '/blog/hung');
    await world().pass(STORE_MS, 10);
    const well = world().visit(pod, '/blog/well');
    world().at.upstream = () => 'well';
    const cold = world().visit(pod, '/blog/cold');
    await world().pass(300, 10);
    expect(well).toMatchObject({ saw: 'hit', status: 200 });
    // And a page rendered meanwhile is kept.
    expect(cold.leased).toContain('public');
    const again = world().visit(pod, '/blog/cold');
    await world().pass(300, 10);
    expect(again.saw).toBe('hit');
  });

  test.each<[string, RevalidateConfig]>([
    ['purge', PURGE],
    ['past its `maxStale`', { tags: [post], ttl: '1m', maxStale: '1m' }],
  ])('a visitor waits 2 s once, not for each call in turn: %s, expired', async (_w, how) => {
    routesOf(how);
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    await world().pass(61 * MINUTE, MINUTE);
    for (const call of ['set', 'delete', 'markStale'] as const) world().at.hangs.add(call);
    const visitor = world().visit(pod, '/blog/a');
    await world().pass(10_000);
    expect(visitor).toMatchObject({ saw: 'miss', status: 200, waitedMs: STORE_MS });
  });

  test('a page that hangs is not asked for again by each of its visitors', async () => {
    const pod = world().pod();
    await world().now(pod, '/blog/hung');
    world().at.hungObject = '/blog/hung';
    const first = world().visit(pod, '/blog/hung');
    await world().pass(STORE_MS);
    expect(first.waitedMs).toBe(STORE_MS);
    forget();
    for (let tenth = 0; tenth < 40; tenth += 1) {
      expect(await world().now(pod, '/blog/hung')).toMatchObject({ saw: 'miss', waitedMs: 0 });
      await world().pass(100, 100);
    }
    expect(begun('get')).toBe(questions());
    // Asked again after 5 s: the object may be well by then, on a connection of its own.
    world().at.hungObject = undefined;
    await world().pass(1_000);
    expect((await world().now(pod, '/blog/hung')).saw).toBe('hit');
  });
});

describe('a store that is well', () => {
  test('and slow: busts that come together have their turn, and every page is told', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.storeMs = 100;
    const writes = [1, 2, 3, 4].map(() => world().write(pod, 'v2', post));
    await world().pass(10_000, 50);
    expect(writes.map(({ ended }) => ended)).toEqual(Array(4).fill('confirmed'));
    expect(world().calls.most).toBeLessThanOrEqual(AT_ONCE);
    expect(unmarked()).toBe(0);
  });
});

test('`markStale` waits 2 s for a store that refuses slowly, though it is asked twice', async () => {
  const pod = world().pod();
  await world().now(pod, '/blog/a');
  world().at.refuses.add('any');
  world().at.refuseMs = 1_500;
  let ended = '';
  pod.isr.markStale(isrKeyIn('/blog/a')).catch((error: { code: string }) => {
    ended = error.code;
  });
  await world().pass(STORE_MS);
  expect(ended).toBe('X_TIMEOUT');
});
