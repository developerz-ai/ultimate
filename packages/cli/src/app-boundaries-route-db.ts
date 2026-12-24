// The fix of a route that reads the database itself: the one command that gives it a query to call,
// from what the app already holds. Each branch is run to green by `app-boundaries-route-db.test.ts`:
// a package import used to answer `x g resource`, refused three times over beside a slice (33.2.0).

// why: POSIX, because the scanned paths are import-graph keys, which are POSIX on every host.
import { dirname, join, normalize } from 'node:path/posix';
import { SURFACES } from '@ultimat3/core';
import { commentSafe } from './comment-safe';
import { quoteArg } from './shell-quote';
import { singularOf } from './templates/naming';

/**
 * The surface names, from core's own list rather than a copy: a resource can never be called one,
 * because the directory carrying that name is the surface itself.
 */
const SURFACE_NAMES: ReadonlySet<string> = new Set<string>(SURFACES);

/** A slot of the URL (`[id]`), or a word no generator takes: it becomes an identifier. */
const UNNAMEABLE = /^(?:\[.*|new|delete|import|export)$/;

/** `apps/<ws>/<surface>/<…>/<file>`: the workspace, and the static directories, outermost first. */
function placeOf(path: string): { readonly ws: string; readonly dirs: readonly string[] } {
  const [, ws = '', surface = '', ...rest] = path.split('/');
  const dirs = SURFACE_NAMES.has(surface) ? rest.slice(0, -1) : [];
  return { ws, dirs: dirs.filter((dir) => !UNNAMEABLE.test(dir)) };
}

/**
 * `apps/web/app/posts/service.ts` → `posts`, and `apps/web/app/posts/[id]/page.tsx` too.
 *
 * `undefined` at a surface ROOT, where the directory above the file is the surface. The old
 * answer there was the surface's own name, so `X_BOUNDARY_ROUTE_TO_DB` on `apps/web/site/page.tsx`
 * said `x g query site` — a runnable line that generates seven files and a `sites` table for a
 * landing page whose only problem is one import. A fix that does the wrong thing successfully is
 * worse than one that refuses, so the caller names the file and asks for a name instead.
 */
export const subjectOf = (path: string): string | undefined => placeOf(path).dirs.at(-1);

/** The slice a route's import lands in, or `undefined` for a package like `@acme/db`. */
function sliceOfImport(path: string, specifier: string): string | undefined {
  // Resolved already where `scan` knew the file, and still relative where it did not.
  const target = specifier.startsWith('.') ? normalize(join(dirname(path), specifier)) : specifier;
  const [, surface, slice, rest] = /^apps\/[^/]+\/([^/]+)\/([^/]+)\/(.+)$/.exec(target) ?? [];
  return surface !== undefined && SURFACE_NAMES.has(surface) && rest !== undefined
    ? slice
    : undefined;
}

/** The slices of `ws` that hold a table: a query is only ever generated into one of these. */
const slicesWithTable = (ws: string, paths: ReadonlySet<string>): readonly string[] =>
  [...paths].flatMap((path) => {
    const [, owner, slice] = /^apps\/([^/]+)\/app\/([^/]+)\/entity\.ts$/.exec(path) ?? [];
    return owner === ws && slice !== undefined ? [slice] : [];
  });

/**
 * Into the slice the import names, else the one the page's own directory is named for (`bookings/`
 * reads `booking`), the query belongs there: without `--feature` it is refused, and a second
 * resource beside the slice conflicts with every file the first one wrote. A route named for its
 * slice takes `<slice>-read`, since a query named as the entity collides with its import.
 */
export function databaseReadFix(
  path: string,
  specifier: string,
  paths: ReadonlySet<string>,
): string {
  const page = commentSafe(path);
  const { ws, dirs } = placeOf(path);
  const subject = dirs.at(-1);
  const named = subject === undefined ? '<name>' : quoteArg(subject);
  const tables = slicesWithTable(ws, paths);
  const own = [...dirs].reverse().flatMap((dir) => {
    const slice = tables.find((name) => name === dir || name === singularOf(dir));
    return slice === undefined ? [] : [slice];
  })[0];
  const slice = sliceOfImport(path, specifier) ?? own;
  if (slice !== undefined) {
    const itself = subject === undefined || subject === slice || singularOf(subject) === slice;
    const query = itself ? `${slice}-read` : subject;
    const file = `apps/${ws}/app/${slice}/queries/${query}.ts`;
    return paths.has(file)
      ? `edit ${page} — call the query ${commentSafe(file)} exports and delete the import of ${commentSafe(specifier)}; then: x verify --only boundaries`
      : `x g query ${quoteArg(query)} --feature ${quoteArg(slice)}   # then call it from ${page}`;
  }
  if (tables.length > 0) {
    return `x g query ${named} --feature <slice>   # <slice> holds the rows ${page} reads: ${commentSafe(tables.join(', '))}`;
  }
  // No table anywhere. Never `x g resource` for a named page: it writes the page too, over this one.
  const table = subject === undefined ? undefined : (singularOf(subject) ?? subject);
  return table === undefined
    ? `x g resource <name>   # then call it from ${page}`
    : `x g entity ${quoteArg(table)}   # the table; the next run names the query ${page} calls`;
}
