// The rules at the top of `render-isr.ts`, by letter, over every path a page is answered on:
// cold, fresh, stale, expired, busted, store down, store hanging, upstream hanging, eight hung pages
// of one route, rolled back. In fake time (`render-isr-rules-fixture.ts`).

import { describe, expect, spyOn, test } from 'bun:test';
import { describePages } from './registry';
import { isrController } from './render-isr';
import { isrKeyIn } from './render-isr-fixture';
import type { Pod, StoreCall, Visitor } from './render-isr-rules-fixture';
import {
  AGAIN_MS,
  everyTestDeployed,
  MINUTE,
  oldAsFresh,
  PURGE,
  pagesOf,
  post,
  REQUEST_MS,
  routesOf,
  STALE,
  STORE_MS,
  turns,
} from './render-isr-rules-fixture';
import type { RevalidateConfig } from './route';

const HOUR = 60 * MINUTE;
const world = everyTestDeployed();

describe('a: a copy that may be answered is the answer, at once', () => {
  /** Each leaves `/blog/a` with a copy of `v1`, and answers the process a visitor now asks. */
  const copies: [string, () => Promise<Pod>][] = [
    ['fresh', async () => world().pod()],
    [
      'marked stale by a bust',
      async () => {
        const pod = world().pod();
        world().write(pod, 'v2', post);
        await turns();
        return pod;
      },
    ],
    [
      'expired',
      async () => {
        const pod = world().pod();
        await world().pass(2 * MINUTE, MINUTE);
        return pod;
      },
    ],
    [
      'expired before this process began',
      async () => {
        await world().pass(2 * MINUTE, MINUTE);
        return world().pod();
      },
    ],
    [
      'rolled back to after three weeks',
      async () => {
        await world().now(world().pod('two'), '/blog/a');
        await world().pass(504 * HOUR, 24 * HOUR);
        return world().pod('one');
      },
    ],
    [
      'under a bust the store has not confirmed',
      async () => {
        const pod = world().pod();
        world().at.refuses.add('any');
        world().write(pod, 'v2', post);
        await turns();
        world().at.refuses.clear();
        return pod;
      },
    ],
  ];
  const upstreams = ['well', 'hangs', 'throws', 'answers 503'] as const;

  test.each(
    copies.flatMap(([name, arrange]) => upstreams.map((how) => [name, how, arrange] as const)),
  )('a copy that is %s, while the upstream %s', async (_name, how, arrange) => {
    await world().now(world().pod(), '/blog/a');
    const pod = await arrange();
    world().at.upstream = () => how;
    // Every second for longer than a render may take: the first visitor, and those behind a refresh.
    for (let second = 0; second < 40; second += 1) {
      const visitor = await world().now(pod, '/blog/a');
      expect(visitor).toMatchObject({ status: 200, waitedMs: 0 });
      expect(visitor.html).toStartWith('one v');
      await world().pass(1_000);
    }
  });

  test('a crowd on four hundred expired pages after a restart: every copy at once, four renders', async () => {
    const pages = pagesOf('blog', 400);
    await world().filled(world().pod(), pages);
    await world().pass(2 * MINUTE, MINUTE);
    world().at.renderMs = 200;
    const restarted = world().pod();
    const crowd = pages.map((page) => world().visit(restarted, page));
    await turns();
    await turns();
    expect(crowd.filter(({ html, waitedMs }) => html === 'one v1' && waitedMs === 0)).toHaveLength(
      400,
    );
    expect(world().running()).toBe(4);
  });
});

