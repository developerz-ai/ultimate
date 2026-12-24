// A page store that is down, or that refuses one write: the visitor gets the page all the same, no
// edge keeps it, a bust still takes down what it can and says what it could not.

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import type { CacheTag } from '@ultimat3/cache';
import { invalidateTags, isolateGraph, isolateTiers, resetGraph, tag } from '@ultimat3/cache';
import type { LogSink } from '@ultimat3/core';
import { installLogSink } from '@ultimat3/core';
import { clearRoutes, describePages } from './registry';
import { isrController } from './render-isr';
import { isrKeyIn, isrRouteWith } from './render-isr-fixture';
import { STORE_AGAIN_MS, STORE_ANSWER_MS } from './render-isr-keep';
import type { IsrStore, MemoryIsrStore } from './render-isr-store';
import { memoryIsrStore } from './render-isr-store';

const postTag: CacheTag = tag('post');
const KEY = isrKeyIn('/blog/a');
const restoreGraph = isolateGraph();
const restoreTiers = isolateTiers();
let lines: string[];
let releaseSink: () => void;
beforeEach(() => {
  clearRoutes();
  resetGraph();
  isrRouteWith('apps/web/site/blog/[slug]/page.tsx', { tags: [postTag], ttl: '1m' });
  lines = [];
  const sink: LogSink = (line) => void lines.push(line);
  releaseSink = installLogSink(sink);
});
afterEach(() => releaseSink());
afterAll(() => {
  clearRoutes();
  restoreGraph();
  restoreTiers();
});

type Method = 'get' | 'set' | 'delete' | 'markStale' | 'paths' | 'sample' | 'bump';

/** A store that refuses these calls, as a disk does: with a rejected promise. */
function refusing(refused: Set<Method>, inner: MemoryIsrStore = memoryIsrStore()): IsrStore {
  const asked =
    <A extends readonly unknown[], T>(name: Method, call: (...args: A) => T) =>
    async (...args: A): Promise<T> =>
      refused.has(name) ? Promise.reject(new TypeError(`${name} refused`)) : call(...args);
  return {
    tagFence: {
      sample: asked('sample', inner.tagFence.sample),
      bump: asked('bump', inner.tagFence.bump),
      setIfCurrent: asked('set', inner.tagFence.setIfCurrent),
    },
    get: asked('get', inner.get),
    set: asked('set', inner.set),
    markStale: asked('markStale', inner.markStale),
    delete: asked('delete', inner.delete),
    paths: asked('paths', inner.paths),
  };
}
const settled = async (isr: { inflight(): number }): Promise<void> => {
  while (isr.inflight() > 0) await new Promise((resolve) => setImmediate(resolve));
};

