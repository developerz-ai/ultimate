// Copies of pages end in any order, and the caches end as if they had not: of two answers one request
// would get, the later is kept. What one request would get is a page, a cache, and the headers the
// answer's `Vary` names. And of a copy that has ended the worker remembers nothing.

import { heapStats } from 'bun:jsc';
import { describe, expect, test } from 'bun:test';
import type { ServiceWorkerConfig } from './service-worker';
import { generateServiceWorker } from './service-worker';
import { config, SW_ORIGIN, SwRequest, swHarness } from './service-worker-harness-fixture';
import { openBody, pageOf, turns } from './service-worker-last-member-fixture';
import type { PwaRoute } from './strategies';

const ROUTES: readonly PwaRoute[] = [
  { path: '/about', surface: 'site', mode: 'isr', offline: 'runtime' },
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
  const about = (language: string): SwRequest =>
    new SwRequest('/about', { headers: { 'accept-language': language } });
  /** `/about` asked in a language and answered at once; its copy ends when its body does. */
  const answer = async (language: string, body: BodyInit, headers: Record<string, string> = {}) => {
    sw.answerWith(() => new Response(body, { headers }));
    await sw.respond(about(language));
    await turns();
  };
  const offlineIn = async (language: string): Promise<string> => {
    sw.goOffline();
    const shown = sw.respond(about(language), true).then((page) => page.text());
    await turns();
    sw.advance(2_000);
    return shown;
  };
  return { sw, start, answer, offlineIn };
}

const BY_LANGUAGE = { vary: 'Accept-Encoding, Accept-Language' };

describe('copies that end in another order than their answers came', () => {
  test('a slow page in one language is kept beside a later one in another', async () => {
    const { answer, offlineIn } = await device();
    const english = openBody();
    await answer('en', english.body, BY_LANGUAGE);
    await answer('fr', 'à propos', BY_LANGUAGE);
    english.end();
    await turns();
    expect(await offlineIn('en')).toBe('first chunk');
    expect(await offlineIn('fr')).toBe('à propos');
  });

  test('of one language the later answer is kept, and the other one is left alone', async () => {
    const { answer, offlineIn } = await device();
    const older = openBody();
    await answer('en', older.body, BY_LANGUAGE);
    await answer('fr', 'à propos', BY_LANGUAGE);
    await answer('en', 'about us, corrected', BY_LANGUAGE);
    older.end();
    await turns();
    expect(await offlineIn('en')).toBe('about us, corrected');
    expect(await offlineIn('fr')).toBe('à propos');
  });

  test('a later answer that varies by nothing is every language’s', async () => {
    const { answer, offlineIn } = await device();
    const older = openBody();
    await answer('en', older.body, BY_LANGUAGE);
    await answer('fr', 'one page for all');
    older.end();
    await turns();
    expect(await offlineIn('en')).toBe('one page for all');
  });

  test('and stands for a language that was stored before it', async () => {
    const { answer, offlineIn } = await device();
    await answer('en', 'about us', BY_LANGUAGE);
    await answer('fr', 'one page for all');
    expect(await offlineIn('en')).toBe('one page for all');
    expect(await offlineIn('fr')).toBe('one page for all');
  });

  // Both are kept, and both answer one of the two: written last is not answered last.
  test('an earlier answer that varies by nothing, stored last, stands for no later one', async () => {
    const { answer, offlineIn } = await device();
    const older = openBody();
    await answer('fr', older.body);
    await answer('en', 'about us', BY_LANGUAGE);
    older.end();
    await turns();
    expect(await offlineIn('en')).toBe('about us');
    expect(await offlineIn('fr')).toBe('first chunk');
  });

  test('the later answer is the later one also after the browser has started the worker again', async () => {
    const { sw, start, answer, offlineIn } = await device();
    await answer('fr', 'à propos');
    await answer('en', 'about us', BY_LANGUAGE);
    // The browser stopped it, and time has passed since.
    sw.advance(60_000);
    start();
    await answer('de', 'one page for all');
    expect(await offlineIn('en')).toBe('one page for all');
    expect(await offlineIn('fr')).toBe('one page for all');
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
      return ['x-pages-build-1', 'x-pages-build-1~ana'].map((name) =>
        sw.caches.get(name)?.entries.has(`${SW_ORIGIN}/about`),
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