describe('b: every wait ends, and a shared place has an owner', () => {
  test.each<[string, StoreCall, number]>([
    ['store', 'any', STORE_MS],
    ['read', 'get', STORE_MS],
    ['fence', 'sample', STORE_MS],
    ['write', 'set', STORE_MS],
    ['listing', 'paths', 0],
  ])('cold: the %s hangs, and the visitor has the page after 2 s at most', async (_w, call, ms) => {
    world().at.hangs.add(call);
    const visitor = world().visit(world().pod(), '/blog/a');
    await world().pass(STORE_MS);
    expect(visitor).toMatchObject({ saw: 'miss', html: 'one v1', waitedMs: ms });
  });

  test('store hanging: nobody after the first waits for it, nor to find out whether it is back', async () => {
    const pod = world().pod();
    await world().now(pod, '/blog/a');
    world().at.hangs.add('any');
    world().visit(pod, '/blog/a');
    await world().pass(STORE_MS);
    for (let second = 0; second < 30; second += 1) {
      expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'miss', waitedMs: 0 });
      await world().pass(1_000);
    }
    world().at.hangs.clear();
    await world().pass(AGAIN_MS + STORE_MS);
    expect((await world().now(pod, '/blog/a')).saw).toBe('hit');
  });

  test('one object that hangs leaves the store to every other page', async () => {
    const pod = world().pod();
    await world().filled(pod, ['/blog/hung', '/blog/well']);
    world().at.hungObject = '/blog/hung';
    for (let round = 0; round < 3; round += 1) {
      const hung = world().visit(pod, '/blog/hung');
      await world().pass(1_000);
      expect((await world().now(pod, '/blog/well')).saw).toBe('hit');
      await world().pass(1_000);
      // The first of them waits; the store is not asked again for a page it has not answered for.
      expect(hung.waitedMs).toBe(round === 0 ? STORE_MS : 0);
      expect((await world().now(pod, '/blog/well')).saw).toBe('hit');
    }
  });

  test.each<[string, StoreCall, RevalidateConfig]>([
    ['the store', 'any', STALE],
    ['its fence', 'bump', STALE],
    ['its listing', 'paths', STALE],
    ['a mark', 'markStale', STALE],
    ['a delete', 'delete', PURGE],
  ])('busted: %s hangs, and the action has its answer after 2 s', async (_what, call, how) => {
    routesOf(how);
    const pod = world().pod();
    await world().filled(pod, pagesOf('blog', 40));
    world().at.hangs.add(call);
    const bust = world().write(pod, 'v2', post);
    await world().pass(STORE_MS);
    expect(bust).toEqual({ ended: 'reported', afterMs: STORE_MS });
  });

  test('upstream hanging, cold: 504 at the limit, and the next visitor leads a render of their own', async () => {
    const pod = world().pod();
    world().at.upstream = () => 'hangs';
    const first = world().visit(pod, '/blog/a');
    await world().pass(REQUEST_MS);
    expect(first.saw).toBe('504');
    world().at.upstream = () => 'well';
    expect((await world().now(pod, '/blog/a')).html).toBe('one v1');
  });

  const eightHung = (page: string): 'well' | 'hangs' =>
    /^\/shop\/\d/.test(page) ? 'hangs' : 'well';

  test('a bust of more pages than the store takes in 2 s is waited for while it goes on answering', async () => {
    const pod = world().pod();
    await world().filled(pod, pagesOf('blog', 400));
    world().at.storeMs = 500;
    const bust = world().write(pod, 'v2', post);
    await world().pass(10_000);
    expect(bust.ended).toBe('confirmed');
    expect(bust.afterMs).toBeGreaterThan(STORE_MS);
  });

  test('eight hung pages of one route: the pages of another are renewed as if they were not there', async () => {
    const pod = world().pod();
    const [hung, well] = [pagesOf('shop', 8), pagesOf('blog', 8)];
    await world().filled(pod, [...hung, ...well]);
    await world().pass(2 * MINUTE, MINUTE);
    world().at.upstream = eightHung;
    world().at.rows = 'v2';
    // Hung pages first, each time: they take back whatever place comes free.
    for (let second = 0; second < 3; second += 1) {
      await world().filled(pod, [...hung, ...well]);
      await world().pass(1_000);
    }
    for (const page of well)
      expect(await world().now(pod, page)).toMatchObject({ saw: 'hit', html: 'one v2' });
  });

  test('and so are the other pages of their own route, once each has run out of its time', async () => {
    const pod = world().pod();
    const [hung, well] = [pagesOf('shop', 8), ['/shop/well', '/shop/fine']];
    await world().filled(pod, [...hung, ...well]);
    await world().pass(2 * MINUTE, MINUTE);
    world().at.upstream = eightHung;
    world().at.rows = 'v2';
    const renewed = new Set<string>();
    for (let second = 0; second < 100; second += 1) {
      await world().filled(pod, hung);
      for (const page of well)
        if ((await world().now(pod, page)).html === 'one v2') renewed.add(page);
      await world().pass(1_000);
    }
    expect([...renewed].sort()).toEqual([...well].sort());
  });

  /** `count` pages of a route, cold and hung, each left by its visitor. */
  const leaveHung = async (pod: Pod, pages: readonly string[]): Promise<void> => {
    const crowd = pages.map((page) => world().visit(pod, page));
    await turns();
    for (const { leave } of crowd) leave();
    await turns();
  };
  /** A page of 5 s whose visitors have a second of patience: what the next one, later, is answered. */
  const slowPage = async (pod: Pod, page: string): Promise<Visitor> => {
    world().at.renderMs = 5_000;
    const visitor = world().visit(pod, page);
    await world().pass(1_000);
    visitor.leave();
    await world().pass(5_000);
    world().at.renderMs = 0;
    return world().now(pod, page);
  };

  test('eight hung pages everybody left: a slow page of another route is finished for the next visitor', async () => {
    const pod = world().pod();
    world().at.upstream = eightHung;
    // Under names no test before this one had: a page that ran out of its time gives way by itself.
    await leaveHung(
      pod,
      pagesOf('shop', 8).map((page) => `${page}-cold`),
    );
    expect((await slowPage(pod, '/blog/slow')).saw).toBe('hit');
  });

  test('and one of their own route, once they have run out of their time', async () => {
    const pod = world().pod();
    world().at.upstream = eightHung;
    for (let round = 0; round < 2; round += 1) {
      await leaveHung(pod, pagesOf('shop', 4));
      await world().pass(REQUEST_MS);
    }
    await leaveHung(pod, pagesOf('shop', 4));
    expect((await slowPage(pod, '/shop/slow')).saw).toBe('hit');
  });

  test('a hung page nobody waits for ends, in an app that gives its requests no deadline too', async () => {
    const pod = world().pod();
    world().at.upstream = eightHung;
    for (let round = 0; round < 2; round += 1) {
      const crowd = pagesOf('shop', 4).map((page) => world().visit(pod, page, false));
      await turns();
      for (const { leave } of crowd) leave();
      await world().pass(REQUEST_MS + 1_000);
      expect(crowd.map(({ html }) => html)).toEqual([
        'X_TIMEOUT',
        'X_TIMEOUT',
        'X_TIMEOUT',
        'X_TIMEOUT',
      ]);
    }
  });

  test('nor does a hung refresh hold its place there for ever', async () => {
    const pod = world().pod();
    const hung = pagesOf('shop', 4);
    await world().filled(pod, [...hung, '/shop/well']);
    await world().pass(2 * MINUTE, MINUTE);
    world().at.upstream = eightHung;
    world().at.rows = 'v2';
    for (const page of hung) world().visit(pod, page, false);
    await turns();
    await world().now(pod, '/shop/well');
    expect((await world().now(pod, '/shop/well')).saw).toBe('stale');
    await world().pass(REQUEST_MS);
    await world().now(pod, '/shop/well');
    expect(await world().now(pod, '/shop/well')).toMatchObject({ saw: 'hit', html: 'one v2' });
  });

  test('a write every tenth of a second does not free the places of the renders it made void', async () => {
    const pod = world().pod();
    const pages = pagesOf('blog', 40);
    await world().filled(pod, pages);
    world().at.renderMs = 1_000;
    let most = 0;
    for (let tenth = 0; tenth < 40; tenth += 1) {
      world().write(pod, `v${tenth}`, post);
      await world().filled(pod, pages);
      most = Math.max(most, world().running());
      await world().pass(100, 100);
    }
    expect(most).toBe(4);
  });
});

