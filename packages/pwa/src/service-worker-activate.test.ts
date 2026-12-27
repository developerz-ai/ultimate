// The emitted activate block and the streamed-response path through the worker, executed.

import { describe, expect, test } from 'bun:test';
import { generateServiceWorker } from './service-worker';
import type { StubCache } from './service-worker-harness-fixture';
import { config, redirectedResponse, SW_ORIGIN, swHarness } from './service-worker-harness-fixture';
import type { PwaRoute } from './strategies';

/** One macrotask. The harness runs on promises alone, so a turn lets every pending step run. */
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

/**
 * `'held'` once `turns` macrotasks pass first: what the harness has not answered by then it is
 * holding, on any runner — a count of turns, never a duration.
 */
const withinTurns = async <T>(work: Promise<T>, turns = 10): Promise<T | 'held'> => {
  let outcome: { readonly value: T } | undefined;
  void work.then((value) => {
    outcome = { value };
  });
  for (let turn = 0; turn < turns && outcome === undefined; turn += 1) await settle();
  return outcome === undefined ? 'held' : outcome.value;
};

/**
 * The page that installed the worker loaded BEFORE the worker controlled it, so no strategy saw it:
 * a runtime-cached route was unavailable offline until a second online visit. Activation now runs
 * each controlled window's URL through its own route's strategy.
 */
