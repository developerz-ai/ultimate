// One deployment in fake time, for the five rules of `render-isr.ts`: a page store that outlives its
// pods and may be down or hang, one call at a time or all of them, rows an upstream reads, and
// visitors whose request has a limit and whose tab may close.

import { afterAll, afterEach, beforeEach, jest } from 'bun:test';
import type { CacheTag } from '@ultimat3/cache';
import { isolateGraph, resetGraph, tag } from '@ultimat3/cache';
import type { LogSink } from '@ultimat3/core';
import { ctxOf, installLogSink, runWithContext, tryUseContext, useContext } from '@ultimat3/core';
import { clearRoutes, describePages } from './registry';
import { isrController } from './render-isr';
import { NOBODYS_PAGE } from './render-isr-calls';
import { isrKeyIn, isrRouteWith } from './render-isr-fixture';
import { STORE_AGAIN_MS, STORE_ANSWER_MS } from './render-isr-keep';
import type { IsrStore, MemoryIsrStore } from './render-isr-store';
import { memoryIsrStore } from './render-isr-store';
import type { IsrController, IsrRendered } from './render-isr-types';
import type { RevalidateConfig } from './route';

export type StoreCall =
  | 'get'
  | 'set'
  | 'delete'
  | 'markStale'
  | 'paths'
  | 'sample'
  | 'bump'
  | 'any';
export type Upstream = 'well' | 'hangs' | 'throws' | 'answers 503' | 'is not to be kept';

/** `@ultimat3/http`'s default `requestTimeoutMs`. */
export const REQUEST_MS = 30_000;

/** What one visitor has seen so far, and after how long. */
export interface Visitor {
  saw: 'nothing yet' | 'hit' | 'stale' | 'miss' | 'an error' | '504';
  html: string;
  status: number;
  /** What a shared cache may do with the answer. */
  leased: string;
  waitedMs: number;
  readonly leave: () => void;
}

/** A read of `ms`, cancelled with the render it is made in, as a query is. */
const read = (ms: number): Promise<void> =>
  new Promise((done, refuse) => {
    const { signal } = useContext();
    setTimeout(done, ms);
    signal.addEventListener('abort', () => refuse(signal.reason), { once: true });
  });

