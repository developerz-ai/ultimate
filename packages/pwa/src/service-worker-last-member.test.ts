// `personalPages: 'last-member'` on a device two members share: whose page offline shows. It is the
// member who ANSWERED last, however the copy of that answer ends. The mode's other rules are in
// `service-worker-pages.test.ts`, and what of it outlives the worker in `service-worker-member-note.test.ts`.

import { describe, expect, test } from 'bun:test';
import { openBody, pageOf, sharedDevice, turns } from './service-worker-last-member-fixture';

describe("personalPages: 'last-member', on a device two members share", () => {
  test('the next member’s first page is lost on its way: the one before is gone all the same', async () => {
    const { answer, offline, partitions } = await sharedDevice();
    const lost = openBody();
    await answer('/about', () => pageOf('ben', lost.body));
    lost.fail();
    await turns();
    expect(await offline('/feed')).toBe('bytes for /offline');
    expect(partitions().filter((name) => name.endsWith('~ana'))).toEqual([]);
  });

  test('and gone when that page is one the worker keeps no copy of', async () => {
    const { answer, offline, partitions } = await sharedDevice();
    // A pod of the build before: its page names files this device does not hold.
    await answer('/about', () => pageOf('ben', 'about ben', { 'x-ultimate-build': 'build-0' }));
    expect(await offline('/feed')).toBe('bytes for /offline');
    expect(partitions().filter((name) => name.endsWith('~ana'))).toEqual([]);
  });

  test('a worker the browser stopped and started goes by the first answer it hears', async () => {
    const { start, answer, offline, partitions } = await sharedDevice();
    start();
    expect(await offline('/feed')).toBe('the feed of ana');
    await answer('/about', () => pageOf('ben', openBody().body));
    expect(await offline('/feed')).toBe('bytes for /offline');
    expect(partitions()).toEqual(['x-pages-build-1~ben']);
  });

  test('a page whose body never ends keeps none of the member’s later pages out', async () => {
    const { answer, offline } = await sharedDevice();
    await answer('/about', () => pageOf('ben', openBody().body));
    await answer('/feed', () => pageOf('ben', 'the feed of ben'));
    expect(await offline('/feed')).toBe('the feed of ben');
  });

  test('an answer that names nobody removes nobody’s page', async () => {
    const { answer, offline } = await sharedDevice();
    await answer('/about', () => new Response('about us'));
    await answer(
      '/news',
      () => new Response('sign in', { headers: { 'cache-control': 'no-store' } }),
    );
    expect(await offline('/feed')).toBe('the feed of ana');
  });

  test('ana’s answer, asked for before ben’s and later than it, is not kept and removes nothing', async () => {
    const { answer, askLate, offline, partitions } = await sharedDevice();
    const { late, arrive } = await askLate('/news');
    await answer('/feed', () => pageOf('ben', 'the feed of ben'));
    arrive(pageOf('ana', 'the news of ana'));
    // The tab that asked still gets its answer.
    expect(await (await late).text()).toBe('the news of ana');
    await turns();
    expect(await offline('/news')).toBe('bytes for /offline');
    expect(await offline('/feed')).toBe('the feed of ben');
    expect(partitions()).toEqual(['x-pages-build-1~ben']);
  });

  test('ana’s copy, still being made when ben answers, ends in nothing', async () => {
    const { answer, offline, partitions } = await sharedDevice();
    const slow = openBody();
    await answer('/news', () => pageOf('ana', slow.body));
    await answer('/feed', () => pageOf('ben', 'the feed of ben'));
    slow.end();
    await turns();
    expect(await offline('/news')).toBe('bytes for /offline');
    expect(await offline('/feed')).toBe('the feed of ben');
    expect(partitions()).toEqual(['x-pages-build-1~ben']);
  });

  test('an offline read already waiting when ben answers does not end in ana’s page', async () => {
    const { sw, answer } = await sharedDevice();
    // Something for it to wait for.
    await answer('/news', () => pageOf('ana', openBody().body));
    sw.goOffline();
    const shown = sw.respond('/feed', true).then((response) => response.text());
    await turns();
    sw.goOnline();
    const lost = openBody();
    await answer('/about', () => pageOf('ben', lost.body));
    lost.fail();
    await turns();
    sw.advance(2_000);
    expect(await shown).toBe('bytes for /offline');
  });

  // The browser has found the page and not said so yet: the answer is read across a wait. By its end
  // the device may be hers again, and the page is still one of before.
  test.each([
    ['ben answers', ['ben']],
    ['the member signs out', [undefined]],
    ['the member signs out and in again', [undefined, 'ana']],
    ['ben answers, and then ana', ['ben', 'ana']],
  ] as const)(
    'an offline read that has found ana’s page as %s does not give it out',
    async (_when, meanwhile) => {
      const { sw, answer, pagesFor } = await sharedDevice();
      const hers = pagesFor('ana');
      const find = hers.match.bind(hers);
      let say: () => void = () => {};
      const asked = new Promise<void>((resolve) => {
        say = resolve;
      });
      let found: Response | undefined;
      hers.match = async (request, options) => {
        found = await find(request, options);
        await asked;
        return found;
      };
      sw.goOffline();
      const shown = sw.respond('/feed', true).then((response) => response.text());
      await turns();
      expect(await found?.clone().text()).toBe('the feed of ana');
      sw.goOnline();
      for (const next of meanwhile) {
        if (next === undefined) await sw.message({ type: 'clear-pages' });
        else await answer('/about', () => pageOf(next, `about ${next}`));
      }
      say();
      expect(await shown).toBe('bytes for /offline');
    },
  );

  test('signed out, an answer asked for before it brings no page back; the next sign-in is kept', async () => {
    const { sw, answer, askLate, offline, partitions } = await sharedDevice();
    const { late, arrive } = await askLate('/news');
    await sw.message({ type: 'clear-pages' });
    arrive(pageOf('ana', 'the news of ana'));
    await late;
    await turns();
    expect(partitions()).toEqual([]);
    expect(await offline('/news')).toBe('bytes for /offline');
    await answer('/feed', () => pageOf('ana', 'the feed of ana, again'));
    expect(await offline('/feed')).toBe('the feed of ana, again');
  });

  // Two listings: of the caches of members, and of every pages cache. Either may answer late, and then
  // with what the next member has opened meanwhile.
  test.each([0, 1, 2])(
    'signed out, the next member’s page is kept, listing %i late',
    async (late) => {
      const { sw, answer, offline } = await sharedDevice();
      let list: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        list = resolve;
      });
      let asked = 0;
      sw.listAfter(async () => {
        asked += 1;
        if (asked === late + 1) await held;
      });
      const left = sw.message({ type: 'clear-pages' });
      await answer('/feed', () => pageOf('ben', 'the feed of ben'));
      list();
      await left;
      await turns();
      expect(asked).toBe(3);
      expect(await offline('/feed')).toBe('the feed of ben');
    },
  );

  test('signed out and in again, the same member gets no page asked for before it', async () => {
    const { sw, answer, askLate, offline } = await sharedDevice();
    const { late, arrive } = await askLate('/news');
    await sw.message({ type: 'clear-pages' });
    await answer('/feed', () => pageOf('ana', 'the feed of ana, again'));
    arrive(pageOf('ana', 'the news of before'));
    // The tab that asked still gets its answer.
    expect(await (await late).text()).toBe('the news of before');
    await turns();
    expect(await offline('/news')).toBe('bytes for /offline');
    expect(await offline('/feed')).toBe('the feed of ana, again');
    // Asked for since, it is kept.
    await answer('/news', () => pageOf('ana', 'the news of today'));
    expect(await offline('/news')).toBe('the news of today');
  });

  // Every step between an answer and its partition is one the other event can fall into.
  test('a sign-out or the next member, at any step of ana’s answer, leaves nothing of hers', async () => {
    for (let step = 0; step < 30; step += 1) {
      const out = await sharedDevice();
      const last = await out.askLate('/news');
      last.arrive(pageOf('ana', 'the news of ana'));
      for (let turn = 0; turn < step; turn += 1) await Promise.resolve();
      await out.sw.message({ type: 'clear-pages' });
      await turns();
      expect([step, out.partitions()]).toEqual([step, []]);

      const next = await sharedDevice();
      const hers = await next.askLate('/news');
      const his = await next.askLate('/feed');
      hers.arrive(pageOf('ana', 'the news of ana'));
      for (let turn = 0; turn < step; turn += 1) await Promise.resolve();
      his.arrive(pageOf('ben', 'the feed of ben'));
      await turns();
      expect([step, next.partitions()]).toEqual([step, ['x-pages-build-1~ben']]);
      expect(await next.offline('/feed')).toBe('the feed of ben');
    }
  });

  test('a partition the browser would not remove is not read either', async () => {
    const { sw, answer, offline, partitions } = await sharedDevice();
    sw.caches.delete = () => {
      throw new DOMException('the disk is full', 'UnknownError');
    };
    await answer('/about', () => pageOf('ben', 'about ben'));
    expect(partitions()).toContain('x-pages-build-1~ana');
    expect(await offline('/feed')).toBe('bytes for /offline');
    // His own are kept all the same.
    expect(await offline('/about')).toBe('about ben');
  });

  // The cache of before is hers by its member, and still on the disk: it is not the one she has now.
  test.each([
    ['ben was here', 'ben'],
    ['she signed out', undefined],
  ] as const)(
    'nor when ana is back after %s: she gets the pages of since, and no other',
    async (_when, between) => {
      const { sw, start, answer, offline, pagesFor } = await sharedDevice();
      sw.caches.delete = () => {
        throw new DOMException('the disk is full', 'UnknownError');
      };
      if (between !== undefined) await answer('/about', () => pageOf(between, 'about ben'));
      else await expect(sw.message({ type: 'clear-pages' })).rejects.toThrow('the disk is full');
      await answer('/news', () => pageOf('ana', 'the news of ana'));
      expect([...pagesFor('ana').entries.keys()].join()).toContain('/feed');
      const shown = async () => [await offline('/feed'), await offline('/news')];
      expect(await shown()).toEqual(['bytes for /offline', 'the news of ana']);
      start();
      expect(await shown()).toEqual(['bytes for /offline', 'the news of ana']);
      // And the worker started since keeps on with the cache she has.
      await answer('/about', () => pageOf('ana', 'about ana'));
      expect(await shown()).toEqual(['bytes for /offline', 'the news of ana']);
    },
  );
});
