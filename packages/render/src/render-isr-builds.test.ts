// Two builds of one app over one page store: while a deploy rolls, after it, and after it is undone.
// A page names its own build's stylesheet, so neither build may be answered the other's; and a bust
// on either reaches both, or a rollback serves what was true before the deploy as fresh.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { CacheTag } from '@ultimat3/cache';
import { isolateGraph, resetGraph, tag } from '@ultimat3/cache';
import { clearRoutes, describePages } from './registry';
import { isrController } from './render-isr';
import { NO_BUILD } from './render-isr-builds';
import { isrKeyIn, isrRouteWith } from './render-isr-fixture';
import type { IsrStore, MemoryIsrStore } from './render-isr-store';
import { memoryIsrStore } from './render-isr-store';
import type { RevalidateConfig } from './route';

const postTag: CacheTag = tag('post');
const POST = 'apps/web/site/blog/[slug]/page.tsx';
const KEY = isrKeyIn('/blog/a');
const restoreGraph = isolateGraph();

let shared: MemoryIsrStore;
let price: string;
let clock: number;
let renders: string[];

beforeEach(() => {
  clearRoutes();
  resetGraph();
  shared = memoryIsrStore();
  price = '10';
  clock = 0;
  renders = [];
});
afterAll(() => {
  clearRoutes();
  restoreGraph();
});

/** A pod of `build`; `33.2` keyed no build, which is what a controller without one still does. */
function pod(build: string, store: IsrStore = shared) {
  const isr = isrController({
    store,
    buildId: build === '33.2' ? NO_BUILD : build,
    routes: describePages,
    now: () => clock,
    // What each pod remembers is its own; here they share one process, so no graph: the store alone.
    isrDependents: () => [],
  });
  return {
    isr,
    visit: async (render?: () => string | { html: string; status: number }) => {
      const { state, entry } = await isr.serve(
        KEY,
        render ??
          (() => {
            renders.push(build);
            return `${build} at ${price}`;
          }),
      );
      while (isr.inflight() > 0) await new Promise((resolve) => setImmediate(resolve));
      return `${state}: ${entry.html}`;
    },
  };
}
const routeWith = (revalidate: Partial<RevalidateConfig> = {}): void =>
  isrRouteWith(POST, { tags: [postTag], ...revalidate });

test('a new build renders its own page, though the old one is fresh for ever', async () => {
  routeWith();
  expect(await pod('one').visit()).toBe('miss: one at 10');
  expect(await pod('two').visit()).toBe('miss: two at 10');
  expect(await pod('two').visit()).toBe('hit: two at 10');
});

test('while both run, each keeps its page: one render a build, however the visits fall', async () => {
  routeWith();
  const [old, next] = [pod('one'), pod('two')];
  for (let at = 0; at < 50; at += 1) {
    expect(await old.visit()).toEndWith('one at 10');
    expect(await next.visit()).toEndWith('two at 10');
  }
  expect(renders).toEqual(['one', 'two']);
});

// Each as its route declared, whichever build wrote: once more while a new one renders, or withdrawn.
test.each<[string, Partial<RevalidateConfig>, readonly string[]]>([
  ['stale', {}, ['stale: one at 10', 'hit: one at 99']],
  ['purge', { onInvalidate: 'purge', ttl: '10m' }, ['miss: one at 99', 'hit: one at 99']],
])(
  '%s: rolled back after a write, the old build does not serve its old page as fresh',
  async (_w, how, seen) => {
    routeWith(how);
    await pod('one').visit();
    const next = pod('two');
    await next.visit();
    price = '99';
    await next.isr.revalidateByTags([postTag]);
    const old = pod('one');
    expect([await old.visit(), await old.visit()]).toEqual([...seen]);
  },
);

// Deleted by the other build, there was no copy to answer with while the upstream was down: an error on
// every page, on both builds, for as long as a deploy rolled.
test('while both run, a write heard by both leaves each its copy to answer with', async () => {
  routeWith();
  const [old, next] = [pod('one'), pod('two')];
  await old.visit();
  await next.visit();
  await next.isr.revalidateByTags([postTag]);
  await old.isr.revalidateByTags([postTag]);
  const down = () => ({ html: 'try again', status: 503 });
  expect(await old.visit(down)).toBe('stale: one at 10');
  expect(await next.visit(down)).toBe('stale: two at 10');
});

test('a page of the old build that is still rendering when the new one busts is not kept', async () => {
  routeWith({ onInvalidate: 'purge', ttl: '10m' });
  const gate = Promise.withResolvers<string>();
  const slow = pod('one').isr.serve(KEY, () => gate.promise);
  await new Promise((resolve) => setImmediate(resolve));
  await pod('two').isr.revalidateByTags([postTag]);
  gate.resolve('one at 10');
  await slow;
  price = '99';
  expect(await pod('one').visit()).toBe('miss: one at 99');
});

