// The file an island `src` names, app-root-relative: a page's `./x.island.tsx` against its route
// file's directory, a shared module's rooted `~/apps/web/shared/x.island.tsx` against the app root.
// One rule for every reader — the build's resolver, the realtime hold, the route grouping.

// why: Bun ships no path API; island files are app-root-relative POSIX paths.
import { posix } from 'node:path';
import { isRootedIslandSrc, ROOTED_PREFIX } from '@ultimat3/render';

/** `routeFile` and the answer are app-root-relative POSIX paths. */
export const islandFileOf = (routeFile: string, src: string): string =>
  isRootedIslandSrc(src)
    ? posix.normalize(src.slice(ROOTED_PREFIX.length))
    : posix.normalize(posix.join(posix.dirname(routeFile), src));
