/**
 * The four caching strategies as named functions, plus the render-mode → strategy table.
 * You never choose a strategy by hand: the mapping is derived and the override is the exception.
 * Every rule the worker routes is a DOCUMENT, and a document is network-first in every mode — the
 * cached copy is what offline gets, never what an online visitor gets (22.3.2).
 */

import type { OfflineStrategy, RenderMode } from '@ultimat3/core';
import { PwaStrategyExhaustedError } from './errors';

export type StrategyName =
  | 'cache-first'
  | 'network-first'
  | 'stale-while-revalidate'
  | 'network-only';

export const STRATEGY_NAMES: readonly StrategyName[] = [
  'cache-first',
  'network-first',
  'stale-while-revalidate',
  'network-only',
];

/**
 * Structural view of `@ultimat3/render`'s `RouteDescriptor`. Tier-4 packages must not
 * import each other, so route data arrives as data and this is the shape it must have.
 */
export interface PwaRoute {
  readonly path: string;
  readonly surface: 'site' | 'app' | 'api';
  readonly mode: RenderMode;
  readonly offline: OfflineStrategy;
  readonly dynamic?: boolean;
  /** Explicit per-route override; wins over the derived strategy. */
  readonly strategy?: StrategyName;
  /**
   * Rendered FOR someone — a policy, a `stream`, a declared `no-store`/`private` cache (render's
   * `RouteDescriptor.personal`). Such a page is `network-only` and never precached: kept for
   * offline, it answered the previous member's data on a shared device after sign-out.
   */
  readonly personal?: boolean;
  /**
   * Content hash of the built HTML — the precache revision. Fed by the CLI's prerender pass; the
   * `buildId` is the fallback, and it re-downloads every precached page on every deploy.
   */
  readonly revision?: string;
  /** Byte size of the built HTML, from the same prerender pass. Counted against `warnBytes`. */
  readonly bytes?: number;
}

/**
 * Render mode → runtime strategy. The whole reason `sw.js` is generated, not written.
 *
 * Every row is `network-first`, `As of 22.3.2`, because every rule this table feeds is a
 * DOCUMENT: `routeRules` projects page routes only, and content-hashed chunks never get a rule —
 * they are `immutable` in the browser's HTTP cache. `static: 'cache-first'` and
 * `isr`/`stream: 'stale-while-revalidate'` answered an ONLINE navigation from the copy the old
 * worker held, and that copy is the old HTML naming the old hashed CSS and islands, so a visitor saw
 * a deploy only after Shift+F5 (measured on one adopter's app, 22.3.1). A precached or pages-cached
 * document is the OFFLINE answer, which `networkFirst` already is on a failed fetch; the render
 * mode still decides WHERE that copy lives (`cacheFor`: precache or pages), not whether it is
 * served while the network answers. A per-route `strategy` is still the override.
 *
 * Two separate things make the closed set hold, and the table needed both. `Record<RenderMode, …>`
 * over the TIER-0 union is the exhaustiveness check — this was keyed on a hand-copy, which is how
 * `spa` went on mapping to `cache-first` after `spa` was deleted from the vocabulary: the one
 * strategy that gives an `app/` route a SHARED cache entry, i.e. one member's authed HTML served
 * to the next. And `Object.freeze<T>({…})` with an EXPLICIT type argument, never
 * `const X: T = Object.freeze({…})` — the second form infers `T` from the literal and the
 * annotation only checks assignability afterwards, so the literal's freshness is already gone and
 * an EXTRA key compiles in silence. Named, the literal is contextually typed and a missing key
 * AND an extra key are both build errors.
 */
export const MODE_STRATEGY = Object.freeze<Record<RenderMode, StrategyName>>({
  static: 'network-first',
  isr: 'network-first',
  ssr: 'network-first',
  stream: 'network-first',
});

export function strategyFor(route: PwaRoute): StrategyName {
  if (route.strategy !== undefined) return route.strategy;
  // `network-only` is a declaration that this URL must never be answered from a cache.
  if (route.offline === 'network-only' || route.personal === true) return 'network-only';
  // Own keys only: a mode that is not one is never cached — the safe answer for an unknown page.
  return Object.hasOwn(MODE_STRATEGY, route.mode) ? MODE_STRATEGY[route.mode] : 'network-only';
}

