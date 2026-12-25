/**
 * The pages one controller has in the invalidation graph (`@ultimat3/cache`), and when each leaves
 * it. Split from `render-isr.ts`: a registration is true only while the store holds the page.
 */

import { parseTag, registerDependent, unregisterDependent } from '@ultimat3/cache';
import { logger, renderThrowable, runToCompletion } from '@ultimat3/core';
import type { RouteDescriptor } from './registry';
import { inTime, LISTING_MS, lostCalls, waitedInVain } from './render-isr-keep';
import type { IsrStore } from './render-isr-store';

export interface PageEdges {
  /**
   * A rendered page joins the invalidation graph under its route's tags, so `/blog/a` and
   * `/blog/b` are separately addressable and a `tag.post` bust does not touch `/team`.
   */
  add(path: string, descriptor: RouteDescriptor | undefined): void;
  remove(path: string): void;
  /** Drops the edge of every page the store no longer holds; `rendering` are the ones on their way. */
  reconcile(rendering: () => readonly string[]): Promise<void>;
  clear(): void;
}

export function pageEdges(store: Pick<IsrStore, 'paths'>): PageEdges {
  const registered = new Set<string>();
  /** How many pages the store held at the last listing — what `reconcile` compares. */
  let heldAtLastListing = 0;
  let listing = false;
  /** One given up on holds its connection still, so there is none beside it. */
  const lost = lostCalls();
  const leave = (path: string): void => unregisterDependent({ kind: 'isr-route', id: path });
  const remove = (path: string): void => {
    if (registered.delete(path)) leave(path);
  };
  return {
    add(path, descriptor) {
      if (descriptor === undefined || registered.has(path)) return;
      if (descriptor.revalidateTags.length === 0) return;
      registerDependent(descriptor.revalidateTags.map(parseTag), { kind: 'isr-route', id: path });
      registered.add(path);
    },
    remove,
    /**
     * The store evicts silently and offers no callback — and a custom `IsrStore` need not have one
     * at all — so the store's own `paths()` is the authority, asked after a generation once more
     * pages are registered than it last held. Left alone, `registered` and the cache graph behind it
     * only ever grew: `/blog/:slug` retains one edge per slug ever requested, 404-shaped ones
     * included, for the life of the process.
     */
    async reconcile(rendering) {
      // Only once registrations outgrew what the store last held: a page only leaves the store when
      // a newer one pushes it out, and over a shared disk every listing is a round trip per page of
      // keys — once per generation was a full listing per render.
      if (listing || lost.open() > 0 || registered.size <= heldAtLastListing) return;
      listing = true;
      let held: readonly string[];
      const answer = runToCompletion(async () => store.paths());
      try {
        held = await inTime('paths', answer, LISTING_MS);
      } catch (error) {
        if (waitedInVain(error)) void lost.add(answer);
        // After the page was kept and the result decided: a listing that failed leaves edges for a
        // later generation to reconcile, never a render that succeeded turned into a rejection.
        logger.warn('isr.store.paths_failed', { error: renderThrowable(error) });
        return;
      } finally {
        listing = false;
      }
      heldAtLastListing = held.length;
      // A page whose FIRST render is still running is in no store yet and is not evicted: forgotten
      // here, a bust arriving before it settled found it in neither the graph nor the store.
      const live = new Set([...held, ...rendering()]);
      for (const path of registered) if (!live.has(path)) remove(path);
    },
    clear() {
      for (const path of registered) leave(path);
      registered.clear();
    },
  };
}
