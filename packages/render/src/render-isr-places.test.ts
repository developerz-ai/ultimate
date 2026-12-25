// How many calls visitors leave open at a page store that hangs: the reads of the pages they ask for, and
// what the renders of those ask. Each keeps a connection for minutes after its visitor has gone, and a
// process has 256 for everything it fetches. And what the bound costs while nothing is wrong: nothing.

import { describe, expect, test } from 'bun:test';
import type { Pod, StoreCall, Upstream } from './render-isr-rules-fixture';
import {
  AGAIN_MS,
  everyTestDeployed,
  MINUTE,
  pagesOf,
  post,
  routesOf,
  STORE_MS,
  turns,
} from './render-isr-rules-fixture';

const world = everyTestDeployed();
/** Of the 256 a process has: 40 and 20 begun before an answer, and 10 that find out whether it is back. */
const CEILING = 70;
/** Lost before their number counts. */
const MOST = 80;
/** At a store that answers in between: past 80 a few more, every seven seconds. */
const PARTLY = 210;
const PAGES = pagesOf('blog', 300);

const begun = (call: string): number =>
  world().calls.begun.filter((one) => one.startsWith(call)).length;
const forget = (): void => {
  world().calls.begun.length = 0;
};

/** What the renders ask, and beside it one listing at a time. */
const RENDERS = CEILING + 1;

describe('what the visitors have open at a store that hangs', () => {
  test('five hundred pages asked for at once, everything hanging', async () => {
    const pod = world().pod();
    world().at.hangs.add('any');
    const crowd = pagesOf('blog', 500).map((page) => world().visit(pod, page));
    await world().pass(4 * STORE_MS);
    expect(world().calls.mostReads).toBeLessThanOrEqual(CEILING);
    expect(world().calls.most).toBeLessThanOrEqual(RENDERS);
    expect(crowd.every(({ saw, waitedMs }) => saw === 'miss' && waitedMs === STORE_MS)).toBe(true);
  });

  test.each<[string, Upstream]>([
    ['kept', 'well'],
    ['not to be kept', 'is not to be kept'],
  ])(
    'every page hanging, the store answering the question: ten a second for four minutes, %s',
    async (_what, upstream) => {
      const pod = world().pod();
      // Reads of a page, and its delete: an object that is not there is answered at once.
      world().at.hungObject = '/blog/';
      world().at.upstream = () => upstream;
      for (let at = 0; at < 2_400; at += 1) {
        world().visit(pod, `/blog/${at}`);
        await world().pass(100, 100);
      }
      expect(world().calls.mostReads).toBeLessThanOrEqual(CEILING);
      expect(world().calls.most).toBeLessThanOrEqual(RENDERS);
    },
    60_000,
  );

  test('found silent, it keeps nobody waiting for the reads others have under way', async () => {
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.hangs.add('any');
    world().visit(pod, '/blog/b');
    // The question is asked at 2 s, and has its 2 s until 4.
    await world().pass(3_000);
    for (let one = 0; one < 2; one += 1) world().visit(pod, '/blog/a');
    await world().pass(1_000);
    expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'miss', waitedMs: 0 });
  });

  test('every delete hanging, of pages that are not to be kept: the reads go on', async () => {
    const pod = world().pod();
    await world().now(pod, '/shop/a');
    world().at.hangs.add('delete');
    world().at.upstream = () => 'is not to be kept';
    for (let at = 0; at < 1_200; at += 1) {
      world().visit(pod, `/blog/${at}`);
      await world().pass(100, 100);
      expect((await world().now(pod, '/shop/a')).saw).not.toBe('miss');
    }
    expect(world().calls.most).toBeLessThanOrEqual(RENDERS);
  }, 60_000);

  // With a bound for all, one page that is asked for often would have taken every place of it.
  test.each<[string, Upstream]>([
    ['its page kept', 'well'],
    ['its page not to be kept', 'is not to be kept'],
  ])(
    'twenty objects that hang take no place from the others: %s',
    async (_what, upstream) => {
      routesOf({ tags: [post] });
      const pod = world().pod();
      await world().now(pod, '/blog/well');
      world().at.hungObject = '/blog/hung';
      world().at.upstream = (page) => (page.startsWith('/blog/hung') ? upstream : 'well');
      for (let tenth = 0; tenth < 3_000; tenth += 1) {
        for (let one = 0; one < 5; one += 1)
          world().visit(pod, `/blog/hung-${(tenth + one * 4) % 20}`);
        await world().pass(100, 100);
        expect(await world().now(pod, '/blog/well')).toMatchObject({ saw: 'hit', waitedMs: 0 });
      }
      // And what is new is kept.
      await world().now(pod, '/blog/new');
      expect((await world().now(pod, '/blog/new')).saw).toBe('hit');
      // Two each, and the one that is well.
      expect(world().calls.mostReads).toBeLessThanOrEqual(MOST);
      expect(world().calls.most).toBeLessThanOrEqual(RENDERS);
    },
    60_000,
  );

  // An answer to one page is none for the others, but it lets them ask: past 80 lost it is a few of them, every 7 s.
  test('a new page that hangs ten times a second beside one that is well: bounded', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().now(pod, '/blog/well');
    world().at.hungObject = '/blog/hung';
    for (let tenth = 0; tenth < 2_400; tenth += 1) {
      world().visit(pod, `/blog/hung-${tenth}`);
      world().visit(pod, '/blog/well');
      await world().pass(100, 100);
    }
    expect(world().calls.mostReads).toBeLessThanOrEqual(PARTLY);
  }, 60_000);

  // Eight of them wait for one of the two reads to end, and the store ends neither.
  test('ten on one page whose reads never come back: 2 s each', async () => {
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.hangs.add('get');
    const crowd = Array.from({ length: 10 }, () => world().visit(pod, '/blog/a'));
    await world().pass(4 * STORE_MS);
    expect(crowd.map(({ saw, waitedMs }) => [saw, waitedMs])).toEqual(
      Array(10).fill(['miss', STORE_MS]),
    );
    expect(world().calls.open.get('get')).toBe(2);
  });

  test('one object that hangs, asked for by a hundred a second, holds a dozen connections', async () => {
    const pod = world().pod();
    world().at.hungObject = '/blog/hung';
    for (let tenth = 0; tenth < 3_000; tenth += 1) {
      for (let one = 0; one < 10; one += 1) world().visit(pod, '/blog/hung');
      await world().pass(100, 100);
    }
    expect(world().calls.mostReads).toBeLessThanOrEqual(12);
  }, 60_000);
});

