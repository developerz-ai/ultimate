// An `isr` page is kept for everybody, so the visit it is rendered in decides nothing about it. The
// visitor who started the render may close the tab, and their request may meet its deadline: both
// abort `ctx.signal`, which cancels a read, and a `load` that catches one answers "no rows".

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { ctxOf, runWithContext, throwIfAborted, useContext } from '@ultimat3/core';
import { clearRoutes, describePages, registerRoute } from './registry';
import { isrController } from './render-isr';
import type { IsrController } from './render-isr-types';
import type { RouteMetaFn } from './route';
import { defineRoute } from './route';

const meta = (() => ({ title: 'T', description: 'd'.repeat(60) })) as unknown as RouteMetaFn;
const HOUR_MS = 3_600_000;
const PAGE = '<p>three articles</p>';

let time = 0;
let renders = 0;
let gate: ReturnType<typeof Promise.withResolvers<void>>;
let isr: IsrController;

beforeEach(() => {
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
  time = 0;
  renders = 0;
  gate = Promise.withResolvers<void>();
  isr = isrController({ routes: describePages, now: () => time });
});
afterEach(() => clearRoutes());

type Page = string | { html: string; status: number };

/** A page whose one read is cancelled by the signal it runs under; `caught` is what `load` makes of it. */
const reading = (caught?: Page) => async (): Promise<Page> => {
  renders += 1;
  const ctx = useContext();
  await gate.promise;
  try {
    throwIfAborted(ctx);
    return PAGE;
  } catch (error) {
    if (caught === undefined) throw error;
    return caught;
  }
};

const visit = (render: () => Promise<Page>, signal = new AbortController().signal) =>
  runWithContext(ctxOf({ signal }), () => isr.serve('/about', render));

test.each<[string, Page | undefined]>([
  ['throws', undefined],
  ['answers an empty state', '<p>no articles yet</p>'],
  ['answers a 503', { html: '<p>try later</p>', status: 503 }],
])(
  'a load that %s for a cancelled read: the leaver costs nobody the page',
  async (_what, caught) => {
    const render = reading(caught);
    const leaver = new AbortController();
    const left = visit(render, leaver.signal);
    const joined = visit(render);
    leaver.abort();
    gate.resolve();

    await left;
    expect((await joined).entry).toMatchObject({ html: PAGE, status: 200 });
    expect(await visit(render)).toMatchObject({ state: 'hit', entry: { html: PAGE } });
    expect(renders).toBe(1);
  },
);

// A page slower than `requestTimeoutMs` answers its first visitor 504, and is there for the next. The
// same when every visitor leaves early: refusing such a render left the page without one for good.
test('a render its request no longer waits for is stored all the same', async () => {
  const slow = async (): Promise<Page> => {
    renders += 1;
    await gate.promise;
    return PAGE;
  };
  const deadline = new AbortController();
  const first = visit(slow, deadline.signal);
  deadline.abort(new DOMException('request timed out', 'TimeoutError'));
  gate.resolve();
  await first;
  expect((await visit(slow)).state).toBe('hit');
  expect(renders).toBe(1);
});

test('a refresh behind a visitor who left renews the page', async () => {
  const render = reading('<p>no articles yet</p>');
  gate.resolve();
  await visit(render);

  time += 2 * HOUR_MS;
  gate = Promise.withResolvers<void>();
  const leaver = new AbortController();
  expect((await visit(render, leaver.signal)).state).toBe('stale');
  leaver.abort();
  gate.resolve();
  while (isr.inflight() > 0) await new Promise((resolve) => setImmediate(resolve));
  expect(await visit(render)).toMatchObject({ state: 'hit', entry: { html: PAGE } });
});
