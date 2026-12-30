// `noStore(data, { keepStored: true })`: a page built while its read was down is answered to whoever
// had nothing better, and never takes the place of the whole page the store already holds.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { CacheTag } from '@ultimat3/cache';
import { isolateGraph, resetGraph, tag } from '@ultimat3/cache';
import type { LogSink } from '@ultimat3/core';
import { installLogSink } from '@ultimat3/core';
import { clearRoutes, describePages } from './registry';
import { isrController } from './render-isr';
import { memoryDisk } from './render-isr-disk-fixture';
import { isrKeyIn, isrRouteWith } from './render-isr-fixture';
import { memoryIsrStore } from './render-isr-store';
import { storageIsrStore } from './render-isr-store-storage';
import type { IsrController, IsrRendered } from './render-isr-types';
import type { RevalidateConfig } from './route';
import {
  noStore,
  routeKeepsStoredOf,
  routeNoStoreOf,
  routeStatusOf,
  withStatus,
} from './route-status';

const postTag: CacheTag = tag('post');
const POST = 'apps/web/site/blog/[slug]/page.tsx';
const KEY = isrKeyIn('/blog/a');
const restoreGraph = isolateGraph();
const TTL: RevalidateConfig = { tags: [postTag], ttl: '1m' };

beforeEach(() => {
  clearRoutes();
  resetGraph();
  isrRouteWith(POST, TTL);
});

afterAll(() => {
  clearRoutes();
  restoreGraph();
});

/** What a boot hands the controller for what `load` returned (`runtime-isr-outcome.ts`). */
const rendered = (html: string, loaded: object): IsrRendered => ({
  html,
  status: routeStatusOf(loaded),
  noStore: routeNoStoreOf(loaded),
  keepStored: routeKeepsStoredOf(loaded),
});
const degraded = (): IsrRendered =>
  rendered('<p>degraded</p>', noStore({ posts: [] }, { keepStored: true }));
const whole = (): string => '<p>whole</p>';

/** Until what runs behind an answer has ended. */
async function settled(controller: IsrController): Promise<void> {
  for (let turn = 0; turn < 100 && controller.inflight() > 0; turn += 1) await Bun.sleep(0);
  expect(controller.inflight()).toBe(0);
}

/** A minute past the ttl: the copy held is stale and still an answer. */
const PAST_TTL = 61_000;

describe('unit · the mark on the data', () => {
  test('keepStored is a noStore that says one thing more, and rides beside a status', () => {
    const data = withStatus(404, noStore({ a: 1 }, { keepStored: true }));
    expect([routeNoStoreOf(data), routeKeepsStoredOf(data), routeStatusOf(data)]).toEqual([
      true,
      true,
      404,
    ]);
    const plain = noStore({ a: 1 });
    expect([routeNoStoreOf(plain), routeKeepsStoredOf(plain)]).toEqual([true, false]);
    for (const none of [undefined, null, 1, 'x', {}]) expect(routeKeepsStoredOf(none)).toBe(false);
  });

  test('the last word wins: marked again without it, the copy is dropped', () => {
    const data = { a: 1 };
    expect(routeKeepsStoredOf(noStore(noStore(data, { keepStored: true })))).toBe(false);
  });
});

