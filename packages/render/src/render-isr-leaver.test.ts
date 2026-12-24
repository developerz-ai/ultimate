// Two visitors share one `isr` render. The one who started it closing the tab ends their own wait
// and nobody else's: whoever joined gets the page.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, runWithContext, throwIfAborted, useContext } from '@ultimat3/core';
import { clearRoutes, describePages, registerRoute } from './registry';
import { isrController } from './render-isr';
import type { RouteMetaFn } from './route';
import { defineRoute } from './route';

const meta = (() => ({ title: 'T', description: 'd'.repeat(60) })) as unknown as RouteMetaFn;

afterEach(() => clearRoutes());

const about = () =>
  registerRoute({
    file: 'apps/web/site/about/page.tsx',
    config: defineRoute({
      render: 'isr',
      revalidate: { ttl: '1h' },
      offline: 'precache',
      hydrate: 'never',
      meta,
    }),
  });

test('the visitor who started an isr render leaves: the one who joined it still gets the page', async () => {
  about();
  const isr = isrController({ routes: describePages });
  const gate = Promise.withResolvers<void>();
  let renders = 0;
  const render = async (path: string): Promise<string> => {
    renders += 1;
    await gate.promise;
    // What a page's first read does once its visitor is gone.
    throwIfAborted(useContext());
    return `<p>${path}</p>`;
  };
  const visit = (signal: AbortSignal) =>
    runWithContext(ctxOf({ signal }), () => isr.serve('/about', render));

  const leaver = new AbortController();
  const left = visit(leaver.signal).then(
    () => 'served',
    () => 'gone',
  );
  const stayed = visit(new AbortController().signal);
  leaver.abort();
  gate.resolve();

  expect((await stayed).state).toBe('miss');
  expect(await left).toBe('gone');
  // The leaver's own, cut short, and one more for the visitor still there.
  expect(renders).toBe(2);
});

// A `load` that catches its reads turns the leaver's cancelled one into "no rows" or a 503, and the
// render then succeeds: a page like any other, kept for the hour and served to everybody.
test.each([
  ['an empty state', '<p>no articles yet</p>'],
  ['a 503', { html: '<p>try later</p>', status: 503 }],
])(
  'a load that answers %s for its cancelled read: nobody else is served it',
  async (_what, empty) => {
    about();
    const isr = isrController({ routes: describePages });
    const gate = Promise.withResolvers<void>();
    const render = async (): Promise<string | { html: string; status: number }> => {
      await gate.promise;
      try {
        throwIfAborted(useContext());
        return '<p>three articles</p>';
      } catch {
        return empty;
      }
    };
    const visit = (signal: AbortSignal) =>
      runWithContext(ctxOf({ signal }), () => isr.serve('/about', render));

    const leaver = new AbortController();
    const left = visit(leaver.signal).catch(() => 'gone');
    const joined = visit(new AbortController().signal);
    leaver.abort();
    gate.resolve();

    expect(await left).toBe('gone');
    expect((await joined).entry).toMatchObject({ html: '<p>three articles</p>', status: 200 });
    const next = await visit(new AbortController().signal);
    expect([next.state, next.entry.html]).toEqual(['hit', '<p>three articles</p>']);
  },
);

test('a refresh behind a visitor who left keeps the copy held, and the next visitor renews it', async () => {
  about();
  let time = 0;
  const isr = isrController({ routes: describePages, now: () => time });
  let gate = Promise.withResolvers<void>();
  let page = '<p>old</p>';
  const render = async (): Promise<string> => {
    await gate.promise;
    return useContext().signal.aborted ? '<p>no articles yet</p>' : page;
  };
  const visit = (signal: AbortSignal) =>
    runWithContext(ctxOf({ signal }), () => isr.serve('/about', render));
  gate.resolve();
  await visit(new AbortController().signal);

  time += 2 * 3_600_000;
  page = '<p>new</p>';
  gate = Promise.withResolvers<void>();
  const leaver = new AbortController();
  expect((await visit(leaver.signal)).state).toBe('stale');
  leaver.abort();
  gate.resolve();
  while (isr.inflight() > 0) await new Promise((resolve) => setImmediate(resolve));

  expect((await visit(new AbortController().signal)).entry.html).toBe('<p>old</p>');
  while (isr.inflight() > 0) await new Promise((resolve) => setImmediate(resolve));
  expect((await visit(new AbortController().signal)).entry.html).toBe('<p>new</p>');
});