export interface StrategyEnv {
  /** The named cache this strategy reads and writes. */
  open(cacheName: string): Promise<StrategyCache>;
  fetch(request: Request): Promise<Response>;
  /** The fetch event's `waitUntil`, when there is one — background work must be handed to it. */
  wait?(work: Promise<unknown>): void;
}

export interface StrategyCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface StrategyOptions {
  readonly cacheName: string;
  /** Served when the network fails and the cache is empty. */
  readonly fallback?: () => Promise<Response>;
  /**
   * The fetch event's `preloadResponse`, for a navigation: the request the browser started while
   * the worker was still booting. Used INSTEAD of a fetch when it resolves to a response.
   */
  readonly preload?: Promise<Response | undefined>;
}

/**
 * The network's answer — the navigation preload when there is one, else a fetch. A preload that
 * rejects or resolves empty (the feature is off, or the request was not a navigation) is not a
 * network failure: the fetch decides that.
 */
export async function fromNetwork(
  request: Request,
  env: StrategyEnv,
  options: Pick<StrategyOptions, 'preload'>,
): Promise<Response> {
  if (options.preload !== undefined) {
    try {
      const early = await options.preload;
      if (early !== undefined) return early;
    } catch {
      // Falls through to the fetch, whose failure is the one the strategy handles.
    }
  }
  return env.fetch(request);
}

export async function cacheFirst(
  request: Request,
  env: StrategyEnv,
  options: StrategyOptions,
): Promise<Response> {
  const cache = await env.open(options.cacheName);
  const hit = await cache.match(request);
  if (hit !== undefined) return hit;
  return fetchAndStore(request, env, cache, options);
}

export async function networkFirst(
  request: Request,
  env: StrategyEnv,
  options: StrategyOptions,
): Promise<Response> {
  const cache = await env.open(options.cacheName);
  try {
    const response = await fromNetwork(request, env, options);
    if (response.ok) later(env, cache.put(request, response.clone()));
    return response;
  } catch (error) {
    const hit = await cache.match(request);
    if (hit !== undefined) return hit;
    if (options.fallback !== undefined) return options.fallback();
    throw error;
  }
}

/** Answer from the cache immediately, refresh behind the response. */
export async function staleWhileRevalidate(
  request: Request,
  env: StrategyEnv,
  options: StrategyOptions,
): Promise<Response> {
  const cache = await env.open(options.cacheName);
  const hit = await cache.match(request);
  const refresh = fromNetwork(request, env, options)
    .then((response) => {
      if (response.ok) later(env, cache.put(request, response.clone()));
      return response;
    })
    .catch(async () => (hit !== undefined ? hit : fallbackOrThrow(options)));

  if (hit !== undefined) {
    // The refresh is handed to the event's `waitUntil` NOW, before the cached answer returns:
    // taken after `respondWith` settled, a browser refuses the extension (`InvalidStateError`) and
    // may kill the worker mid-refresh. `later` also swallows its rejection.
    later(env, refresh);
    return hit;
  }
  return refresh;
}

/**
 * The server's answer or none. `no-cache`, because a plain fetch may be answered by the browser's own
 * HTTP cache: an `isr` page's `stale-while-revalidate` lets it, and without a connection it did. A
 * preload is still taken: the browser has sent it by then, and leaving it asked the server for every
 * such page twice. It is never given a late answer, only what the page's own `maxAgeSeconds` keeps.
 */
export async function networkOnly(
  request: Request,
  env: StrategyEnv,
  options: StrategyOptions,
): Promise<Response> {
  try {
    return await fromNetwork(new Request(request, { cache: 'no-cache' }), env, options);
  } catch (error) {
    if (options.fallback !== undefined) return options.fallback();
    throw error;
  }
}

export const STRATEGY_FNS = Object.freeze<
  Record<
    StrategyName,
    (request: Request, env: StrategyEnv, options: StrategyOptions) => Promise<Response>
  >
>({
  'cache-first': cacheFirst,
  'network-first': networkFirst,
  'stale-while-revalidate': staleWhileRevalidate,
  'network-only': networkOnly,
});

async function fetchAndStore(
  request: Request,
  env: StrategyEnv,
  cache: StrategyCache,
  options: StrategyOptions,
): Promise<Response> {
  try {
    const response = await fromNetwork(request, env, options);
    if (response.ok) later(env, cache.put(request, response.clone()));
    return response;
  } catch (error) {
    if (options.fallback !== undefined) return options.fallback();
    throw error;
  }
}