describe('c: after a write that was acknowledged, no older page is fresh again', () => {
  const outages: [string, readonly StoreCall[], 'refuses' | 'hangs'][] = [
    ['down', ['any'], 'refuses'],
    ['hanging', ['any'], 'hangs'],
    ['refusing its fence', ['bump'], 'refuses'],
    ['refusing its listing', ['paths'], 'refuses'],
    ['refusing every mark and delete', ['markStale', 'delete'], 'refuses'],
    ['hanging on a mark or a delete', ['markStale', 'delete'], 'hangs'],
  ];
  const modes: [string, RevalidateConfig][] = [
    ['stale', { tags: [post] }],
    ['purge', PURGE],
  ];
  const cases = outages.flatMap((outage) => modes.map((mode) => [...outage, ...mode] as const));
  test.each(cases)(
    'the store %s, asked %j, %s, under %s',
    async (_how, calls, kind, _mode, how) => {
      routesOf(how);
      const pod = world().pod();
      await world().now(pod, '/blog/a');
      for (const call of calls) world().at[kind].add(call);
      const bust = world().write(pod, 'v2', post);
      await world().pass(STORE_MS);
      expect(bust.ended).toBe('reported');
      const seen = [world().visit(pod, '/blog/a')];
      await world().pass(10_000);
      world().at[kind].clear();
      world().land();
      for (let half = 0; half < 24; half += 1) {
        seen.push(await world().now(pod, '/blog/a'));
        await world().pass(500);
      }
      expect(seen.filter(oldAsFresh(how))).toEqual([]);
      expect(seen.at(-1)).toMatchObject({ saw: 'hit', html: 'one v2' });
      // Told, and not only remembered here: the store has it for a process that remembers nothing.
      expect(oldAsFresh(how)(await world().now(world().pod(), '/blog/a'))).toBe(false);
    },
  );
});