describe('unit · a degraded render behind a stored page', () => {
  test('leaves it: every visitor gets the whole page, stale, until a read answers again', async () => {
    let clock = 0;
    const controller = isrController({ routes: describePages, now: () => clock });
    await controller.serve(KEY, whole);
    clock = PAST_TTL;
    await controller.serve(KEY, degraded);
    await settled(controller);

    clock += 5_000;
    const later = await controller.serve(KEY, degraded);
    expect({ state: later.state, body: later.result.body }).toEqual({
      state: 'stale',
      body: '<p>whole</p>',
    });
    // Never leased: the edge asks again, so the recovered page is not held back by this one.
    expect(later.result.headers['cache-control']).toBe('public, max-age=0, s-maxage=0');
    expect(later.result.headers['surrogate-key']).toContain('post');
    await settled(controller);

    await controller.regenerate(KEY, () => '<p>back</p>');
    const back = await controller.serve(KEY, degraded);
    expect({ state: back.state, body: back.result.body }).toEqual({
      state: 'hit',
      body: '<p>back</p>',
    });
  });

  test('is told in the log, and not rendered again by every request right behind it', async () => {
    let clock = 0;
    let renders = 0;
    const failing = (): IsrRendered => {
      renders += 1;
      return degraded();
    };
    const lines: string[] = [];
    const collect: LogSink = (line) => {
      lines.push(line);
    };
    const release = installLogSink(collect);
    try {
      const controller = isrController({ routes: describePages, now: () => clock });
      await controller.serve(KEY, whole);
      clock = PAST_TTL;
      for (let request = 0; request < 5; request += 1) {
        await controller.serve(KEY, failing);
        await settled(controller);
      }
      expect(renders).toBe(1);
      clock += 1_000;
      await controller.serve(KEY, failing);
      await settled(controller);
      expect(renders).toBe(2);
    } finally {
      release();
    }
    expect(lines.join('\n')).toContain('isr.render.unstored');
  });

  test('a page a bust marked stale keeps answering too, and no bust is forgotten by it', async () => {
    const controller = isrController({ routes: describePages });
    await controller.serve(KEY, whole);
    await controller.revalidateByTags([postTag]);
    await controller.regenerate(KEY, degraded);
    const after = await controller.serve(KEY, degraded);
    expect({ state: after.state, body: after.result.body }).toEqual({
      state: 'stale',
      body: '<p>whole</p>',
    });
  });

  test('`maxStale` still bounds it: past that the whole page is no answer any more', async () => {
    clearRoutes();
    isrRouteWith(POST, { ...TTL, maxStale: '1h' });
    let clock = 0;
    const controller = isrController({ routes: describePages, now: () => clock });
    await controller.serve(KEY, whole);
    clock = 62 * PAST_TTL;
    const served = await controller.serve(KEY, degraded);
    expect({ state: served.state, body: served.result.body }).toEqual({
      state: 'miss',
      body: '<p>degraded</p>',
    });
  });

  test('a purge still takes the page down: nothing is held back for a degraded render', async () => {
    clearRoutes();
    isrRouteWith(POST, { ...TTL, onInvalidate: 'purge', maxStale: '1h' });
    const controller = isrController({ routes: describePages });
    await controller.serve(KEY, whole);
    await controller.revalidateByTags([postTag]);
    expect((await controller.serve(KEY, degraded)).result.body).toBe('<p>degraded</p>');
    expect(await controller.store().paths()).toEqual([]);
  });
});

describe('unit · a degraded render with nothing stored', () => {
  test('is answered as it is, private, and the page is stored once the read is back', async () => {
    let clock = 0;
    let renders = 0;
    const failing = (): IsrRendered => {
      renders += 1;
      return degraded();
    };
    const controller = isrController({ routes: describePages, now: () => clock });
    for (let request = 0; request < 4; request += 1) {
      const served = await controller.serve(KEY, failing);
      expect({ status: served.result.status, body: served.result.body }).toEqual({
        status: 200,
        body: '<p>degraded</p>',
      });
      expect(served.result.headers['cache-control']).toBe('private, no-store');
      expect(served.result.headers['surrogate-key']).toBeUndefined();
      expect(served.result.headers['etag']).toBeUndefined();
    }
    expect(renders).toBe(1);
    expect(await controller.store().paths()).toEqual([]);

    clock = 1_000;
    expect((await controller.serve(KEY, whole)).result.body).toBe('<p>whole</p>');
    expect(await controller.store().paths()).toEqual([KEY]);
  });
});

describe('unit · a degraded render that says a status of its own', () => {
  test('is answered under it where nothing is stored, and never stored', async () => {
    const controller = isrController({ routes: describePages });
    const gone = (): IsrRendered =>
      rendered('<p>gone?</p>', noStore(withStatus(404, { posts: [] }), { keepStored: true }));
    const served = await controller.serve(KEY, gone);
    expect([served.result.status, served.result.headers['cache-control']]).toEqual([
      404,
      'private, no-store',
    ]);
    expect(await controller.store().paths()).toEqual([]);
  });
});

describe('unit · one store, two processes', () => {
  const stores = {
    memory: () => memoryIsrStore(),
    storage: () => storageIsrStore({ disk: memoryDisk().disk }),
  };
  for (const [name, make] of Object.entries(stores)) {
    test(`${name}: a replica whose read is down leaves the page the others answer`, async () => {
      let clock = 0;
      const options = { routes: describePages, store: make(), buildId: 'b1', now: () => clock };
      const well = isrController(options);
      const cutOff = isrController(options);
      await well.serve(KEY, whole);
      clock = PAST_TTL;
      await cutOff.regenerate(KEY, degraded);
      expect((await cutOff.serve(KEY, degraded)).result.body).toBe('<p>whole</p>');
      await settled(cutOff);

      // The replica that can read renews it, and the one that cannot answers that page as a hit.
      await well.regenerate(KEY, () => '<p>renewed</p>');
      await cutOff.regenerate(KEY, degraded);
      const hit = await cutOff.serve(KEY, degraded);
      expect({ state: hit.state, body: hit.result.body }).toEqual({
        state: 'hit',
        body: '<p>renewed</p>',
      });
    });
  }
});
