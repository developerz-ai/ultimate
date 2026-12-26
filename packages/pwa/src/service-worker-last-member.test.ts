// `personalPages: 'last-member'` on a device two members share: whose page offline shows. It is the
// member who ANSWERED last, however the copy of that answer ends. The mode's other rules are in
// `service-worker-pages.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { ServiceWorkerConfig } from './service-worker';
import { generateServiceWorker } from './service-worker';
import { config, swHarness } from './service-worker-harness-fixture';
import type { PwaRoute } from './strategies';

const lastMember: ServiceWorkerConfig = {
  ...config,
  offline: { ...config.offline, personalPages: 'last-member' },
};
const routes: readonly PwaRoute[] = [
  { path: '/feed', surface: 'app', mode: 'stream', offline: 'runtime' },
  { path: '/about', surface: 'site', mode: 'isr', offline: 'runtime' },
  { path: '/news', surface: 'site', mode: 'ssr', offline: 'runtime' },
];

/** A body whose first part has arrived, and whose end is the test's to choose. */
function openBody(): { readonly body: ReadableStream<Uint8Array>; end(): void; fail(): void } {
  let control: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      control = controller;
      controller.enqueue(new TextEncoder().encode('first chunk'));
    },
  });
  return {
    body,
    end: () => control?.close(),
    fail: () => control?.error(new TypeError('the connection was lost')),
  };
}

/** Every step the harness has is a promise, so a count of turns is all of them, on any runner. */
const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((done) => setTimeout(done, 0));
};

const pageOf = (member: string, body: BodyInit, headers: Record<string, string> = {}): Response =>
  new Response(body, {
    headers: { 'cache-control': 'private, no-store', 'x-ultimate-scope': member, ...headers },
  });

/** A device with ana's `/feed` on it, and what any page answers next. */
async function sharedDevice() {
  const sw = swHarness();
  sw.load(generateServiceWorker(routes, lastMember, 'build-1').source);
  await sw.install();
  const answer = async (path: string, page: () => Response | Promise<Response>): Promise<void> => {
    sw.answerWith((request) =>
      new URL(request.url).pathname === path ? Promise.resolve(page()) : undefined,
    );
    await sw.respond(path);
    await turns();
  };
  /** A request on its way, and its answer whenever the test says. */
  const askLate = async (path: string) => {
    let arrive: (page: Response) => void = () => {};
    sw.answerWith(
      () =>
        new Promise<Response>((resolve) => {
          arrive = resolve;
        }),
    );
    const late = sw.respond(path);
    await turns();
    return { late, arrive };
  };
  const offline = async (path: string): Promise<string> => {
    sw.goOffline();
    const shown = sw.respond(path, true).then((response) => response.text());
    await turns();
    // Past the longest an offline reader waits for a copy still being made.
    sw.advance(2_000);
    const text = await shown;
    sw.goOnline();
    return text;
  };
  const partitions = (): string[] => [...sw.caches.keys()].filter((name) => name.includes('~'));
  await answer('/feed', () => pageOf('ana', 'the feed of ana'));
  expect(await offline('/feed')).toBe('the feed of ana');
  return { sw, answer, askLate, offline, partitions };
}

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

  test('a worker the browser stopped and started knows no member, and the first answer names one', async () => {
    const { sw, answer, offline, partitions } = await sharedDevice();
    sw.load(generateServiceWorker(routes, lastMember, 'build-1').source);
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

  // The browser has found the page and not said so yet: the answer is read across a wait.
  test.each([
    ['ben answers', 'ben'],
    ['the member signs out', undefined],
  ] as const)(
    'an offline read that has found ana’s page as %s does not give it out',
    async (_when, next) => {
      const { sw, answer } = await sharedDevice();
      const hers = sw.caches.get('x-pages-build-1~ana');
      if (hers === undefined) return expect.unreachable('ana’s page is not on the device');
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
      if (next === undefined) await sw.message({ type: 'clear-pages' });
      else await answer('/about', () => pageOf(next, 'about ben'));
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
    const { sw, answer, offline } = await sharedDevice();
    sw.caches.delete = () => {
      throw new DOMException('the disk is full', 'UnknownError');
    };
    await answer('/about', () => pageOf('ben', 'about ben'));
    expect(sw.caches.has('x-pages-build-1~ana')).toBe(true);
    expect(await offline('/feed')).toBe('bytes for /offline');
  });
});
