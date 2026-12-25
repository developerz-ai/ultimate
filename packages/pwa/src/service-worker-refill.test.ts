// A worker installed while a deploy was rolling out: what an old pod answered is missing from its
// precache, and `sw.js` does not change again until the next deploy. The missing entries are filled
// after a later visit this build answered, with a bound, and never from another build.

import { describe, expect, test } from 'bun:test';
import { BUILD_ID_HEADER, CLIENT_NAVIGATION_HEADER, CLIENT_SCOPE_HEADER } from '@ultimat3/core';
import type { ServiceWorkerConfig } from './service-worker';
import { generateServiceWorker } from './service-worker';
import { config, SW_ORIGIN, SwRequest, swHarness } from './service-worker-harness-fixture';
import type { PwaRoute } from './strategies';

const ROUTES: readonly PwaRoute[] = [
  { path: '/pricing', surface: 'site', mode: 'static', offline: 'precache' },
  { path: '/news', surface: 'site', mode: 'ssr', offline: 'runtime' },
  { path: '/never-seen', surface: 'site', mode: 'ssr', offline: 'runtime' },
];

const style = (build: string): string => `/styles/${build}.css`;

const workerOf = (build: string, over: Partial<ServiceWorkerConfig> = {}): string =>
  generateServiceWorker(
    ROUTES,
    { ...config, assets: [{ url: style(build), revision: style(build), bytes: 10 }], ...over },
    build,
  ).source;

/** One pod of a build: every document names its build, and it holds its own stylesheet alone. */
const pod =
  (build: string) =>
  (request: Request): Response => {
    const { pathname } = new URL(request.url);
    const headers = { [BUILD_ID_HEADER]: build };
    return pathname.startsWith('/styles/') && pathname !== style(build)
      ? new Response('not here', { status: 404, headers })
      : new Response(`${pathname} of ${build}`, { headers });
  };

type Harness = ReturnType<typeof swHarness>;

const keys = (sw: Harness, cache: string): readonly string[] =>
  [...(sw.caches.get(cache)?.entries.keys() ?? [])]
    .map((url) => url.slice(SW_ORIGIN.length))
    .sort();

const visit = async (sw: Harness, path: string): Promise<string> =>
  (await sw.respondNavigate(path)).text();

/** The worker of `new`, installed while the balancer sent its every request to an old pod. */
async function installedMidRoll(): Promise<Harness> {
  const sw = swHarness();
  sw.load(workerOf('new'));
  sw.answerWith(pod('old'));
  await sw.install();
  await sw.activate();
  expect(keys(sw, 'x-precache-new')).toEqual([]);
  return sw;
}

const MINUTE = 60_000;

test('a visitor whose old worker meets the new one mid-rollout has the new offline page', async () => {
  const sw = swHarness();
  // The old build, as 33.2.0 left it: a copy of the page per click id, beside the page itself.
  sw.load(workerOf('old'));
  sw.answerWith(pod('old'));
  await sw.install();
  await sw.activate();
  const before = await (async () => {
    const cache = sw.caches.get('x-precache-old');
    if (cache === undefined) return expect.unreachable('the old worker has no precache');
    for (let id = 0; id < 120; id += 1)
      await cache.put(`/pricing?gclid=${String(id)}`, pod('old')(new SwRequest('/pricing')));
    return cache.entries.size;
  })();
  expect(before).toBe(123);

  // `/sw.js` came from a new pod, and everything the install asked for from an old one.
  sw.load(workerOf('new'));
  await sw.install();
  await sw.activate();
  expect([...sw.caches.keys()].filter((name) => name.endsWith('-old'))).toEqual([]);

  // Still rolling: a page of the old build is no moment to fill anything.
  expect(await visit(sw, '/news')).toBe('/news of old');
  expect(keys(sw, 'x-precache-new')).toEqual([]);

  // The rollout is over, and the visitor comes back through a campaign link.
  sw.answerWith(pod('new'));
  expect(await visit(sw, '/pricing?utm_source=mail')).toBe('/pricing of new');
  expect(keys(sw, 'x-precache-new')).toEqual(['/offline', '/pricing', '/styles/new.css']);

  sw.goOffline();
  expect(await visit(sw, '/never-seen')).toBe('/offline of new');
  expect(await visit(sw, '/pricing?gclid=7')).toBe('/pricing of new');
  expect(await (await sw.respond('/styles/new.css')).text()).toBe('/styles/new.css of new');
});

/** What `fetch` does when a proxy resets the connection. */
const connectionReset = (): Promise<never> => Promise.reject(new TypeError('connection reset'));

