// A page has one copy, the one answered last, in whatever order the copies end and whatever their
// `Vary` names. And of a copy that has ended the worker remembers nothing.

import { heapStats } from 'bun:jsc';
import { describe, expect, test } from 'bun:test';
import type { ServiceWorkerConfig } from './service-worker';
import { generateServiceWorker } from './service-worker';
import { config, SW_ORIGIN, SwRequest, swHarness } from './service-worker-harness-fixture';
import { openBody, pageOf, turns } from './service-worker-last-member-fixture';
import type { PwaRoute } from './strategies';

const ROUTES: readonly PwaRoute[] = [
  { path: '/about', surface: 'site', mode: 'isr', offline: 'runtime' },
  { path: '/terms', surface: 'site', mode: 'isr', offline: 'precache' },
  { path: '/posts/:id', surface: 'site', mode: 'isr', offline: 'runtime', dynamic: true },
];

type PersonalPages = 'never' | 'last-member';

async function device(personalPages: PersonalPages = 'never', realm = {}) {
  const sw = swHarness();
  const offline = { ...config.offline, personalPages };
  const app: ServiceWorkerConfig = { ...config, offline };
  const start = (): void => sw.load(generateServiceWorker(ROUTES, app, 'build-1').source, realm);
  start();
  await sw.install();
  const about = (language: string, path = '/about'): SwRequest =>
    new SwRequest(path, { headers: { 'accept-language': language } });
  /** A page asked in a language and answered at once; its copy ends when its body does. */
  const answer = async (
    language: string,
    body: BodyInit,
    headers: Record<string, string> = {},
    path = '/about',
  ) => {
    sw.answerWith(() => new Response(body, { headers }));
    await sw.respond(about(language, path));
    await turns();
  };
  const offlineIn = async (language: string): Promise<string> => {
    sw.goOffline();
    const shown = sw.respond(about(language), true).then((page) => page.text());
    await turns();
    sw.advance(2_000);
    return shown;
  };
  return { sw, start, install: sw.install, answer, offlineIn };
}

const BY_LANGUAGE = { vary: 'Accept-Encoding, Accept-Language' };

type Told = { readonly in: string; readonly headers: Record<string, string> };
const ENGLISH: Told = { in: 'en', headers: BY_LANGUAGE };
const FRENCH: Told = { in: 'fr', headers: BY_LANGUAGE };
const FOR_ALL: Told = { in: 'fr', headers: {} };