describe('the emitted activate block, executed', () => {
  const runtimeRoutes: readonly PwaRoute[] = [
    { path: '/feed', surface: 'app', mode: 'ssr', offline: 'runtime' },
    { path: '/live', surface: 'app', mode: 'ssr', offline: 'network-only' },
  ];

  test('the installing page is cached on activate, so it is there offline on the first reload', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(runtimeRoutes, config, 'build-1').source);
    sw.openWindows(`${SW_ORIGIN}/feed`);
    await sw.activate();
    // The warm-up's fetch leaves after activation: wait for its copy to land, then go offline.
    const landed = (): boolean =>
      [...sw.caches.values()].some((cache) => cache.entries.has(`${SW_ORIGIN}/feed`));
    for (let turn = 0; turn < 50 && !landed(); turn += 1) await settle();
    expect(landed()).toBe(true);

    sw.goOffline();
    const response = await sw.request('/feed');
    expect(await response.text()).toBe('bytes for /feed');
  });

  // The warm-up's request is the worker's own (`follow`), unlike the navigation it stands in for.
  test('a warmed page that answered through a redirect is stored as a non-redirected response', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(runtimeRoutes, config, 'build-1').source);
    sw.answerWith(() => redirectedResponse('the feed'));
    sw.openWindows(`${SW_ORIGIN}/feed`);
    await sw.activate();
    const holding = (): StubCache | undefined =>
      [...sw.caches.values()].find((cache) => cache.entries.has(`${SW_ORIGIN}/feed`));
    for (let turn = 0; turn < 50 && holding() === undefined; turn += 1) await settle();

    expect(await (await holding()?.match('/feed'))?.text()).toBe('the feed');
    expect([...(holding()?.redirected ?? [])]).toEqual([]);
  });

  // Its stylesheet and scripts arrived before the worker did, too: the document alone, answered
  // offline, is a page without its style. The rule that keeps an asset is asked for each one.
  test('the installing page keeps the stylesheet and the scripts it was loaded with', async () => {
    const sw = swHarness();
    const site = '/styles/0a1b2c3d.css';
    const withAssets = {
      ...config,
      assets: [{ url: site, revision: site, bytes: 1 }],
      runtimeAssets: ['/islands/', '/styles/', '/_x/assets/'],
    };
    sw.load(generateServiceWorker(runtimeRoutes, withAssets, 'build-1').source);
    const style = '/styles/4e5f6071.css';
    const boot = '/_x/assets/page-boot/8.js';
    const syncWorker = '/_x/assets/sync-worker/9.js';
    const island = '/islands/feed-46f06d5d.js';
    sw.answerWith((request) =>
      new URL(request.url).pathname === '/feed'
        ? new Response(
            `<link rel="stylesheet" href="${site}"><link rel="stylesheet" href="${style}">` +
              `<meta name="ultimate-sync-worker" content="${syncWorker}">` +
              `<script src="${boot}" defer></script><a href="/casos">/styles/</a>` +
              `<div data-x-entry="${island}"></div><script src="https://cdn.test/styles/a.js"></script>` +
              '<script type="application/json">{"href":"/styles/in-a-prop.css"}</script>',
          )
        : undefined,
    );
    sw.openWindows(`${SW_ORIGIN}/feed`);
    await sw.install();
    const installed = sw.fetched.length;
    await sw.activate();
    const paths = (): readonly string[] =>
      sw.fetched
        .slice(installed)
        .map((url) => new URL(url).pathname)
        .sort();
    for (let turn = 0; turn < 50; turn += 1) await settle();
    // Once each. The precached stylesheet is the install's. An island comes when it is asked for:
    // one that waits to be seen or pressed may never be.
    expect(paths()).toEqual([boot, syncWorker, '/feed', style].sort());

    sw.goOffline();
    for (const url of [style, boot, syncWorker]) {
      expect(await (await sw.request(url)).text()).toBe(`bytes for ${url}`);
    }
    expect((await sw.request(island)).status).toBe(503);
  });

  // The page writes an address any way HTML allows; the rule and `neverCache` are both about paths.
  test('an asset is known by its path, however the page spells it, and `neverCache` holds for it', async () => {
    const sw = swHarness();
    const withAssets = {
      ...config,
      offline: { ...config.offline, neverCache: ['/styles/private/'] },
      runtimeAssets: ['/styles/'],
    };
    sw.load(generateServiceWorker(runtimeRoutes, withAssets, 'build-1').source);
    const hrefs = [
      `${SW_ORIGIN}/styles/whole.css`,
      'styles/beside.css',
      '//app.test/styles/no-scheme.css',
      '/styles/private/mine.css',
      `${SW_ORIGIN}/styles/private/whole.css`,
      'https://cdn.test/styles/other.css',
      'http://[not-an-address/styles/bad.css',
      '/styles/last.css',
    ];
    sw.answerWith((request) =>
      new URL(request.url).pathname === '/feed'
        ? new Response(hrefs.map((href) => `<link rel="stylesheet" href="${href}">`).join(''))
        : undefined,
    );
    sw.openWindows(`${SW_ORIGIN}/feed`);
    await sw.activate();
    for (let turn = 0; turn < 50; turn += 1) await settle();
    const kept = [...sw.caches.values()].flatMap((cache) => [...cache.entries.keys()]);
    expect(kept.filter((url) => url.includes('.css')).sort()).toEqual(
      ['beside', 'last', 'no-scheme', 'whole'].map((name) => `${SW_ORIGIN}/styles/${name}.css`),
    );
    expect(sw.fetched.some((url) => url.includes('private') || url.includes('cdn'))).toBe(false);
  });

  test('what a redirected page names is looked for beside the page it was redirected to', async () => {
    const sw = swHarness();
    const app = { ...config, runtimeAssets: ['/styles/'] };
    sw.load(generateServiceWorker(runtimeRoutes, app, 'build-1').source);
    const page =
      '<link rel="stylesheet" href="page.css"><link rel="stylesheet" href="/styles/b.css">';
    const answer = (to: string): void =>
      sw.answerWith((request) =>
        request.url.endsWith('/feed') ? redirectedResponse(page, to) : undefined,
      );
    sw.openWindows(`${SW_ORIGIN}/feed`);
    answer(`${SW_ORIGIN}/styles/guide`);
    await sw.activate();
    for (let turn = 0; turn < 50; turn += 1) await settle();
    const since = (): string[] => sw.fetched.splice(0).map((url) => url.replace(SW_ORIGIN, ''));
    expect(since()).toEqual(['/feed', '/styles/page.css', '/styles/b.css']);
  });

  test('a page that ended on another origin is not read, nor is what it names here fetched', async () => {
    const sw = swHarness();
    const app = { ...config, runtimeAssets: ['/styles/'] };
    sw.load(generateServiceWorker(runtimeRoutes, app, 'build-1').source);
    const theirs = redirectedResponse(
      `<link rel="stylesheet" href="a.css"><link rel="stylesheet" href="${SW_ORIGIN}/styles/b.css">`,
      'https://cdn.test/styles/guide',
    );
    sw.answerWith((request) => (request.url.endsWith('/feed') ? theirs : undefined));
    sw.openWindows(`${SW_ORIGIN}/feed`);
    await sw.activate();
    for (let turn = 0; turn < 50; turn += 1) await settle();
    expect(sw.fetched).toEqual([`${SW_ORIGIN}/feed`]);
    expect(theirs.bodyUsed).toBe(false);
  });

  /** An app with one precached page, opened as the page that installs the worker. */
  const openedFirst = async (html: string, more: { readonly refused?: string } = {}) => {
    const sw = swHarness();
    const sheet = '/styles/0a1b2c3d.css';
    const app = {
      ...config,
      assets: [{ url: sheet, revision: sheet, bytes: 1 }],
      runtimeAssets: ['/islands/', '/styles/', '/_x/assets/'],
    };
    const routes: readonly PwaRoute[] = [
      ...runtimeRoutes,
      { path: '/precios', surface: 'site', mode: 'static', offline: 'precache' },
    ];
    sw.load(generateServiceWorker(routes, app, 'build-1').source);
    const answer = (refused?: string): void =>
      sw.answerWith((request) => {
        const { pathname } = new URL(request.url);
        if (pathname === refused) return new Response('not found', { status: 404 });
        return pathname === '/precios' ? new Response(html) : undefined;
      });
    answer(more.refused);
    await sw.install();
    answer();
    const installed = sw.fetched.length;
    sw.openWindows(`${SW_ORIGIN}/precios`);
    await sw.activate();
    for (let turn = 0; turn < 50; turn += 1) await settle();
    return { sw, sheet, since: sw.fetched.slice(installed).map((url) => new URL(url).pathname) };
  };

  // A container knows no document as it builds its worker, so it lists no router: this page names it.
  test('a precached page that installed the worker keeps its router, and is not fetched again', async () => {
    const router = '/_x/assets/navigation/7.js';
    const { sw, since } = await openedFirst(
      `<link rel="stylesheet" href="/styles/0a1b2c3d.css"><script src="${router}" defer></script>`,
    );
    expect(since).toEqual([router]);
    sw.goOffline();
    expect(await (await sw.request(router)).text()).toBe(`bytes for ${router}`);
  });

  test('a listed file the install could not have is asked for again, where the page needs it', async () => {
    const page = '<link rel="stylesheet" href="/styles/0a1b2c3d.css">';
    const { sw, sheet, since } = await openedFirst(page, { refused: '/styles/0a1b2c3d.css' });
    expect(since).toEqual([sheet]);
    sw.goOffline();
    expect(await (await sw.request(sheet)).text()).toBe(`bytes for ${sheet}`);
  });

  test('a file is kept for the tag that loads it, however that is quoted, and not for a link to it', async () => {
    const { since } = await openedFirst(
      "<link rel='stylesheet' href = '/styles/one.css'><LINK rel=stylesheet href=/styles/two.css>" +
        '<link\n  rel="stylesheet"\n  href="/styles/three.css"><script defer src="/_x/assets/four.js"></script>' +
        '<a href="/styles/not.css">x</a><img src="/styles/nor.svg"><script data-src="/_x/assets/nor.js"></script>',
    );
    expect(since).toEqual([
      '/styles/one.css',
      '/styles/two.css',
      '/styles/three.css',
      '/_x/assets/four.js',
    ]);
  });

  test('what stands in a comment is not kept, one that never closes included', async () => {
    const { since } = await openedFirst(
      '<!-- <link rel="stylesheet" href="/styles/old.css"> --><link rel="stylesheet" href="/styles/a.css">' +
        '<!--\n<script src="/_x/assets/old.js"></script>\n--><script src="/_x/assets/b.js"></script>' +
        '<!-- <link rel="stylesheet" href="/styles/open.css">',
    );
    expect(since).toEqual(['/styles/a.css', '/_x/assets/b.js']);
  });

  test.each([
    ['<base href="/styles/">', ['/styles/theme.css', '/styles/b.css']],
    ["<BASE target=_top href='/styles/dark/'>", ['/styles/dark/theme.css', '/styles/b.css']],
    // Its sheets are the other origin's, and only an address in full is this one's.
    ['<base href="https://cdn.test/styles/">', []],
    ['<!-- <base href="/styles/"> -->', ['/styles/b.css']],
  ])('a relative address is one under the page’s %s', async (base, kept) => {
    const { since } = await openedFirst(
      `${base}<link rel="stylesheet" href="theme.css"><link rel="stylesheet" href="/styles/b.css">`,
    );
    expect(since).toEqual(kept);
  });

  test('a network-only route, another origin and a window with no URL are left alone', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(runtimeRoutes, config, 'build-1').source);
    sw.openWindows(`${SW_ORIGIN}/live`, 'https://elsewhere.test/feed');
    await sw.activate();
    expect(sw.fetched).toEqual([]);
  });

  test('a warm-up that fails does not fail the activation', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(runtimeRoutes, config, 'build-1').source);
    sw.openWindows(`${SW_ORIGIN}/feed`);
    sw.goOffline();
    await sw.activate();
    expect(sw.messages).toHaveLength(1);
  });
});