describe('a visitor of a page whose store is down', () => {
  test.each<[string, readonly Method[]]>([
    ['every call', ['get', 'set', 'delete', 'markStale', 'paths', 'sample', 'bump']],
    ['a read', ['get']],
    ['the fence', ['sample']],
    ['a write', ['set']],
    ['a write, and what it held cannot be deleted', ['set', 'delete']],
  ])(
    'gets the page, rendered for them and not kept by an edge: %s refused',
    async (_w, refused) => {
      const isr = isrController({ store: refusing(new Set(refused)), routes: describePages });
      const served = await isr.serve(KEY, () => '<p>the page</p>');
      expect([served.state, served.result.body, served.result.status]).toEqual([
        'miss',
        '<p>the page</p>',
        200,
      ]);
      if (!refused.includes('get') || refused.includes('set')) {
        expect(served.result.headers['cache-control']).toBe('private, no-store');
      }
      expect(lines.join('\n')).toContain('isr.store.failed');
    },
  );

  test('those who joined take the same render: it is not one older than a write', async () => {
    const isr = isrController({ store: refusing(new Set(['set'])), routes: describePages });
    let renders = 0;
    const gate = Promise.withResolvers<void>();
    const render = async () => {
      renders += 1;
      await gate.promise;
      return '<p>the page</p>';
    };
    const crowd = [isr.serve(KEY, render), isr.serve(KEY, render), isr.serve(KEY, render)];
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();
    for (const served of await Promise.all(crowd)) {
      expect(served.result.body).toBe('<p>the page</p>');
    }
    expect(renders).toBe(1);
  });

  test('a store that never answers is waited for two seconds, not for the whole request', async () => {
    jest.useFakeTimers();
    try {
      const hangs = () => new Promise<never>(() => undefined);
      const store: IsrStore = {
        tagFence: { sample: hangs, bump: hangs, setIfCurrent: hangs },
        get: hangs,
        set: hangs,
        markStale: hangs,
        delete: hangs,
        paths: hangs,
      };
      const isr = isrController({ store, routes: describePages });
      let body: unknown;
      const visit = () =>
        void isr.serve(KEY, () => '<p>the page</p>').then((served) => (body = served.result.body));
      visit();
      const turns = async (): Promise<void> => {
        for (let i = 0; i < 50; i += 1) await Promise.resolve();
      };
      jest.advanceTimersByTime(STORE_ANSWER_MS - 1);
      await turns();
      expect(body).toBeUndefined();
      jest.advanceTimersByTime(1);
      await turns();
      expect(body).toBe('<p>the page</p>');
      expect(lines.join('\n')).toContain('X_TIMEOUT');
      // Nor does anybody after them: it is asked on the side whether it answers again.
      const told = lines.length;
      body = undefined;
      visit();
      await turns();
      expect(body).toBe('<p>the page</p>');
      expect(lines).toHaveLength(told);
      jest.advanceTimersByTime(STORE_AGAIN_MS + STORE_ANSWER_MS);
      body = undefined;
      visit();
      await turns();
      expect(body).toBe('<p>the page</p>');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a store that writes a page once and refuses to write it again', () => {
  // Deleted instead, the next visitor waited for a render, and with the upstream down got its error.
  test('a page it cannot replace stays the answer, stale, and the failure is logged', async () => {
    let clock = 0;
    const refused = new Set<Method>();
    const isr = isrController({
      store: refusing(refused),
      routes: describePages,
      now: () => clock,
    });
    await isr.serve(KEY, () => 'first');
    refused.add('set');
    clock = 61_000;
    expect((await isr.serve(KEY, () => 'second')).result.body).toBe('first');
    await settled(isr);
    expect(lines.join('\n')).toContain('set refused');
    const next = await isr.serve(KEY, () => 'third');
    expect([next.state, next.result.body]).toEqual(['stale', 'first']);
    await settled(isr);
    refused.clear();
    await isr.serve(KEY, () => 'fourth');
    await settled(isr);
    expect((await isr.serve(KEY, () => 'fifth')).result.body).toBe('fourth');
  });

  test('a bust it cannot mark takes the page down, and says so', async () => {
    const refused = new Set<Method>();
    const isr = isrController({ store: refusing(refused), routes: describePages });
    const detach = isr.attach();
    await isr.serve(KEY, () => 'before the write');
    refused.add('markStale');
    const report = await invalidateTags([postTag]);
    expect(report.errors).toEqual([]);
    expect(lines.join('\n')).toContain('markStale refused');
    expect((await isr.serve(KEY, () => 'after the write')).result.body).toBe('after the write');
    detach();
  });

  test('a bust it can do nothing about is an error of the invalidation', async () => {
    const refused = new Set<Method>();
    const isr = isrController({ store: refusing(refused), routes: describePages });
    const detach = isr.attach();
    await isr.serve(KEY, () => 'before the write');
    refused.add('markStale').add('delete');
    const report = await invalidateTags([postTag]);
    expect(report.errors).toContainEqual({
      tier: 'isr',
      message: expect.stringContaining('delete refused'),
    });
    detach();
  });

  test('a fence it cannot move is an error too, and what is held goes all the same', async () => {
    const refused = new Set<Method>();
    const isr = isrController({
      store: refusing(refused),
      routes: describePages,
      isrDependents: () => [],
    });
    await isr.serve(KEY, () => 'before the write');
    refused.add('bump');
    const busted = await isr
      .revalidateByTags([postTag])
      .then(String, (error: Error) => error.message);
    expect(busted).toBe('bump refused');
    expect((await isr.serve(KEY, () => 'after')).state).toBe('stale');
  });
});