/**
 * Work behind the answer: the emitted worker's `later`. A cache copy is never awaited — `Cache.put`
 * reads the whole body, so awaiting it held a streamed document away from the tab, and a put that
 * REJECTED (quota) turned a fresh network answer into the stale copy or a throw. The copy goes to
 * the event's `waitUntil`, which keeps the worker alive until it lands; a failed copy costs the
 * copy, never the response.
 */
function later(env: StrategyEnv, work: Promise<unknown>): void {
  const settled = work.catch(() => undefined);
  env.wait?.(settled);
}

/**
 * Exhausted with nothing to answer: REJECT, as the other three strategies do on both halves. In a
 * worker a rejected `respondWith` is the same network error `Response.error()` would be, and
 * in-process the caller gets a code and a fix instead of a status-0 response it has to recognise.
 */
async function fallbackOrThrow(options: StrategyOptions): Promise<Response> {
  if (options.fallback !== undefined) return options.fallback();
  throw new PwaStrategyExhaustedError({ cacheName: options.cacheName });
}

/**
 * The emitted counterpart of the functions above. Kept as source strings because the service
 * worker is a generated artifact with no bundler in the loop — the shapes are identical on purpose
 * and `strategies.test.ts` RUNS each source against the fake its twin gets. They open a cache
 * through the worker's `openCache`, never `caches.open`: the pages cache is a facade that
 * partitions a per-member document by principal (`service-worker.ts`, `pagesCache`). And the cache
 * copy is NEVER awaited before answering: `Cache.put` reads the whole body, so awaiting it held a
 * streamed document away from the tab until it had ended. It goes to `later(wait, …)` instead —
 * the fetch event's `waitUntil`, which keeps the worker alive for the copy. The network is `net`
 * (`NETWORK_SOURCE`), never a bare `fetch`: a navigation's preload answers first.
 */
export const STRATEGY_SOURCE = Object.freeze<Record<StrategyName, string>>({
  'cache-first': `async function cacheFirst(req,cn,fb,wait,pre){
  const c=await openCache(cn);const hit=await c.match(req);if(hit)return hit;
  try{const r=await net(req,pre);if(r.ok)later(wait,c.put(req,r.clone()));return r}catch(e){if(fb)return fb();throw e}
}`,
  'network-first': `async function networkFirst(req,cn,fb,wait,pre){
  const c=await openCache(cn);
  try{const r=await net(req,pre);if(r.ok)later(wait,c.put(req,r.clone()));return r}
  catch(e){const hit=await c.match(req);if(hit)return hit;if(fb)return fb();throw e}
}`,
  'stale-while-revalidate': `async function staleWhileRevalidate(req,cn,fb,wait,pre){
  const c=await openCache(cn);const hit=await c.match(req);
  const refresh=net(req,pre).then((r)=>{if(r.ok)later(wait,c.put(req,r.clone()));return r})
    .catch((e)=>{if(hit)return hit;if(fb)return fb();throw e});
  if(hit){later(wait,refresh);return hit}
  return refresh
}`,
  'network-only': `async function networkOnly(req,cn,fb,wait,pre){
  // Past the browser's own cache, which may answer an isr page late, and offline did.
  try{return await net(new Request(req,{cache:'no-cache'}),pre)}catch(e){if(fb)return fb();throw e}
}`,
});

/**
 * The emitted `fromNetwork`: every strategy source above reaches the network through it. `pre` is
 * the fetch event's `preloadResponse` for a navigation — the request the browser made in parallel
 * with the worker's start-up — and `undefined` for everything else. `FROM_NETWORK` holds what it
 * answered, which nothing else tells from a cached copy: `refill()` asks it whether there is one.
 */
export const NETWORK_SOURCE = `const FROM_NETWORK=new WeakSet();
async function net(req,pre){
  let r;
  if(pre){try{r=await pre}catch(e){}}
  if(!r)r=await fetch(req);
  FROM_NETWORK.add(r);
  return r
}`;

export const STRATEGY_FN_NAMES = Object.freeze<Record<StrategyName, string>>({
  'cache-first': 'cacheFirst',
  'network-first': 'networkFirst',
  'stale-while-revalidate': 'staleWhileRevalidate',
  'network-only': 'networkOnly',
});
