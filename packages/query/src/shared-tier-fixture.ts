// Single responsibility: a cache tier other processes write too, as Redis is one, for the tests of a
// cache fill. A bust made on it alone is another process's: this one has not heard of it yet.

import { type CacheTag, type CacheTier, lruTier, tagMatches } from '@ultimat3/cache';

/**
 * It fences by the tags it was busted on, and answers one call at a time, each in a turn of its own:
 * the widest spread. `atOnce`, what is asked together is answered together, as one round trip is.
 */
export function sharedTier({ atOnce = false } = {}): CacheTier {
  const store = lruTier();
  const busted: CacheTag[] = [];
  let turn = Promise.resolve();
  const answered = <T>(answer: () => Promise<T>): Promise<T> => {
    const mine = (atOnce ? Promise.resolve() : turn).then(() => Bun.sleep(0)).then(answer);
    turn = mine.then(
      () => undefined,
      () => undefined,
    );
    return mine;
  };
  return {
    ...store,
    name: 'redis',
    get: (key) => answered(() => store.get(key)),
    invalidateTags: (tags) => {
      busted.push(...tags);
      return store.invalidateTags(tags);
    },
    fence: (scope) =>
      answered(async () => {
        const sampled = busted.length;
        const moved = () =>
          busted.slice(sampled).some((bust) => scope.tags?.some((own) => tagMatches(own, bust)));
        return {
          cover: () => undefined,
          verdict: () => answered(async () => (moved() ? ('busted' as const) : ('valid' as const))),
        };
      }),
  };
}