export function deployment() {
  const disk: MemoryIsrStore = memoryIsrStore();
  const at = {
    rows: 'v1',
    refuses: new Set<StoreCall>(),
    hangs: new Set<StoreCall>(),
    /** One page whose object never comes back, whatever is asked of it. */
    hungObject: undefined as string | undefined,
    /** So many connections died: a call each takes one, and is never answered. */
    dead: 0,
    /** A hung `get` answers what the store held when it was asked, not when it lands. */
    snapshots: false,
    /** The store hears the request it is asked in, as one over a database does. */
    hearsRequests: false,
    upstream: (_page: string): Upstream => 'well',
    renderMs: 0,
    /** What each call to the store takes. */
    storeMs: 0,
    /** And what a refusal takes: a connect timeout, a gateway's 503. */
    refuseMs: 0,
  };
  /**
   * Every call to the store begun so far, and those it has not answered: each holds a connection. The
   * most there were at once: reads of a page, and everything but those and the questions.
   */
  const calls = { begun: [] as string[], open: new Map<string, number>(), most: 0, mostReads: 0 };
  const holding = (name: string, by: 1 | -1): void => {
    calls.open.set(name, (calls.open.get(name) ?? 0) + by);
    calls.most = Math.max(calls.most, held());
    calls.mostReads = Math.max(calls.mostReads, calls.open.get('get') ?? 0);
  };
  /** Not answered yet, a visitor's read and the question whether the store answers apart. */
  const held = (): number =>
    [...calls.open].reduce(
      (sum, [name, open]) => sum + (name === 'get' || name === 'question' ? 0 : open),
      0,
    );
  let landing: { readonly name: StoreCall; readonly go: () => void }[] = [];
  let running = 0;
  /** The preload froze the process's clock, so time here is counted by hand, with the timers. */
  let time = 0;

  const over = <A extends readonly unknown[], T>(name: StoreCall, call: (...args: A) => T) =>
    async function counted(...args: A): Promise<T> {
      calls.begun.push(`${name} ${name === 'get' ? String(args[0]) : ''}`.trim());
      const as = String(args[0]).startsWith(NOBODYS_PAGE) ? 'question' : name;
      holding(as, 1);
      return await answering(name, call, args).finally(() => holding(as, -1));
    };
  const answering = async <A extends readonly unknown[], T>(
    name: StoreCall,
    call: (...args: A) => T,
    args: A,
  ): Promise<T> => {
    const request = at.hearsRequests ? tryUseContext()?.signal : undefined;
    request?.throwIfAborted();
    if (at.refuses.has('any') || at.refuses.has(name)) {
      if (at.refuseMs > 0) await new Promise((done) => setTimeout(done, at.refuseMs));
      return Promise.reject(new TypeError(`${name} refused`));
    }
    const was = name === 'get' && at.snapshots ? call(...args) : undefined;
    const one = at.hungObject !== undefined && String(args[0]).startsWith(at.hungObject);
    const died = at.dead > 0 && !String(args[0]).startsWith(NOBODYS_PAGE);
    if (died) at.dead -= 1;
    if (one || died || at.hangs.has('any') || at.hangs.has(name)) {
      await new Promise<void>((go) => landing.push({ name, go }));
    }
    if (at.storeMs > 0) await new Promise((done) => setTimeout(done, at.storeMs));
    request?.throwIfAborted();
    return was ?? call(...args);
  };
  const store: IsrStore = {
    tagFence: {
      sample: over('sample', disk.tagFence.sample),
      bump: over('bump', disk.tagFence.bump),
      setIfCurrent: over('set', disk.tagFence.setIfCurrent),
    },
    get: over('get', disk.get),
    set: over('set', disk.set),
    markStale: over('markStale', disk.markStale),
    delete: over('delete', disk.delete),
    paths: over('paths', disk.paths),
  };
  const { tagFence: _none, ...unfenced } = store;

  /** A process. Each remembers for itself: `graph` is what this one does, and mostly that is nothing. */
  const pod = (build = 'one', shared: IsrStore = store, graph: readonly string[] = []): Pod => ({
    build,
    isr: isrController({
      store: shared,
      buildId: build,
      routes: describePages,
      now: () => time,
      isrDependents: () => graph.map((page) => isrKeyIn(page)),
    }),
  });

  const render = (build: string, page: string) => async (): Promise<string | IsrRendered> => {
    const [rows, how] = [at.rows, at.upstream(page)];
    running += 1;
    try {
      if (how === 'hangs') await new Promise(() => undefined);
      if (at.renderMs > 0) await read(at.renderMs);
      if (how === 'throws') return await Promise.reject(new TypeError('the upstream refused'));
      if (how === 'answers 503') return { html: 'try again', status: 503 };
      const page = `${build} ${rows}`;
      return how === 'well' ? page : { html: page, status: 200, noStore: true };
    } finally {
      running -= 1;
    }
  };

  /** `page` asked for now. `deadline: false` is an app with `requestTimeoutMs: 0`. */
  function visit({ isr, build }: Pod, page: string, deadline = true): Visitor {
    const [since, tab] = [time, new AbortController()];
    const seen: Visitor = {
      saw: 'nothing yet',
      html: '',
      status: 0,
      leased: '',
      waitedMs: -1,
      leave: () => tab.abort(),
    };
    const settle = (is: Partial<Visitor>): void => {
      if (seen.saw === 'nothing yet') Object.assign(seen, is, { waitedMs: time - since });
    };
    if (deadline) {
      setTimeout(() => {
        settle({ saw: '504', status: 504 });
        tab.abort();
      }, REQUEST_MS);
    }
    const ctx = ctxOf({
      signal: tab.signal,
      ...(deadline ? { deadlineAt: Date.now() + REQUEST_MS } : {}),
    });
    void runWithContext(ctx, () => isr.serve(isrKeyIn(page), render(build, page))).then(
      ({ state, entry, result }) =>
        settle({
          saw: state,
          html: entry.html,
          status: result.status,
          leased: result.headers['cache-control'] ?? '',
        }),
      (error: { code?: string; message?: string }) =>
        settle({ saw: 'an error', html: error.code ?? String(error.message), status: 500 }),
    );
    return seen;
  }

  /** Asked for, and answered as far as no time passes. */
  const now = async (of: Pod, page: string): Promise<Visitor> => {
    const visitor = visit(of, page);
    await turns();
    return visitor;
  };

  return {
    at,
    calls,
    held,
    disk,
    now,
    filled: async (of: Pod, all: readonly string[]): Promise<void> => {
      for (const page of all) await now(of, page);
    },
    pod,
    store,
    unfenced,
    visit,
    running: () => running,
    /** The clock alone is set: no timer hears of it. */
    setClock: (ms: number): void => {
      time += ms;
    },
    /** Time passes, in steps, so that what one timer starts meets the next. */
    pass: async (ms: number, step = 500): Promise<void> => {
      await turns();
      for (let left = ms; left > 0; left -= step) {
        time += Math.min(step, left);
        jest.advanceTimersByTime(Math.min(step, left));
        await turns();
      }
    },
    /** What hung goes on now, however late: all of it, or one kind of call. */
    land: (name?: StoreCall) => {
      const lands = landing.filter((one) => name === undefined || one.name === name);
      landing = landing.filter((one) => !lands.includes(one));
      for (const { go } of lands) go();
    },
    /** A write behind an action: the rows change, and `pod` busts their tag. How it ended, once it has. */
    write: ({ isr }: Pod, rows: string, tag: CacheTag) => {
      at.rows = rows;
      const since = time;
      const said = { ended: 'not yet', afterMs: -1 };
      const end = (ended: string): void =>
        void Object.assign(said, { ended, afterMs: time - since });
      isr.revalidateByTags([tag]).then(
        () => end('confirmed'),
        () => end('reported'),
      );
      return said;
    },
  };
}
export interface Pod {
  readonly build: string;
  readonly isr: IsrController;
}