test('one page that cannot be written, asked for ten times a second: a dozen connections too', async () => {
  const pod = world().pod();
  // Fenced as any other, so each of its renders gets as far as the write.
  world().at.hangs.add('set');
  for (let tenth = 0; tenth < 2_900; tenth += 1) {
    world().visit(pod, '/blog/hung');
    await world().pass(100, 100);
  }
  expect(world().calls.open.get('set')).toBeLessThanOrEqual(12);
}, 60_000);

describe('a store that answers again, though the calls it lost never end', () => {
  const hits = async (pod: Pod, pages: readonly string[]): Promise<number> => {
    let count = 0;
    for (const page of pages) if ((await world().now(pod, page)).saw === 'hit') count += 1;
    return count;
  };

  test.each([16, 48, 200])(
    '%i reads lost: every page is a hit again within seconds',
    async (lost) => {
      routesOf({ tags: [post] });
      const pod = world().pod();
      await world().filled(pod, PAGES);
      world().at.hangs.add('get');
      for (const page of PAGES.slice(0, lost)) world().visit(pod, page);
      await turns();
      world().at.hangs.clear();
      await world().pass(STORE_MS);
      // The pages that were not asked for while it hung are hits at once.
      expect(await hits(pod, PAGES.slice(lost))).toBe(PAGES.length - lost);
      await world().pass(AGAIN_MS);
      expect(await hits(pod, PAGES)).toBe(PAGES.length);
    },
  );

  // Kept alive and cut on the way: whoever is handed one of them waits in vain, until they are used up.
  test.each([
    [48, 8],
    [54, 120],
  ])('%i connections dead in the pool: the same after %i s', async (dead, seconds) => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().filled(pod, PAGES);
    world().at.dead = dead;
    for (const page of PAGES.slice(0, 48)) world().visit(pod, page);
    for (let second = 0; second < seconds; second += 1) {
      for (let one = 0; one < 10; one += 1) world().visit(pod, PAGES[100 + one] ?? '');
      await world().pass(1_000);
    }
    expect(await hits(pod, PAGES)).toBe(PAGES.length);
  });

  test.each<StoreCall>(['set', 'sample'])(
    'sixty %ss lost: what is new is kept again',
    async (call) => {
      routesOf({ tags: [post] });
      const pod = world().pod();
      world().at.hangs.add(call);
      for (const page of PAGES.slice(0, 60)) world().visit(pod, page);
      await turns();
      world().at.hangs.clear();
      await world().pass(STORE_MS + AGAIN_MS);
      await world().filled(pod, PAGES);
      expect(await hits(pod, PAGES.slice(60))).toBe(PAGES.length - 60);
    },
  );

  // Begun while the store answered, so no limit on what is begun before an answer held them back.
  test.each([80, 160])(
    '%i reads under way when it stops: every page is a hit within seconds',
    async (lost) => {
      routesOf({ tags: [post] });
      const pod = world().pod();
      await world().filled(pod, PAGES);
      world().at.storeMs = 100;
      for (const page of PAGES.slice(0, 40)) world().visit(pod, page);
      await world().pass(90, 90);
      // They begin with the first answer, and it is the last.
      world().at.dead = lost;
      for (const page of PAGES.slice(40, 40 + lost)) world().visit(pod, page);
      await world().pass(100, 10);
      world().at.storeMs = 0;
      await world().pass(3 * STORE_MS + AGAIN_MS);
      expect(world().calls.open.get('get')).toBeGreaterThanOrEqual(lost);
      expect(await hits(pod, PAGES)).toBe(PAGES.length);
    },
  );

  test('ten seconds well and ten dead in turn, for ten minutes: used whenever it is well', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().filled(pod, PAGES);
    let hit = 0;
    let at = 0;
    for (let round = 0; round < 30; round += 1) {
      for (const dead of [true, false]) {
        world().at.hungObject = dead ? '/blog/' : undefined;
        for (let half = 0; half < 20; half += 1) {
          const seen = pagesOf('blog', 10).map((_, one) =>
            world().visit(pod, PAGES[(at + one) % 300] ?? ''),
          );
          at += 10;
          await world().pass(500);
          if (!dead) hit += seen.filter(({ saw }) => saw === 'hit').length;
        }
      }
    }
    expect(hit).toBeGreaterThan(3_000);
    expect(world().calls.mostReads).toBeLessThanOrEqual(PARTLY);
  }, 60_000);

  test('twenty deletes lost, then as many writes as there is room for: a delete is tried again', async () => {
    const pod = world().pod();
    world().at.upstream = () => 'is not to be kept';
    world().at.hangs.add('delete');
    for (const page of PAGES.slice(0, 20)) world().visit(pod, page);
    await world().pass(STORE_MS);
    world().at.upstream = () => 'well';
    world().at.hangs.clear();
    world().at.hangs.add('set');
    for (const page of PAGES.slice(100, 140)) world().visit(pod, page);
    await world().pass(STORE_MS);
    world().at.hangs.clear();
    world().at.upstream = () => 'is not to be kept';
    forget();
    await world().now(pod, '/blog/200');
    expect(begun('delete')).toBe(1);
  });

  test('outage upon outage: twice the same, and a few lost by each once eighty are', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().filled(pod, PAGES);
    for (let outage = 0; outage < 12; outage += 1) {
      world().at.hangs.add('get');
      for (const page of PAGES.slice(0, 200)) world().visit(pod, page);
      await turns();
      world().at.hangs.clear();
      await world().pass(STORE_MS + AGAIN_MS);
      if (outage < 2) expect(await hits(pod, PAGES.slice(200))).toBe(100);
      else await hits(pod, PAGES);
    }
    expect(world().calls.mostReads).toBeLessThanOrEqual(MOST + 16);
    // And as before once the first of them have ended.
    await world().pass(5 * MINUTE, 1_000);
    expect(await hits(pod, PAGES)).toBe(PAGES.length);
  });
});

