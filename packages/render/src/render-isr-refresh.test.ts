// How many stale pages of a route are refreshed at once. Each was answered and forgotten by its visitor, so a
// crowd on four hundred of them started four hundred renders, and a healthy visitor waited 3.7 s for
// a connection. Held open by hand, never by a clock.

import { afterAll, beforeEach, expect, jest, test } from 'bun:test';
import type { CacheTag } from '@ultimat3/cache';
import { isolateGraph, resetGraph, tag } from '@ultimat3/cache';
import { MAX_UNWATCHED_RENDERS } from './kept-render';
import { clearRoutes, describePages } from './registry';
import { DEFAULT_ISR_REGENERATE_DEADLINE_MS, isrController } from './render-isr';
import { isrKeyIn, isrRouteWith } from './render-isr-fixture';

const postTag: CacheTag = tag('post');
const restoreGraph = isolateGraph();
beforeEach(() => {
  clearRoutes();
  resetGraph();
  isrRouteWith('apps/web/site/blog/[slug]/page.tsx', { tags: [postTag] });
});
afterAll(() => {
  clearRoutes();
  restoreGraph();
});

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** `count` pages, held and marked stale; every render from here on waits for `finish`. */
async function stalePages(count: number) {
  const isr = isrController({ routes: describePages });
  const keys = Array.from({ length: count }, (_, at) => isrKeyIn(`/blog/${at}`));
  for (const key of keys) await isr.serve(key, () => 'old');
  await isr.revalidateByTags([postTag]);
  const rendering: ((html: string) => void)[] = [];
  let begun = 0;
  const visit = (key: string) =>
    isr.serve(key, () => {
      begun += 1;
      const gate = Promise.withResolvers<string>();
      rendering.push(gate.resolve);
      return gate.promise;
    });
  return {
    isr,
    keys,
    visit,
    crowd: async () => {
      const served = await Promise.all(keys.map(visit));
      await turn();
      return served;
    },
    begun: () => begun,
    finish: async () => {
      for (const done of rendering.splice(0)) done('new');
      await turn();
    },
  };
}

test('a crowd on stale pages is answered them all, and starts four renders', async () => {
  const pages = await stalePages(40);
  const served = await pages.crowd();
  expect(served.every((each) => each.state === 'stale' && each.entry.html === 'old')).toBe(true);
  expect(served.filter((each) => each.regenerating)).toHaveLength(MAX_UNWATCHED_RENDERS);
  expect(pages.begun()).toBe(MAX_UNWATCHED_RENDERS);
});

test('the pages passed over are refreshed for the visitors after, four at a time', async () => {
  const pages = await stalePages(10);
  for (const begun of [4, 8, 10]) {
    await pages.crowd();
    expect(pages.begun()).toBe(begun);
    await pages.finish();
  }
  const served = await pages.crowd();
  expect(served.every((each) => each.state === 'hit' && each.entry.html === 'new')).toBe(true);
});

test('four that never end give their places back at the deadline', async () => {
  const pages = await stalePages(5);
  jest.useFakeTimers();
  try {
    await Promise.all(pages.keys.map(pages.visit));
    const asked = async () => (await pages.visit(pages.keys[4] ?? '')).regenerating;
    expect(await asked()).toBe(false);
    jest.advanceTimersByTime(DEFAULT_ISR_REGENERATE_DEADLINE_MS);
    for (let i = 0; i < 80; i += 1) await Promise.resolve();
    expect(await asked()).toBe(true);
  } finally {
    jest.useRealTimers();
  }
  await pages.finish();
});

test('a route has places of its own: four of another that never end take none of them', async () => {
  isrRouteWith('apps/web/site/team/[slug]/page.tsx', { tags: [postTag] });
  const pages = await stalePages(5);
  await pages.isr.serve(isrKeyIn('/team/a'), () => 'old');
  await pages.isr.markStale(isrKeyIn('/team/a'));
  await pages.crowd();
  expect((await pages.visit(isrKeyIn('/team/a'))).regenerating).toBe(true);
  await pages.finish();
});

test('a page nobody has yet is rendered for its visitor, however many are being refreshed', async () => {
  const pages = await stalePages(40);
  await pages.crowd();
  const cold = pages.visit(isrKeyIn('/blog/cold'));
  await turn();
  await pages.finish();
  expect(await cold).toMatchObject({ state: 'miss', entry: { html: 'new' } });
});