export const turns = async (): Promise<void> => {
  for (let i = 0; i < 80; i += 1) await Promise.resolve();
};

export const pagesOf = (route: string, count: number): string[] =>
  Array.from({ length: count }, (_, at) => `/${route}/${at}`);

/**
 * The page of before the write, answered as if there had been none: a hit, or leased to an edge. Under
 * `'purge'` it was withdrawn, so it is no answer at all.
 */
export const oldAsFresh =
  (how: RevalidateConfig) =>
  ({ saw, html, leased }: Visitor): boolean =>
    html === 'one v1' &&
    (how.onInvalidate === 'purge' || saw === 'hit' || !/s-maxage=0|no-store/.test(leased));

/** `/blog/:slug` and `/shop/:slug`, each on its own tag. */
export function routesOf(blog: RevalidateConfig): void {
  clearRoutes();
  isrRouteWith('apps/web/site/blog/[slug]/page.tsx', blog);
  isrRouteWith('apps/web/site/shop/[slug]/page.tsx', { tags: [item], ttl: '1m' });
}
export const post: CacheTag = tag('post');
export const item: CacheTag = tag('item');
export const MINUTE = 60_000;
export const STALE = { tags: [post], ttl: '1m' } as const;
export const PURGE = { tags: [post], ttl: '1h', onInvalidate: 'purge' } as const;
/** What anybody waits for a store that does not answer, and how often it is told again. */
export const [STORE_MS, AGAIN_MS] = [STORE_ANSWER_MS, STORE_AGAIN_MS];

/** A deployment for each test of a file, in fake time; read it as `world()`. */
export function everyTestDeployed(): () => ReturnType<typeof deployment> {
  const restoreGraph = isolateGraph();
  let releaseSink: () => void;
  let world: ReturnType<typeof deployment>;
  beforeEach(() => {
    jest.useFakeTimers();
    resetGraph();
    const quiet: LogSink = () => undefined;
    releaseSink = installLogSink(quiet);
    routesOf(STALE);
    world = deployment();
  });
  afterEach(async () => {
    // What a test left hanging ends here: the places of renders everybody left are the process's.
    await world.pass(2 * REQUEST_MS, REQUEST_MS);
    releaseSink();
    jest.useRealTimers();
  });
  afterAll(() => {
    clearRoutes();
    restoreGraph();
  });
  return () => world;
}