describe('a page has one copy, the one answered last', () => {
  test.each([
    ['in another language', ENGLISH, FRENCH],
    ['in the same language', ENGLISH, ENGLISH],
    ['that varies by nothing', ENGLISH, FOR_ALL],
    ['that varies by more', FOR_ALL, ENGLISH],
  ] as const)(
    'after a later answer %s, whichever of the two bodies ends last and whoever asks',
    async (_what, first, then) => {
      for (const slow of [true, false]) {
        const { sw, answer, offlineIn } = await device();
        const older = openBody();
        await answer(first.in, slow ? older.body : 'the older', first.headers);
        await answer(then.in, 'the later', then.headers);
        older.end();
        await turns();
        const shown = [await offlineIn('en'), await offlineIn('fr')];
        expect([slow, ...shown]).toEqual([slow, 'the later', 'the later']);
        expect([...(sw.caches.get('x-pages-build-1')?.entries.values() ?? [])]).toHaveLength(1);
      }
    },
  );

  test.each([
    ['as it was', 0],
    ['set back an hour', -3_600_000],
  ])('also after the browser has started the worker again, the clock %s', async (_clock, by) => {
    const { sw, start, answer, offlineIn } = await device();
    for (let n = 0; n < 5; n += 1) await answer('en', `about us, ${String(n)}`, BY_LANGUAGE);
    sw.advance(by);
    start();
    await answer('fr', 'one page for all');
    expect(await offlineIn('en')).toBe('one page for all');
    expect(await offlineIn('fr')).toBe('one page for all');
  });

  // The precache is written to by every visit, and holds one copy per page as well.
  test('a precached page too', async () => {
    const { sw, answer } = await device();
    const older = openBody();
    await answer('en', older.body, BY_LANGUAGE, '/terms');
    await answer('fr', 'the later', BY_LANGUAGE, '/terms');
    older.end();
    await turns();
    const kept = [...(sw.caches.get('x-precache-build-1')?.entries ?? [])].filter(([url]) =>
      url.includes('/terms'),
    );
    expect(await Promise.all(kept.map(([, page]) => page.clone().text()))).toEqual(['the later']);
  });

  // The install asks with no header of the visitor's, so its copy is another variant to the cache.
  test('nor is the copy of the install left beside a visitor’s own', async () => {
    const { sw, answer, install } = await device();
    sw.answerWith(() => new Response('of the install', { headers: BY_LANGUAGE }));
    await install();
    await answer('fr', 'the later', BY_LANGUAGE, '/terms');
    const kept = [...(sw.caches.get('x-precache-build-1')?.entries ?? [])].filter(([url]) =>
      url.includes('/terms'),
    );
    expect(await Promise.all(kept.map(([, page]) => page.clone().text()))).toEqual(['the later']);
  });

  test('and a visit to one takes no other out, however many this build shipped', async () => {
    const shipped = Array.from({ length: 60 }, (_, at): PwaRoute => {
      return { path: `/page-${String(at)}`, surface: 'site', mode: 'static', offline: 'precache' };
    });
    const sw = swHarness();
    sw.load(generateServiceWorker(shipped, config, 'build-1').source);
    await sw.install();
    const held = (): number => sw.caches.get('x-precache-build-1')?.entries.size ?? 0;
    // Every one, and the offline document.
    expect(held()).toBe(61);
    await sw.request('/page-59');
    expect(held()).toBe(61);
  });

  test('a refresh the browser has no room for leaves the copy there is', async () => {
    const { sw, answer, offlineIn } = await device();
    await answer('en', 'about us', BY_LANGUAGE);
    const pages = sw.caches.get('x-pages-build-1');
    if (pages === undefined) return expect.unreachable('no pages cache was opened');
    pages.put = () => Promise.reject(new DOMException('no room', 'QuotaExceededError'));
    await answer('en', 'about us, again', BY_LANGUAGE);
    await answer('fr', 'à propos', BY_LANGUAGE);
    expect(await offlineIn('en')).toBe('about us');
    expect(await offlineIn('fr')).toBe('about us');
  });

  test('a later answer that could not be stored sets no earlier one aside', async () => {
    const { sw, answer, offlineIn } = await device();
    const older = openBody();
    await answer('en', older.body);
    const pages = sw.caches.get('x-pages-build-1');
    if (pages === undefined) return expect.unreachable('no pages cache was opened');
    const write = pages.put.bind(pages);
    pages.put = () => Promise.reject(new DOMException('no room', 'QuotaExceededError'));
    await answer('en', 'the later answer');
    pages.put = write;
    older.end();
    await turns();
    expect(await offlineIn('en')).toBe('first chunk');
  });

  test('a member’s own page does not stand for the one everybody gets, nor that one for theirs', async () => {
    const mine = { 'cache-control': 'private', 'x-ultimate-scope': 'ana' };
    const kept = async (first: Record<string, string>, second: Record<string, string>) => {
      const { sw, answer } = await device('last-member');
      const slow = openBody();
      await answer('en', slow.body, first);
      await answer('en', 'the later answer', second);
      slow.end();
      await turns();
      return [undefined, 'ana'].map((member) =>
        [...sw.caches].some(
          ([name, { entries }]) =>
            name.startsWith('x-pages-') &&
            name.split('~')[1] === member &&
            entries.has(`${SW_ORIGIN}/about`),
        ),
      );
    };
    expect(await kept({}, mine)).toEqual([true, true]);
    expect(await kept(mine, {})).toEqual([true, true]);
  });
});

test.each<PersonalPages>(['never', 'last-member'])(
  'the worker’s memory does not grow with the pages visited (%s)',
  async (mode) => {
    const made: { readonly size: number }[] = [];
    const realm = {
      Map: class<K, V> extends Map<K, V> {
        constructor(rows?: Iterable<readonly [K, V]>) {
          super(rows);
          made.push(this);
        }
      },
      Set: class<T> extends Set<T> {
        constructor(rows?: Iterable<T>) {
          super(rows);
          made.push(this);
        }
      },
    };
    const { sw } = await device(mode, realm);
    // What a visit makes for itself is gone with it; what the worker holds is made as it starts.
    const held = [...made];
    const size = (): number => held.reduce((sum, one) => sum + one.size, 0);
    const before = size();
    expect(held.length).toBeGreaterThan(0);
    for (let n = 0; n < 60; n += 1) await sw.request(`/posts/${String(n)}`);
    expect(size()).toBe(before);
    // Nor with one whose connection breaks before its page is whole.
    const lost = openBody();
    sw.answerWith(() => new Response(lost.body));
    await sw.respond('/about');
    lost.fail();
    await turns();
    expect(size()).toBe(before);
  },
);

test('a member’s page that never ends holds on to none of the copies made after it', async () => {
  const { sw } = await device('last-member');
  const visit = async (path: string, body: BodyInit): Promise<void> => {
    sw.answerWith(() => pageOf('ana', body));
    // Its event is not waited for: that one stays open as long as the page does.
    await sw.respond(path);
    await turns();
  };
  const promises = (): number => {
    Bun.gc(true);
    return heapStats().objectTypeCounts['Promise'] ?? 0;
  };
  await visit('/about', openBody().body);
  // The same page each time, so the caches of the harness hold no more after than before.
  for (let n = 0; n < 5; n += 1) await visit('/posts/1', 'a post');
  const before = promises();
  for (let n = 0; n < 40; n += 1) await visit('/posts/1', 'a post');
  expect(promises() - before).toBeLessThan(40);
});
