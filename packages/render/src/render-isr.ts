/**
 * `isr` — static output plus background regeneration: a stale page is served and refreshed behind the
 * request, a burst renders once, and an action's `invalidates` marks exactly the dependent routes.
 *
 * Its rules, by letter in `render-isr-rules.test.ts`, over every path a page is answered on:
 *  a. A copy the store hands over and the route still allows is the answer, at once: never a wait for a
 *     new one, never an error in its place.
 *  b. No page, route, visitor or store that hangs takes anything from another page: every wait ends
 *     (`renderKept`, `inTime`), and the renders nobody waits for have places by route.
 *  c. After an acknowledged write no older page is fresh again, whatever was down (`storeBusts`).
 *  d. A render past its limit, of another build, or begun before a bust is never stored.
 *  e. With nothing broken a hit is one read of the store and no render. A store that answers at once
 *     costs no timer; one that answers later costs the timer that ends the wait for it.
 */

import type { CacheFence, CacheTag, Revalidator, TagRevalidator } from '@ultimat3/cache';
import {
  dependentsOfKind,
  EVERY_TAG,
  invalidateTags,
  markInvalidated,
  parseTag,
  registerRevalidator,
  sampleFence,
  tagsIntersect,
} from '@ultimat3/cache';
import type { FlightJoin } from '@ultimat3/core';
import { finiteCount, logger, renderThrowable, runToCompletion } from '@ultimat3/core';
import { finiteStatus } from './finite-status';
import type { WaitingVisitors } from './kept-render';
import { keptFlight, NOBODY, refreshPlaces, renderKept, waitingVisitor } from './kept-render';
import type { RouteDescriptor } from './registry';
import { describePages } from './registry';
import { timedRender } from './render-instrument';
import { isFresh, pastMaxStale } from './render-isr-age';
import { buildPages, NO_BUILD } from './render-isr-builds';
import { storeBusts } from './render-isr-busts';
import { storePulse } from './render-isr-calls';
import { DEFAULT_ISR_FAILURE_COOLDOWN_MS, failureCooldown } from './render-isr-cooldown';
import { pageEdges } from './render-isr-edges';
import type { KeptWrite } from './render-isr-keep';
import { inTime, LISTING_MS, pageKeeper, storeFailed } from './render-isr-keep';
import { isrResult, renderedOf } from './render-isr-result';
import { isrPolicyOf, isrRouteFor } from './render-isr-routes';
import type { IsrEntry } from './render-isr-store';
import { memoryIsrStore } from './render-isr-store';
import type {
  Generation,
  IsrController,
  IsrControllerOptions,
  IsrFence,
  IsrRendered,
  IsrRenderFn,
} from './render-isr-types';
import { contentHash } from './render-static';
import type { RenderResult } from './route';

/**
 * The ceiling on one regeneration's hold on its path — `@ultimat3/http`'s default
 * `requestTimeoutMs`, so the request that started a render has been cut off by then. Without it,
 * one `render()` that never settled pinned its path for the life of the process: a missed page
 * hung every later request, a stale one was served stale forever, and only a restart cleared it.
 * Eviction frees the PATH; the render has the same time, or the request's when that is longer
 * (`renderKept`), and its late result is dropped if a newer one has started since (`latest`).
 */
export const DEFAULT_ISR_REGENERATE_DEADLINE_MS = 30_000;

/**
 * The app's "the read failed, ask again": a 5xx, or `noStore(data, { keepStored: true })`. An answer about
 * a moment, never the document: not stored, and nothing against the copy the store holds.
 */
const isFailure = ({ status, noStore, keepStored }: IsrRendered): boolean =>
  status >= 500 || (noStore === true && keepStored === true);

const PROCESS_FENCE: IsrFence = { sample: sampleFence, mark: markInvalidated };

/**
 * `@ultimat3/cache` holds ONE revalidator and offers no read back, so detaching has to know
 * whether the slot is still this controller's — a controller that attached after it owns it now.
 */
let installedRevalidator: Revalidator | undefined;

/** What `registerRevalidator` is handed on detach: the framework's "nothing to revalidate". */
const NO_REVALIDATION: Revalidator = () => undefined;