describe('a crowd at a store that is well and slow', () => {
  test.each([1_100, 1_500])('of %i ms, ten on one page: a hit each', async (ms) => {
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.storeMs = ms;
    const crowd = Array.from({ length: 10 }, () => world().visit(pod, '/blog/a'));
    await world().pass(2 * ms, 50);
    expect(crowd.map(({ saw }) => saw)).toEqual(Array(10).fill('hit'));
  });

  test('and on a hundred pages: a hit each, after one answer or two', async () => {
    const pod = world().pod();
    const pages = PAGES.slice(0, 100);
    await world().filled(pod, pages);
    world().at.storeMs = 1_100;
    const crowd = pages.map((page) => world().visit(pod, page));
    await world().pass(2_200, 50);
    expect(crowd.filter(({ saw }) => saw === 'hit')).toHaveLength(100);
  });

  test('on three hundred pages: a hit each, after one answer to somebody else at most', async () => {
    const pod = world().pod('one', world().store, PAGES);
    await world().filled(pod, PAGES);
    world().at.storeMs = 100;
    const crowd = PAGES.map((page) => world().visit(pod, page));
    await world().pass(1_000, 50);
    expect(crowd.filter(({ saw }) => saw === 'hit')).toHaveLength(PAGES.length);
    expect(Math.max(...crowd.map(({ waitedMs }) => waitedMs))).toBe(200);
  });

  test('on one page: they share its reads, and a visitor who leaves takes none from the others', async () => {
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.storeMs = 100;
    world().at.hearsRequests = true;
    forget();
    const crowd = Array.from({ length: 200 }, () => world().visit(pod, '/blog/a'));
    // The one the shared read is made for first.
    crowd[2]?.leave();
    await world().pass(1_000, 50);
    expect(crowd.filter(({ saw }) => saw === 'hit').length).toBeGreaterThanOrEqual(199);
    expect(begun('get')).toBe(3);
  });

  test('whoever comes after a write of another process is not answered a read begun before it', async () => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.snapshots = true;
    world().at.hangs.add('get');
    const before = [world().visit(pod, '/blog/a'), world().visit(pod, '/blog/a')];
    await turns();
    world().at.hangs.clear();
    expect(world().write(world().pod('two'), 'v2', post).ended).toBe('not yet');
    await turns();
    const after = world().visit(pod, '/blog/a');
    await turns();
    expect(after.saw).toBe('nothing yet');
    world().land();
    await turns();
    expect(before.map(({ saw }) => saw)).toEqual(['hit', 'hit']);
    expect(after.saw).toBe('stale');
  });
});

describe('a listing that hangs', () => {
  test('is asked for once, however many pages are kept meanwhile', async () => {
    const pod = world().pod();
    world().at.hangs.add('paths');
    for (let second = 0; second < 240; second += 1) {
      await world().now(pod, `/blog/${second}`);
      await world().pass(1_000, 1_000);
    }
    expect(world().calls.open.get('paths')).toBe(1);
  });
});

describe('what the renders have open at a store that hangs for them alone', () => {
  test.each<[string, StoreCall]>([
    ['every page write', 'set'],
    ['the fence', 'sample'],
  ])(
    '%s: never more than seventy calls, and pages are kept again after it',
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
      expect(world().calls.most).toBeLessThanOrEqual(RENDERS);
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