describe('when it is tried', () => {
  test('a complete precache asks for nothing', async () => {
    const sw = swHarness();
    sw.load(workerOf('new'));
    sw.answerWith(pod('new'));
    await sw.install();
    await sw.activate();
    const asked = sw.fetched.length;
    for (let i = 0; i < 5; i += 1) await visit(sw, '/news');
    expect(sw.fetched.slice(asked)).toEqual(Array(5).fill(`${SW_ORIGIN}/news`));
  });

  test('only what is missing is asked for', async () => {
    const sw = swHarness();
    sw.load(workerOf('new'));
    sw.answerWith((request) =>
      pod(new URL(request.url).pathname === '/offline' ? 'old' : 'new')(request),
    );
    await sw.install();
    await sw.activate();
    sw.answerWith(pod('new'));
    const asked = sw.fetched.length;
    await visit(sw, '/news');
    expect(sw.fetched.slice(asked).map((url) => new URL(url).pathname)).toEqual([
      '/news',
      '/offline',
    ]);
  });

  test('a visit through the client router counts, its prefetch and an asset do not', async () => {
    const sw = await installedMidRoll();
    sw.answerWith(pod('new'));
    const soft = (purpose: string): SwRequest =>
      new SwRequest('/news', { headers: { [CLIENT_NAVIGATION_HEADER]: purpose } });
    await sw.request(soft('prefetch'));
    await sw.request('/styles/new.css');
    expect(keys(sw, 'x-precache-new')).toEqual([]);
    await sw.request(soft('soft'));
    expect(keys(sw, 'x-precache-new')).toEqual(['/offline', '/pricing', '/styles/new.css']);
  });

  test('the page does not wait for it', async () => {
    const sw = await installedMidRoll();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    sw.answerWith((request) =>
      new URL(request.url).pathname === '/news'
        ? pod('new')(request)
        : new Response(
            new ReadableStream({
              async start(controller) {
                await held;
                controller.close();
              },
            }),
          ),
    );
    expect(await (await sw.respond('/news', true)).text()).toBe('/news of new');
    expect(keys(sw, 'x-precache-new')).toEqual([]);
    release();
    await sw.settled();
    expect(sw.lateWaitUntil).toEqual([]);
  });
});

describe('the bound', () => {
  /** How often `/offline` was asked for over `minutes`, a visit `every` so many, a new worker each. */
  async function triesOver(sw: Harness, minutes: number, every: number): Promise<number> {
    const asked = sw.fetched.length;
    const source = workerOf('new');
    for (let minute = 0; minute < minutes; minute += every) {
      // The browser stops an idle worker after seconds: every visit meets fresh globals.
      sw.load(source);
      await visit(sw, '/news');
      sw.advance(every * MINUTE);
    }
    return sw.fetched.slice(asked).filter((url) => url.includes('/offline')).length;
  }

  test('an entry nobody has is asked for ever less often, across worker restarts', async () => {
    const sw = await installedMidRoll();
    sw.answerWith((request) =>
      new URL(request.url).pathname === '/news'
        ? pod('new')(request)
        : new Response('gone', { status: 404 }),
    );
    expect(await triesOver(sw, 5, 1)).toBe(1);
    // At 0, 5, 15, 35, 75, 155, 315, 635 and 1275 minutes, then once a day.
    expect(await triesOver(sw, 24 * 60 - 5, 5)).toBe(8);
    sw.advance(24 * 60 * MINUTE);
    expect(await triesOver(sw, 3 * 24 * 60, 60)).toBe(3);
  });

  test('a long rollout is still filled in the end', async () => {
    const sw = await installedMidRoll();
    // One visit in this build, whose fill meets an old pod again.
    sw.answerWith((request) =>
      pod(new URL(request.url).pathname === '/news' ? 'new' : 'old')(request),
    );
    await triesOver(sw, 10, 1);
    expect(keys(sw, 'x-precache-new')).toEqual([]);
    sw.answerWith(pod('new'));
    sw.advance(60 * MINUTE);
    sw.load(workerOf('new'));
    await visit(sw, '/news');
    expect(keys(sw, 'x-precache-new')).toEqual(['/offline', '/pricing', '/styles/new.css']);
  });

  // A proxy that resets them, a filter on the network: the visit is answered and the fill is not.
  test.each([
    ['one worker', false],
    ['a new worker each', true],
  ])(
    'requests nobody answers, beside visits that are answered, keep the wait: %s',
    async (_name, restart) => {
      const sw = await installedMidRoll();
      sw.answerWith((request) => {
        if (new URL(request.url).pathname === '/news') return pod('new')(request);
        return connectionReset();
      });
      const source = workerOf('new');
      const tries = async (visits: number): Promise<number> => {
        const asked = sw.fetched.length;
        for (let second = 0; second < visits; second += 1) {
          if (restart) sw.load(source);
          await visit(sw, '/news');
          sw.advance(1000);
        }
        return sw.fetched.slice(asked).filter((url) => url.includes('/offline')).length;
      };
      expect(await tries(200)).toBe(1);
      // Due after 5 minutes, and then not before 10 more.
      sw.advance(100_000);
      expect(await tries(200)).toBe(1);
      sw.advance(100_000);
      expect(await tries(200)).toBe(0);
    },
  );

  test('a page kept on the device, opened again and again offline, does not ask each time', async () => {
    const sw = await installedMidRoll();
    sw.answerWith(pod('new'));
    await sw.request(
      new SwRequest('/news', { headers: { [CLIENT_NAVIGATION_HEADER]: 'prefetch' } }),
    );
    sw.goOffline();
    const asked = sw.fetched.length;
    for (let i = 0; i < 20; i += 1) expect(await visit(sw, '/news')).toBe('/news of new');
    // The visits themselves, and one try for the three missing files.
    expect(sw.fetched.length - asked).toBe(20 + 3);
  });

  test('a visit without a network spends no try', async () => {
    const sw = await installedMidRoll();
    sw.answerWith(pod('new'));
    await sw.request(
      new SwRequest('/news', { headers: { [CLIENT_NAVIGATION_HEADER]: 'prefetch' } }),
    );
    sw.goOffline();
    expect(await visit(sw, '/news')).toBe('/news of new');
    sw.goOnline();
    sw.load(workerOf('new'));
    await visit(sw, '/news');
    expect(keys(sw, 'x-precache-new')).toEqual(['/offline', '/pricing', '/styles/new.css']);
  });
});