/**
 * A streamed document must reach the page chunk by chunk through the worker. A strategy that
 * awaited its cache copy before answering held the page's response until the WHOLE body had been
 * written to the cache — a `stream` route, and any slow body, reached the tab only once complete.
 */
describe('a streamed response through the worker', () => {
  // `/legacy` keeps the emitted stale-while-revalidate under test: no render mode maps to it since
  // 22.3.2, but a per-route `strategy` still can.
  const streamedRoutes: readonly PwaRoute[] = [
    { path: '/feed', surface: 'app', mode: 'stream', offline: 'runtime' },
    { path: '/about', surface: 'site', mode: 'isr', offline: 'runtime' },
    { path: '/news', surface: 'site', mode: 'ssr', offline: 'runtime' },
    {
      path: '/legacy',
      surface: 'site',
      mode: 'isr',
      offline: 'runtime',
      strategy: 'stale-while-revalidate',
    },
  ];

  function gatedBody(): { body: ReadableStream<Uint8Array>; finish(): void } {
    let finish: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('first chunk'));
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        controller.enqueue(new TextEncoder().encode(' and the rest'));
        controller.close();
      },
    });
    return { body, finish: () => finish() };
  }

  // A fetch event waits for the worker to finish ACTIVATING. A warm-up that copied a streamed
  // page's whole body inside activate's waitUntil held the claimed tab's every request until it
  // ended — the /feed hang, as the e2e saw it.
  test('activation does not wait for a warm-up whose streamed body is still open', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(streamedRoutes, config, 'build-1').source);
    const gate = gatedBody();
    sw.answerWith(() => new Response(gate.body));
    sw.openWindows(`${SW_ORIGIN}/news`);
    const done = await withinTurns(sw.activate().then(() => 'activated' as const));
    gate.finish();
    expect(done).toBe('activated');
  });

  /** `/news` is the page that installed the worker, and its body never ends. */
  const warmedByAnOpenPage = async (
    personalPages: 'never' | 'last-member',
    answer: (path: string) => Response | undefined = () => undefined,
  ) => {
    const sw = swHarness();
    const offline = { ...config.offline, personalPages };
    sw.load(generateServiceWorker(streamedRoutes, { ...config, offline }, 'build-1').source);
    await sw.install();
    const gate = gatedBody();
    sw.answerWith((request) => {
      const { pathname } = new URL(request.url);
      return pathname === '/news' ? new Response(gate.body) : answer(pathname);
    });
    sw.openWindows(`${SW_ORIGIN}/news`);
    await sw.activate();
    return { sw, gate };
  };
  /** A navigation's answer, and `'held'` while there is none. */
  const navigate = async (sw: ReturnType<typeof swHarness>, path: string): Promise<unknown> => {
    const answer = sw.respond(path, true).then((response) => response.text());
    const early = await withinTurns(answer);
    if (early !== 'held') return early;
    sw.advance(2_000);
    return ['held', await withinTurns(answer)];
  };

  test('offline, a page this device has does not wait for a warm-up whose body never ends', async () => {
    const { sw, gate } = await warmedByAnOpenPage('never');
    // Visited while the copy of `/news` is still being made: that one holds up no other.
    await withinTurns(sw.request('/about'));
    sw.goOffline();
    expect(await navigate(sw, '/about')).toBe('bytes for /about');
    gate.finish();
  });

  test('and one it does not have waits two seconds, then gets the offline document', async () => {
    const { sw, gate } = await warmedByAnOpenPage('never');
    sw.goOffline();
    expect(await navigate(sw, '/about')).toEqual(['held', 'bytes for /offline']);
    gate.finish();
  });

  test('two answers for one page end in the wrong order: the later answer is the one kept', async () => {
    const older = gatedBody();
    let answer = (): Response => new Response(older.body);
    const { sw, gate } = await warmedByAnOpenPage('never', (path) =>
      path === '/about' ? answer() : undefined,
    );
    await sw.respond('/about');
    answer = () => new Response('the new page');
    await withinTurns(sw.respond('/about'));
    for (let turn = 0; turn < 10; turn += 1) await settle();
    older.finish();
    for (let turn = 0; turn < 10; turn += 1) await settle();
    // One that never ends has replaced nothing.
    answer = () => new Response(gatedBody().body);
    await sw.respond('/about');
    sw.goOffline();
    expect(await navigate(sw, '/about')).toBe('the new page');
    gate.finish();
  });

  test('a member’s own copy is found past that warm-up, and never the member’s before', async () => {
    const open = gatedBody();
    let member = 'ana';
    const { sw, gate } = await warmedByAnOpenPage('last-member', (path) =>
      path === '/feed' || path === '/about'
        ? new Response(member === 'ana' ? `${path} of ana` : open.body, {
            headers: { 'x-ultimate-scope': member },
          })
        : undefined,
    );
    await withinTurns(sw.request('/feed'));
    for (let turn = 0; turn < 10; turn += 1) await settle();
    sw.goOffline();
    expect(await navigate(sw, '/feed')).toEqual(['held', '/feed of ana']);
    // The next member's first page is still arriving as the network goes: ana's is not theirs.
    sw.goOnline();
    member = 'ben';
    await withinTurns(sw.respond('/about'));
    sw.goOffline();
    // Two copies still under way, one wait for both.
    expect(await navigate(sw, '/feed')).toEqual(['held', 'bytes for /offline']);
    gate.finish();
    open.finish();
  });

  test.each([
    ['a private stream (network-first)', '/feed', { 'x-ultimate-scope': 's1' }],
    ['a shareable isr page (network-first)', '/about', {}],
    ['a shareable ssr page (network-first)', '/news', {}],
    ['a shareable page (stale-while-revalidate, by override)', '/legacy', {}],
  ] as const)(
    '%s: the page reads the first chunk before the body ends',
    async (_label, path, extra) => {
      const sw = swHarness();
      sw.load(generateServiceWorker(streamedRoutes, config, 'build-1').source);
      const gate = gatedBody();
      sw.answerWith(() => new Response(gate.body, { headers: { ...extra } }));

      const response = await withinTurns(sw.respond(path));
      if (response === 'held')
        return expect.unreachable(`the worker held ${path} until its body ended`);
      const reader = response.body?.getReader();
      const first = await reader?.read();
      expect(new TextDecoder().decode(first?.value)).toBe('first chunk');
      gate.finish();
      await sw.settled();
    },
  );
});

