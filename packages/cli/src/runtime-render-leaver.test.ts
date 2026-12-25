// A page kept for everybody, through the real pipeline: the visitor it is rendered for hangs up, or
// their request meets its deadline, and neither cancels the reads the page is made of. A `load` that
// caught a cancelled read had its "no rows" kept, an `isr` page for its ttl and a `static` one for
// the life of the process; refused instead, a page slower than the deadline was never kept at all.

import { afterAll, afterEach, expect, jest, test } from 'bun:test';
import { isolateGraph } from '@ultimat3/cache';
import { throwIfAborted, useContext } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { clearRoutes, defineRoute, h, registerRoute } from '@ultimat3/render';
import { isrController } from '@ultimat3/render/server';
import { appRoutes } from './runtime-render';

const BUILD_ID = 'leaver-under-test';
const restoreGraph = isolateGraph();
let loads = 0;
let title = 'three articles';
let entered: ReturnType<typeof Promise.withResolvers<void>>;
let gate: ReturnType<typeof Promise.withResolvers<void>>;

afterEach(() => {
  jest.useRealTimers();
  clearRoutes();
});
afterAll(() => {
  isrController().attach()();
  restoreGraph();
});

/** `/news`: its one read is cancelled by the signal it runs under, and its `load` catches that. */
function serving(render: 'isr' | 'static', requestTimeoutMs?: number) {
  loads = 0;
  title = 'three articles';
  entered = Promise.withResolvers<void>();
  gate = Promise.withResolvers<void>();
  const load = async (): Promise<{ readonly title: string }> => {
    loads += 1;
    const ctx = useContext();
    entered.resolve();
    await gate.promise;
    try {
      throwIfAborted(ctx);
      return { title };
    } catch {
      return { title: 'no articles yet' };
    }
  };
  const page = { load, offline: 'network-only', hydrate: 'never', budget: { js: '0kb' } } as const;
  const meta = () => ({ title: 'News', description: 'a page kept for everybody' });
  registerRoute({
    file: 'apps/web/site/news/page.tsx',
    component: (props: { readonly data?: { readonly title?: string } }) =>
      h('h1', {}, props.data?.title ?? ''),
    config:
      render === 'isr'
        ? defineRoute({ ...page, meta, render, revalidate: { ttl: '1h' } })
        : defineRoute({ ...page, meta, render }),
  });
  const server = httpServer({
    routes: appRoutes({ buildId: BUILD_ID, memoStatic: true }),
    role: 'web',
    config: defineHttpConfig({
      dev: true,
      buildId: BUILD_ID,
      rateLimit: { scope: 'process' },
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    }),
  });
  return (signal?: AbortSignal, host = 'dev.test') =>
    server.fetch(new Request(`http://${host}/news`, signal === undefined ? {} : { signal }));
}

test.each(['isr', 'static'] as const)('%s: the visitor hangs up while it renders', async (mode) => {
  const get = serving(mode);
  const leaver = new AbortController();
  const left = get(leaver.signal).catch(() => undefined);
  await entered.promise;
  leaver.abort();
  gate.resolve();
  await left;
  expect(await (await get()).text()).toContain('three articles');
  expect(loads).toBe(1);
});

test.each(['isr', 'static'] as const)('%s: slower than the request may take', async (mode) => {
  const get = serving(mode, 20);
  // real-clock: the pipeline's own deadline timer is what is under test, 20 ms of it.
  expect((await get()).status).toBe(504);
  gate.resolve();
  const next = await get();
  expect([next.status, loads]).toEqual([200, 1]);
  expect(await next.text()).toContain('three articles');
});

// 33.2.0 ended a hung read with the request it was started in. Run to its end without a limit, it
// held that request's slot for good, and the first hung `load` of a `static` page held the page.
test.each(['isr', 'static'] as const)(
  '%s: a render that hangs gives its slot back',
  async (mode) => {
    jest.useFakeTimers();
    const get = serving(mode);
    const first = get();
    await entered.promise;
    jest.advanceTimersByTime(30_000);
    expect((await first).status).toBe(504);
    // Its read comes back at last, cancelled, and what `load` made of that is nobody's page.
    gate.resolve();
    const next = await get();
    expect(next.status).toBe(200);
    expect(await next.text()).toContain('three articles');
    expect(loads).toBe(2);
  },
);

test.each(['isr', 'static'] as const)(
  '%s: what a given-up render ends with is not kept',
  async (mode) => {
    jest.useFakeTimers();
    const get = serving(mode);
    const first = get();
    await entered.promise;
    jest.advanceTimersByTime(30_000);
    expect((await first).status).toBe(504);
    // The cancelled read ends, and `load` turns it into an empty state, before anybody asks again.
    gate.resolve();
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
    jest.useRealTimers();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await (await get()).text()).toContain('three articles');
  },
);

// `requestTimeoutMs: 0`: no limit on the hung render, and still none of its hold on the page.
test.each(['isr', 'static'] as const)(
  '%s: a hang without any deadline frees the page',
  async (mode) => {
    jest.useFakeTimers();
    const get = serving(mode, 0);
    const hung = get();
    await entered.promise;
    const upstream = gate;
    gate = Promise.withResolvers<void>();
    gate.resolve();
    jest.advanceTimersByTime(30_000);
    expect(await (await get()).text()).toContain('three articles');
    expect(loads).toBe(2);
    upstream.resolve();
    expect((await hung).status).toBe(200);
  },
);

// Two builds of one page overlap once the first has lost its hold on it: the newer one's page stays.
test.each(['isr', 'static'] as const)(
  '%s: an older build that ends last is not kept',
  async (mode) => {
    jest.useFakeTimers();
    const get = serving(mode, 0);
    const slow = get();
    await entered.promise;
    const upstream = gate;
    gate = Promise.withResolvers<void>();
    gate.resolve();
    jest.advanceTimersByTime(30_000);
    title = 'the new price';
    expect(await (await get()).text()).toContain('the new price');
    title = 'the old price';
    upstream.resolve();
    expect(await (await slow).text()).toContain('the old price');
    expect(await (await get()).text()).toContain('the new price');
    expect(loads).toBe(2);
  },
);

// Each `Host` is a page of its own while the app declares no origin, as each `/blog/:slug` is: a crowd
// that asks for pages nobody has yet and hangs up had every one of them read to its end, and the
// visitors who stayed waited for the connections.
test.each(['isr', 'static'] as const)(
  '%s: a crowd that hangs up does not have every page read to its end',
  async (mode) => {
    const get = serving(mode);
    let given = 0;
    const crowd = Array.from({ length: 12 }, (_, at) => {
      const leaver = new AbortController();
      const left = get(leaver.signal, `h${at}.test`).then((response) => {
        if (response.status === 499) given += 1;
      });
      return { leaver, left };
    });
    const stayer = get(undefined, 'h11.test');
    while (loads < 12) await new Promise((resolve) => setImmediate(resolve));
    for (const { leaver } of crowd) leaver.abort();
    for (const { left } of crowd.slice(4, 11)) await left;
    // Four are finished for the next visitor, the one somebody waits for is finished for them.
    expect(given).toBe(7);
    gate.resolve();
    expect(await (await stayer).text()).toContain('three articles');
    await Promise.all(crowd.map(({ left }) => left));
    expect([given, loads]).toEqual([7, 12]);
    // A page given up is made for whoever asks next, never kept as what `load` made of the abort.
    expect(await (await get(undefined, 'h7.test')).text()).toContain('three articles');
    expect(await (await get(undefined, 'h2.test')).text()).toContain('three articles');
    expect(loads).toBe(13);
  },
);