test('a page an old pod answered on a visit does not replace the precached one', async () => {
  const sw = swHarness();
  sw.load(workerOf('new'));
  sw.answerWith(pod('new'));
  await sw.install();
  await sw.activate();
  sw.answerWith(pod('old'));
  expect(await visit(sw, '/pricing')).toBe('/pricing of old');
  sw.goOffline();
  // The old build's page names a stylesheet this device does not have.
  expect(await visit(sw, '/pricing')).toBe('/pricing of new');
});

// `/blog?page=2` and `/news` are in no precache, so nothing better stood in the way of the old build's,
// and offline it came with a stylesheet nobody has.
describe('a page an old pod answered on a visit, of those kept because somebody visited them', () => {
  const VISITED: readonly PwaRoute[] = [
    ...ROUTES,
    { path: '/blog', surface: 'site', mode: 'isr', offline: 'precache' },
    { path: '/feed', surface: 'app', mode: 'stream', offline: 'runtime', personal: true },
  ];
  const lastMember = { ...config.offline, personalPages: 'last-member' as const };
  const scoped = (build: string) => (request: Request) => {
    const answer = pod(build)(request);
    if (!request.url.includes('/feed')) return answer;
    answer.headers.set(CLIENT_SCOPE_HEADER, 'scope-a');
    answer.headers.set('cache-control', 'private, no-store');
    return answer;
  };
  test.each<[string, string, ServiceWorkerConfig]>([
    ['a query of a precached page', '/blog?page=2', config],
    ['a page of no precache', '/news', config],
    ['a query, last-member', '/blog?page=2', { ...config, offline: lastMember }],
    ['a page of no precache, last-member', '/news', { ...config, offline: lastMember }],
    ["a member's own page", '/feed', { ...config, offline: lastMember }],
  ])('%s: neither kept nor put over the copy of this build', async (_what, path, over) => {
    const { pathname } = new URL(path, SW_ORIGIN);
    const sw = swHarness();
    sw.load(generateServiceWorker(VISITED, over, 'new').source);
    sw.answerWith(scoped('new'));
    await sw.install();
    await sw.activate();
    sw.answerWith(scoped('old'));
    expect(await visit(sw, path)).toBe(`${pathname} of old`);
    sw.goOffline();
    expect(await visit(sw, path)).toBe('/offline of new');
    sw.goOnline();
    sw.answerWith(scoped('new'));
    await visit(sw, path);
    sw.answerWith(scoped('old'));
    await visit(sw, path);
    sw.goOffline();
    expect(await visit(sw, path)).toBe(`${pathname} of new`);
  });
});