describe('d: what is never stored', () => {
  const held = async (): Promise<unknown[]> =>
    world()
      .disk.paths()
      .map((path) => world().disk.get(path)?.html);

  test('a render whose limit has passed, whatever it ends with', async () => {
    const pod = world().pod();
    world().at.renderMs = 40_000;
    world().visit(pod, '/blog/a');
    await world().pass(MINUTE);
    expect(world().running()).toBe(0);
    expect(await held()).toEqual([]);
  });

  test("a render of another build: neither under this one's name, nor answered for it", async () => {
    await world().now(world().pod('one'), '/blog/a');
    const next = await world().now(world().pod('two'), '/blog/a');
    expect(next).toMatchObject({ saw: 'miss', html: 'two v1' });
    expect((await world().now(world().pod('one'), '/blog/a')).html).toBe('one v1');
    expect((await held()).sort()).toEqual(['one v1', 'two v1']);
  });

  test.each<[string, StoreCall | undefined, boolean]>([
    ['cold', undefined, false],
    ['stale', undefined, true],
    ['cold, the store refusing its fence', 'bump', false],
    ['cold, the store refusing its listing', 'paths', false],
    ['stale, the store refusing its fence', 'bump', true],
  ])('a render that began before a bust: %s', async (_path, refused, stale) => {
    routesOf({ tags: [post] });
    const pod = world().pod();
    if (stale) {
      await world().now(pod, '/blog/a');
      world().write(pod, 'v2', post);
      await turns();
    }
    world().at.renderMs = 1_000;
    const before = world().visit(pod, '/blog/a');
    await world().pass(500);
    if (refused !== undefined) world().at.refuses.add(refused);
    world().write(pod, 'v3', post);
    await world().pass(500);
    expect(await held()).not.toContain('one v2');
    if (!stale) expect(await held()).toEqual([]);
    expect(before.leased).toMatch(/s-maxage=0|no-store/);
  });
});

test('e: a hit asks the store once and renders nothing; one that answers at once costs no timer', async () => {
  const isr = isrController({ routes: describePages, buildId: 'one' });
  const key = isrKeyIn('/blog/a');
  await isr.serve(key, () => 'the page');
  await turns();
  const store = isr.store();
  const asked = (['get', 'set', 'delete', 'markStale', 'paths'] as const).map((name) =>
    spyOn(store, name),
  );
  const timers = spyOn(globalThis, 'setTimeout');
  const { state } = await isr.serve(key, () => expect.unreachable('a hit renders nothing'));
  expect(state).toBe('hit');
  expect(asked.map((one) => one.mock.calls.length)).toEqual([1, 0, 0, 0, 0]);
  expect(timers).not.toHaveBeenCalled();
  timers.mockRestore();
  for (const one of asked) one.mockRestore();
});