/**
 * Stale-while-revalidate answers from cache and refreshes in the background. The refresh used to
 * call `waitUntil` only once its fetch came back — AFTER `respondWith` had settled with the hit —
 * which a browser refuses (`InvalidStateError`), so the worker could be killed mid-refresh and the
 * copy never land. The extension has to be taken while the event is still live.
 */
describe('a stale-while-revalidate refresh keeps its event alive', () => {
  test('waitUntil is called before the cached answer is returned, never after', async () => {
    const routes: readonly PwaRoute[] = [
      {
        path: '/about',
        surface: 'site',
        mode: 'isr',
        offline: 'runtime',
        strategy: 'stale-while-revalidate',
      },
    ];
    const sw = swHarness();
    sw.load(generateServiceWorker(routes, config, 'build-1').source);
    await sw.request('/about');

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    sw.answerWith((request) =>
      request.url.endsWith('/about')
        ? (gate.then(() => new Response('fresh')) as unknown as Response)
        : undefined,
    );
    const hit = await sw.respond('/about');
    expect(await hit.text()).toBe('bytes for /about');
    release();
    // The refresh lands on its own schedule: until its fresh copy is in the cache — or a late
    // `waitUntil` was refused on the way, which is the failure — then every extension settled.
    const refreshed = async (): Promise<boolean> => {
      for (const cache of sw.caches.values()) {
        const entry = cache.entries.get(`${SW_ORIGIN}/about`);
        if (entry !== undefined && (await entry.clone().text()) === 'fresh') return true;
      }
      return false;
    };
    for (let turn = 0; turn < 50 && sw.lateWaitUntil.length === 0; turn += 1) {
      if (await refreshed()) break;
      await settle();
    }
    await sw.settled();
    expect(sw.lateWaitUntil).toEqual([]);
    expect(await refreshed()).toBe(true);
  });
});
