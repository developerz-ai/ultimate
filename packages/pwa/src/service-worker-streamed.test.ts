// The streamed-response path through the worker, executed.

import { describe, expect, test } from 'bun:test';
import { generateServiceWorker } from './service-worker';
import { config, SW_ORIGIN, swHarness } from './service-worker-harness-fixture';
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
    ['a private stream (network-first)', '/feed', { 'x-ultimate-scope': 's1' }, 'never'],
    ['a private stream that is kept', '/feed', { 'x-ultimate-scope': 's1' }, 'last-member'],
    ['a shareable isr page (network-first)', '/about', {}, 'never'],
    ['a shareable ssr page (network-first)', '/news', {}, 'never'],
    ['a shareable page (stale-while-revalidate, by override)', '/legacy', {}, 'never'],
  ] as const)(
    '%s: the page reads the first chunk before the body ends',
    async (_label, path, extra, personalPages) => {
      const sw = swHarness();
      const app = { ...config, offline: { ...config.offline, personalPages } };
      sw.load(generateServiceWorker(streamedRoutes, app, 'build-1').source);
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
      // Whole, from the copy made meanwhile; the mode that keeps no private page has none.
      sw.goOffline();
      const kept = personalPages === 'last-member' || !('x-ultimate-scope' in extra);
      expect(await navigate(sw, path)).toBe(kept ? 'first chunk and the rest' : '');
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
