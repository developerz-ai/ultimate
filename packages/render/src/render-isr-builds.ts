/**
 * One build's pages in a store other builds use too. A document names its own build's stylesheet and
 * islands, which the next build does not serve, so each build has a copy of its own: under one key
 * the two would overwrite each other for as long as both run. What a bust reaches is every copy.
 */

import type { IsrEntry, IsrStore } from './render-isr-store';

/**
 * The reserved parameter a page's build rides in, always the key's last: beside the locale and the
 * origin (`render-isr-key.ts`), and for their reason, so the way back to the route table still holds,
 * for a pod of 33.2 as well, whose bust reaches these pages by listing the store. `STORE` keys only:
 * the graph, a fence and a report name the page.
 */
const BUILD = /[?&]__x_build=([^&]*)$/;

/** Outside a build (a test, a script) there is one copy, under the page's own key. */
export const NO_BUILD = 'dev';

/** The page `key` is a copy of, whichever build's. */
export const pageOf = (key: string): string => key.replace(BUILD, '');

export interface BuildPages {
  /** The store as this build sees it: its own pages, by their own keys. */
  readonly store: IsrStore;
  /** One listing: this build's pages, and the keys the other builds' copies are held under. */
  held(): Promise<{ readonly mine: readonly string[]; readonly others: readonly string[] }>;
  /** The store by the keys it holds, where one of `others` is marked or deleted. */
  readonly shared: Pick<IsrStore, 'markStale' | 'delete'>;
}

export function buildPages(shared: IsrStore, build: string): BuildPages {
  const suffix = build === NO_BUILD ? undefined : `__x_build=${encodeURIComponent(build)}`;
  const isMine = (key: string): boolean => BUILD.exec(key)?.[0].slice(1) === suffix;
  const held = async () => {
    const keys = await shared.paths();
    return {
      mine: keys.filter(isMine).map(pageOf),
      others: keys.filter((key) => !isMine(key)),
    };
  };
  if (suffix === undefined) return { store: shared, held, shared };
  const keyOf = (path: string): string => `${path}${path.includes('?') ? '&' : '?'}${suffix}`;
  const keyed = (entry: IsrEntry): IsrEntry => ({ ...entry, path: keyOf(entry.path) });
  const { tagFence } = shared;
  return {
    held,
    shared,
    store: {
      ...(tagFence === undefined
        ? {}
        : {
            tagFence: {
              sample: (entities) => tagFence.sample(entities),
              bump: (entities) => tagFence.bump(entities),
              setIfCurrent: (entry, entities, sampled) =>
                tagFence.setIfCurrent(keyed(entry), entities, sampled),
            },
          }),
      get: async (path) => {
        const entry = await shared.get(keyOf(path));
        return entry === undefined ? undefined : { ...entry, path };
      },
      set: (entry) => shared.set(keyed(entry)),
      markStale: (path) => shared.markStale(keyOf(path)),
      delete: (path) => shared.delete(keyOf(path)),
      paths: async () => (await held()).mine,
    },
  };
}