/**
 * `'refused'`: not to be stored, or by a fence: a write or a newer run came. `'failed'`: the store is
 * down, or said nothing in time.
 */
type KeptAs = 'kept' | 'refused' | 'failed';

export function isrController(options: IsrControllerOptions = {}): IsrController {
  const buildId = options.buildId ?? NO_BUILD;
  // This process's own memory holds no other build's pages, so they are not kept apart there.
  const pages =
    options.store === undefined
      ? buildPages(memoryIsrStore(), NO_BUILD)
      : buildPages(options.store, buildId);
  const { store } = pages;
  const pulse = storePulse(store);
  const keeper = pageKeeper(store, pulse);
  const edges = pageEdges(store);
  const now = options.now ?? (() => Date.now());
  const routes = options.routes ?? describePages;
  const isrDependents =
    options.isrDependents ?? ((tags: readonly CacheTag[]) => dependentsOfKind(tags, 'isr-route'));
  const deadlineMs = finiteCount(
    'isrController',
    'regenerateDeadlineMs',
    options.regenerateDeadlineMs ?? DEFAULT_ISR_REGENERATE_DEADLINE_MS,
    1,
  );
  const descriptorFor = (key: string): RouteDescriptor | undefined => isrRouteFor(routes(), key);
  /** Whose places a page's renders take; a key no route owns is its own. */
  const routeOf = (key: string): string => descriptorFor(key)?.path ?? key;
  const takePlace = refreshPlaces(routeOf);
  const flight = keptFlight({ deadlineMs, schedule: options.schedule });
  /**
   * The newest regeneration STARTED per path, by identity. Once a deadline can evict a flight, two
   * renders of one path can overlap, and the older one settling last would publish its HTML over
   * the newer page with a fresh `generatedAt`. Cleared by the run that still owns it; a run that
   * never settles leaves one entry, replaced by the next regeneration of that path.
   */
  const latest = new Map<string, object>();
  const fences = options.fence ?? PROCESS_FENCE;
  const failed = failureCooldown<Generation>(
    finiteCount(
      'isrController',
      'failureCooldownMs',
      options.failureCooldownMs ?? DEFAULT_ISR_FAILURE_COOLDOWN_MS,
    ),
    now,
  );

  const purges = (path: string): boolean =>
    isrPolicyOf(descriptorFor(path)).onInvalidate === 'purge';
  const busts = storeBusts({ pages, pulse, purges, ownedBy });

  /**
   * A key NO route owns is rendered for the request that asked and never stored. Its ttl and tags
   * are its route's, so stored it had neither: fresh for ever, on no tag edge, and found by no
   * bust — the one page a purge could not take down. `@ultimat3/cli` keys every request on the
   * path the router matched, so this is a caller that derived a key some other way. Told once.
   */
  let toldUnowned = false;
  function tellUnowned(path: string): void {
    if (toldUnowned) return;
    toldUnowned = true;
    logger.warn('isr.key.unowned', {
      path,
      cause:
        'no route in the table matches this key, so it has no ttl and no tags to be revalidated by — it was rendered and not stored',
      fix: 'isrKey(url, locale)   // key on the URL the router matched, base path removed; never on a hand-built string',
    });
  }

  /**
   * One regeneration of `path`, for the visitor who `waits` or for `NOBODY`; `led` is told when THIS call
   * started it rather than joined one.
   */
  function generate(
    path: string,
    render: IsrRenderFn,
    led?: () => void,
    waits?: FlightJoin<WaitingVisitors | undefined> | typeof NOBODY,
  ): Promise<Generation> {
    const work = async (waiting: () => WaitingVisitors | undefined): Promise<Generation> => {
      led?.();
      const run = {};
      latest.set(path, run);
      const descriptor = descriptorFor(path);
      const policy = isrPolicyOf(descriptor);
      const whom = () => (waits === NOBODY ? NOBODY : waiting());
      try {
        // BEFORE the render, not after: `revalidateByTags` reads the graph, so a bust arriving
        // while a cold path's first render was in flight could not see the page it was
        // invalidating — which is the window in which the bust that matters most arrives.
        edges.add(path, descriptor);
        // Sampled before the render for the reason `@ultimat3/cache`'s read-through fill samples
        // before its `load()` (`tiers.ts`): the HTML below is built from rows read in the past,
        // and a `markStale` landing in between was then ERASED by `store.set({ stale: false })`.
        // For a tag-only route `isFresh` is true forever: pre-write HTML for the process's life.
        const fence = fences.sample({ key: path, tags: policy.tags });
        // And the STORE's own fence, for a store another process writes: read before the rows are.
        const write = await keeper.begin(path, policy.tags);
        const rendered = renderedOf(
          await timedRender('render.isr.regenerate', { route: routeOf(path), path }, () =>
            renderKept(path, () => render(path), deadlineMs, whom(), routeOf(path)),
          ),
        );
        const entry: IsrEntry = {
          path,
          html: rendered.html,
          hash: contentHash(rendered.html),
          generatedAt: now(),
          ttlMs: policy.ttlMs,
          stale: false,
          // Screened at generation, the one place a status enters the store: a `NaN` written here
          // would be served for the whole TTL as a `RangeError` on every hit.
          status: finiteStatus('IsrRenderFn', rendered.status),
        };
        const current = latest.get(path) === run;
        const failure = isFailure(rendered);
        const unstorable = descriptor === undefined || failure || rendered.noStore === true;
        // Kept only when nothing invalidated the page while it rendered — in this process (the
        // fence) or in any other (the store's) — and no newer run started. Refused, never
        // published stale-flagged: the next request re-renders from rows that include the write.
        const outcome =
          !unstorable && fence.isValid() && current ? await keep(entry, fence, write) : 'refused';
        if (failure) {
          // Never stored, and never over a good copy: one upstream blip stored for the TTL plus a
          // stale serve was minutes of 503 for a read that recovered in a second. The copy the
          // store holds stays (still stale, so the next request tries again); a miss has none, and
          // answers this one, private.
          logger.warn('isr.render.unstored', { path, status: String(rendered.status) });
        } else if (descriptor === undefined) {
          tellUnowned(path);
        } else if (rendered.noStore === true) {
          // The loader's answer is not a failure, so the copy held is no longer the page.
          if (current) await keeper.drop(path);
        }
        // Bookkeeping, and as long as the store is large: no visitor waits for it.
        void edges.reconcile(() => flight.keys());
        // What the store did not keep, the edge may not keep either: a page rendered from rows
        // read BEFORE a purge would otherwise reach the CDN after the purge had already run there.
        const valid = fence.isValid();
        return {
          entry,
          failed: failure,
          cacheable: outcome === 'kept' && valid,
          fenced: !unstorable && (outcome === 'refused' || !valid),
        };
      } finally {
        if (latest.get(path) === run) latest.delete(path);
      }
    };
    const joins = waits === NOBODY ? undefined : waits;
    return flight.run<Generation, WaitingVisitors | undefined>(path, work, joins);
  }

  /**
   * `entry` into the store, by the one `write` its render was allowed. Its visitor waits for that as long
   * as for a read, and it goes on without them: a write that lands late has landed. So the fence is asked
   * AGAIN once it has, whenever that is: a bust that came meanwhile found no page to take down.
   */
  async function keep(
    entry: IsrEntry,
    fence: CacheFence,
    allowed: KeptWrite | undefined,
  ): Promise<KeptAs> {
    if (allowed === undefined) return 'failed';
    const { write, current } = allowed;
    const landing = async (): Promise<KeptAs> => {
      const landed = await (async () => write(entry))().catch((error: unknown) =>
        storeFailed('set', entry.path, error),
      );
      if (landed !== false && !fence.isValid()) {
        await busts.takeDown(entry.path);
        return 'refused';
      }
      // Failed, it may be there all the same, and nobody has compared it with a bust of another process.
      if (landed === undefined && current !== undefined) busts.doubt(entry.path, current);
      return landed === undefined ? 'failed' : landed ? 'kept' : 'refused';
    };
    try {
      return await inTime('set', runToCompletion(landing));
    } catch (error) {
      storeFailed('set', entry.path, error);
      return 'failed';
    }
  }

  /**
   * A generation FOR one request. A request that joined a render someone else started may have
   * arrived after the bust that fenced it, so it does not take that page: it renders once more,
   * and by then the fenced flight has settled, so this one began after the bust. A failure is
   * remembered for the cooldown, so the requests right behind it are not each a failing render.
   */
  async function generateFor(path: string, render: IsrRenderFn): Promise<Generation> {
    let led = false;
    const lead = (): void => {
      led = true;
    };
    const joined = await generate(path, render, lead, waitingVisitor());
    const again = !led && joined.fenced;
    const made = again ? await generate(path, render, undefined, waitingVisitor()) : joined;
    if (made.failed) failed.remember(path, made);
    return made;
  }

  /**
   * Behind a stale answer; whether this call started it. Not while the page is being rendered already, nor
   * right after a render that failed.
   */
  function refresh(path: string, render: IsrRenderFn): boolean {
    if (failed.get(path) !== undefined || flight.keys().includes(path)) return false;
    const giveBack = takePlace(path);
    if (giveBack === undefined) return false;
    generate(path, render, undefined, NOBODY)
      .then((made) => {
        if (made.failed) failed.remember(path, made);
      })
      .catch((error: unknown) => {
        // `renderThrowable`, never `.message`/`String()`: this `.catch` is the last frame under a
        // route's own render function, and `String()` raises on a null-prototype object — the
        // handler that exists to REPORT the failure became a second, unhandled rejection.
        logger.warn('isr.regenerate.failed', { path, error: renderThrowable(error) });
      })
      .finally(giveBack);
    return true;
  }

  async function regenerate(path: string, render: IsrRenderFn): Promise<IsrEntry> {
    return (await generate(path, render)).entry;
  }

  /** Which keys are pages of a route under these tags, by the route table; `undefined`: no route is. */
  function ownedBy(tags: readonly CacheTag[]): ((key: string) => boolean) | undefined {
    const table = routes();
    const owners = new Set(
      table.filter((route) => tagsIntersect(tags, route.revalidateTags.map(parseTag))),
    );
    if (owners.size === 0) return undefined;
    return (key) => {
      const route = isrRouteFor(table, key);
      return route !== undefined && owners.has(route);
    };
  }

  /**
   * What a bust does to one page HERE, before the first await: a request arriving while the store answers
   * already finds the flight gone, so it leads a render of its own instead of joining one that read its
   * rows before the write (up to the 30 s deadline of them), and the fence marked, so that one is not
   * stored.
   */
  function forget(path: string): void {
    failed.clear(path);
    flight.evict(path);
    fences.mark({ key: path });
    if (purges(path)) edges.remove(path);
  }

  /**
   * Everything HELD under these tags, asked of the store, the flights and the route table rather
   * than of the graph. The graph is this process's memory of what it rendered: an entry another
   * controller wrote into a shared store, one that outlived a restart, or a cold page whose first
   * render is still running, has no edge there — and under `'purge'` that is the withdrawn page,
   * still served. No route carrying the tags is the common case, and costs no store read.
   *
   * By ROUTE tags: a row bust (`post:1`) reaches every stored page of a route tagged `post`. An
   * entry records no tags of its own, so this errs toward one render too many, never one too few.
   *
   * What becomes of a page is its route's (`revalidate.onInvalidate`): `'purge'` DELETES it, and the
   * next request is a miss that renders and waits, where `'stale'` answers the copy once more, however
   * old — the right trade for a price list, and the wrong one for an article that was withdrawn.
   */
  function bust(tags: readonly CacheTag[] | typeof EVERY_TAG): Promise<readonly string[]> {
    // A flush (`EVERY_TAG`) is a bust of every tag at once: every route that carries one owns.
    const busted =
      tags === EVERY_TAG ? routes().flatMap((route) => route.revalidateTags.map(parseTag)) : tags;
    fences.mark({ tags: busted });
    const owned = ownedBy(busted);
    if (owned !== undefined) for (const path of flight.keys()) if (owned(path)) forget(path);
    return busts.bust(busted);
  }

  return {
    store: () => store,
    inflight: () => flight.size,
    regenerate,

    async markStale(path) {
      // The mark is recorded whether or not the store holds the page: a regeneration already in
      // flight for a path this store has never held is exactly the case the fence above exists for,
      // and `invalidateTags`' own fanout only marks the TAGS. Before the first await, so a render
      // that settles while the store answers is fenced already.
      fences.mark({ key: path });
      return busts.mark(path);
    },

    // A purge of every page: flights first, before the first await.
    async forgetAll() {
      for (const path of flight.keys()) {
        forget(path);
        edges.remove(path);
      }
      const { mine, others } = await inTime('paths', pages.held(), LISTING_MS);
      for (const path of mine) {
        fences.mark({ key: path });
        edges.remove(path);
        await inTime('delete', store.delete(path));
      }
      for (const key of others) await inTime('delete', pages.shared.delete(key));
    },

    async serve(path, render) {
      const descriptor = descriptorFor(path);
      const policy = isrPolicyOf(descriptor);
      const answer = (entry: IsrEntry, servedStale = false, cacheable = true): RenderResult =>
        isrResult(entry, {
          buildId,
          policy,
          servedStale,
          cacheable,
          ageMs: Math.max(0, now() - entry.generatedAt),
        });
      const since = busts.count();
      // Asked before the read as well: confirmed while the store was handing the copy over, nothing is owed
      // any more, and the copy is still the one of before.
      const owedBefore = busts.owes(path, policy.tags, since);
      let cached = await keeper.read(path);
      // Taken down already, though the store has not said so, or answered from before it was told.
      const owed = cached !== undefined && (owedBefore || busts.owes(path, policy.tags, since));
      if (owed && policy.onInvalidate === 'purge') cached = undefined;
      // A copy under a key no route owns (a shared store an earlier release wrote) is not served:
      // nothing could have invalidated it since.
      if (
        cached !== undefined &&
        (descriptor === undefined || pastMaxStale(cached, policy, now()))
      ) {
        await keeper.drop(path);
        cached = undefined;
      }

      if (cached === undefined) {
        const made = failed.get(path) ?? (await generateFor(path, render));
        const result = answer(made.entry, false, made.cacheable);
        return { state: 'miss', entry: made.entry, result, regenerating: false };
      }

      // A hit on a page ANOTHER controller rendered into a shared store joins the graph here, so
      // the report of the next bust names it; the bust itself reaches it through the store's listing.
      edges.add(path, descriptor);
      if (!owed && isFresh(cached, now())) {
        return { state: 'hit', entry: cached, result: answer(cached), regenerating: false };
      }
      const regenerating = refresh(path, render);
      return { state: 'stale', entry: cached, result: answer(cached, true), regenerating };
    },

    async revalidateByTags(tags) {
      const affected = new Set<string>(isrDependents(tags));
      for (const path of affected) {
        forget(path);
        busts.owe(path);
      }
      for (const path of await bust(tags)) affected.add(path);
      return [...affected].sort();
    },

    attach() {
      // The cache fanout owns the trigger; render owns only "what does an invalidation mean here".
      // A page the graph names is told to the store with the tags, which the fanout asks by right after.
      const revalidate: Revalidator = (path) => {
        forget(path);
        busts.owe(path);
      };
      const revalidateTags: TagRevalidator = bust;
      registerRevalidator(revalidate, revalidateTags);
      installedRevalidator = revalidate;
      return () => {
        edges.clear();
        // Left installed, this closure — and the whole store behind it — stayed reachable from
        // the cache graph and kept receiving revalidations. `x dev`'s hot reload detached A and
        // created B, and `invalidateTags` still called A's `markStale`: B's pages never went
        // stale and A's store was never collected. Only if the slot is still OURS: a controller
        // that attached after us owns it, and clearing that one is this bug pointed backwards.
        if (installedRevalidator === revalidate) {
          registerRevalidator(NO_REVALIDATION);
          installedRevalidator = undefined;
        }
      };
    },
  };
}

/**
 * The whole loop, in one call: `action({ cache: { invalidates: [tag.post] } })` fans out
 * across memo, LRU, Redis and the CDN, and the same hop returns the ISR pages that were
 * marked stale — because the controller registered them in the same graph. Nobody lists
 * pages by hand, so nobody forgets one.
 */
export async function invalidateAndRevalidate(
  tags: readonly CacheTag[],
): Promise<readonly string[]> {
  const report = await invalidateTags(tags);
  return report.isr;
}
