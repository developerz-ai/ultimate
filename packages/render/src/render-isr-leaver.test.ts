// An `isr` page is kept for everybody, so the visit it is rendered in decides nothing about it. The
// visitor who started the render may close the tab, and their request may meet its deadline: both
// abort `ctx.signal`, which cancels a read, and a `load` that catches one answers "no rows".

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { ctxOf, runWithContext, throwIfAborted, useContext } from '@ultimat3/core';
import { MAX_UNWATCHED_RENDERS } from './kept-render';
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

const visit = (
  render: () => Promise<Page>,
  signal = new AbortController().signal,
  path = '/about',
) => runWithContext(ctxOf({ signal }), () => isr.serve(path, render));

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

/** As many pages of the route as may run on for nobody, each left by its visitor; `end` lets them finish. */
async function crowdThatLeft(): Promise<() => Promise<unknown>> {
  const held = Promise.withResolvers<Page>();
  const leaver = new AbortController();
  const left = Array.from({ length: MAX_UNWATCHED_RENDERS }, (_, at) =>
    visit(() => held.promise, leaver.signal, `/about?at=${at}`),
  );
  await Promise.resolve();
  leaver.abort();
  return () => {
    held.resolve(PAGE);
    return Promise.all(left);
  };
}

test('behind a crowd that left, a page somebody waits for is rendered to its end', async () => {
  const end = await crowdThatLeft();
  const render = reading();
  const leaver = new AbortController();
  const left = visit(render, leaver.signal);
  const joined = visit(render);
  leaver.abort();
  gate.resolve();
  await left;
  expect((await joined).entry.html).toBe(PAGE);
  expect(renders).toBe(1);
  await end();
});

// The visitor who arrives as the render is given up on must not be handed the cancellation.
test('behind a crowd that left, a page nobody waits for is given up, and the next visitor gets it', async () => {
  const end = await crowdThatLeft();
  const render = reading('<p>no articles yet</p>');
  const leaver = new AbortController();
  const left = visit(render, leaver.signal).then(
    () => 'answered',
    (error: { code?: string }) => error.code,
  );
  await new Promise((resolve) => setImmediate(resolve));
  leaver.abort();
  const next = visit(render);
  gate.resolve();
  expect(await left).toBe('X_ABORTED');
  expect(await next).toMatchObject({ state: 'miss', entry: { html: PAGE } });
  expect(await visit(render)).toMatchObject({ state: 'hit', entry: { html: PAGE } });
  expect(renders).toBe(2);
  await end();
});

test('a refresh behind a stale page has nobody to lose, and is never given up', async () => {
  gate.resolve();
  await visit(reading());
  time += 2 * HOUR_MS;
  gate = Promise.withResolvers<void>();
  const end = await crowdThatLeft();
  const leaver = new AbortController();
  expect((await visit(reading(), leaver.signal)).state).toBe('stale');
  leaver.abort();
  gate.resolve();
  await end();
  while (isr.inflight() > 0) await new Promise((resolve) => setImmediate(resolve));
  expect((await visit(reading())).state).toBe('hit');
});