test.each<[string, Partial<RevalidateConfig>, readonly (boolean | undefined)[]]>([
  ['stale', {}, [true, true]],
  ['purge', { onInvalidate: 'purge', ttl: '10m' }, []],
])('%s: a bust reaches the copies of every build', async (_w, how, marked) => {
  routeWith(how);
  await pod('one').visit();
  const next = pod('two');
  await next.visit();
  expect(shared.paths()).toHaveLength(2);
  expect(await next.isr.revalidateByTags([postTag])).toEqual([KEY]);
  expect(shared.paths().map((key) => shared.get(key)?.stale)).toEqual([...marked]);
});

// 33.2 held a page once, whichever build had rendered it, so one mark was enough.
describe('one page named by itself', () => {
  test('is marked in the copy of every build, and no other page is', async () => {
    routeWith();
    const other = isrKeyIn('/blog/b');
    await pod('one').isr.serve(other, () => 'another page');
    for (const build of ['33.2', 'one', 'two']) await pod(build).visit();
    expect(await pod('two').isr.markStale(KEY)).toBe(true);
    expect(await pod('one').visit()).toBe('stale: one at 10');
    expect(await pod('33.2').visit()).toBe('stale: 33.2 at 10');
    expect((await pod('one').isr.serve(other, () => 'rendered again')).state).toBe('hit');
  });

  test('is said to be held when only another build has it', async () => {
    routeWith();
    await pod('one').visit();
    expect(await pod('two').isr.markStale(KEY)).toBe(true);
    expect(await pod('two').isr.markStale(isrKeyIn('/blog/none'))).toBe(false);
  });

  test('by the graph, under a tag no route has: the same', async () => {
    routeWith();
    for (const build of ['one', 'two']) await pod(build).visit();
    const next = isrController({
      store: shared,
      buildId: 'two',
      routes: describePages,
      isrDependents: () => [KEY],
    });
    expect(await next.revalidateByTags([tag('member')])).toEqual([KEY]);
    expect(shared.paths().map((key) => shared.get(key)?.stale)).toEqual([true, true]);
  });
});

test('every page forgotten: of every build', async () => {
  routeWith();
  for (const build of ['33.2', 'one', 'two']) await pod(build).visit();
  await pod('two').isr.forgetAll();
  expect(shared.paths()).toEqual([]);
});

test('a controller without a build names its own pages alone', async () => {
  routeWith();
  await pod('two').visit();
  const old = pod('33.2');
  await old.visit();
  expect(await old.isr.revalidateByTags([postTag])).toEqual([KEY]);
  expect(shared.paths().map((key) => shared.get(key)?.stale)).toEqual([true, true]);
});

test('the pages of a route the bust does not own stay, whoever rendered them', async () => {
  routeWith();
  isrRouteWith('apps/web/site/team/page.tsx', { tags: [tag('member')] });
  await pod('one').isr.serve(isrKeyIn('/team'), () => 'the team');
  await pod('two').isr.revalidateByTags([postTag]);
  expect(shared.paths()).toHaveLength(1);
});

test('the controller names pages, never the keys they are held under', async () => {
  routeWith();
  const { isr, visit } = pod('a&b=c?');
  await visit();
  expect(await isr.store().paths()).toEqual([KEY]);
  expect((await isr.store().get(KEY))?.path).toBe(KEY);
  await isr.store().delete(KEY);
  expect(shared.paths()).toEqual([]);
});

// 33.2 wrote and read the page's own key. Upgraded and rolled back, it finds what it left there.
test('beside a pod of 33.2, neither serves the other and each busts both', async () => {
  routeWith();
  const [old, next] = [pod('33.2'), pod('two')];
  await old.visit();
  expect(await next.visit()).toBe('miss: two at 10');
  price = '99';
  await next.isr.revalidateByTags([postTag]);
  expect(await old.visit()).toBe('stale: 33.2 at 10');
  expect(await old.visit()).toBe('hit: 33.2 at 99');
  expect(await next.visit()).toBe('stale: two at 10');
  expect(await next.visit()).toBe('hit: two at 99');
  price = '120';
  await old.isr.revalidateByTags([postTag]);
  expect(await next.visit()).toBe('stale: two at 99');
});

// Nothing busts a page that has a ttl alone, so rolled back to after three weeks its build finds a copy of
// three weeks ago: answered once more while a new one renders, as every expired page is, for as long as
// the route allows.
describe('a page that expired before this process began', () => {
  const HOUR = 3_600_000;
  const rolledBack = async (maxStale: Partial<RevalidateConfig> = {}) => {
    isrRouteWith(POST, { ttl: '10m', ...maxStale });
    await pod('one').visit();
    clock = 504 * HOUR;
    price = '99';
    return pod('one');
  };

  test('is answered at once, and renewed behind its first visitor', async () => {
    const old = await rolledBack();
    expect(await old.visit()).toBe('stale: one at 10');
    expect(await old.visit()).toBe('hit: one at 99');
  });

  test('is no answer past the `maxStale` of its route', async () => {
    const old = await rolledBack({ maxStale: '1d' });
    expect(await old.visit()).toBe('miss: one at 99');
  });

  test('one still inside its ttl is a hit for the process that comes after', async () => {
    isrRouteWith(POST, { ttl: '10m' });
    await pod('one').visit();
    clock = HOUR / 10;
    expect(await pod('one').visit()).toBe('hit: one at 10');
  });
});
