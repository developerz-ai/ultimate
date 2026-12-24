// Which URLs a route rendered only to WEIGH is rendered at.
//
// A route with no params is its own path. A route with params is rendered at the paths its own
// `prerender()` lists — the same list a static route writes files for — and one that lists none is
// not rendered at all: rendering `/blog/:slug` with an empty `slug` failed the page's own input
// schema (`X_INPUT_INVALID`), and that was filed as "could not be weighed", a failure of the app
// dressed as a gap in the build.

import type { PrerenderEntry, RouteEntry } from '@ultimat3/render';
import { MODE_SPECS } from '@ultimat3/render';
import { enumeratePrerenderEntries } from '@ultimat3/render/server';
import { quoteArg } from './shell-quote';
import type { UnmeasuredRoute } from './static-report';

/** One render the measuring pass performs: the URL path, its query when one is declared, the params. */
export interface MeasurePath {
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
}

/**
 * `pattern` with each `:name` / `*name` segment filled from `params`. Values are URI-encoded per
 * segment, except a catch-all's, whose slashes are its own.
 */
export function fillPath(pattern: string, params: Readonly<Record<string, string>>): string {
  const segments = pattern.split('/').map((segment) => {
    const name = segment.slice(1);
    const value = Object.hasOwn(params, name) ? (params[name] ?? '') : '';
    if (segment.startsWith(':')) return encodeURIComponent(value);
    if (segment.startsWith('*')) return value.split('/').map(encodeURIComponent).join('/');
    return segment;
  });
  return segments.join('/') || '/';
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** What the page to be served is declared by, for `servedEdit`. `file`: where, when anyone knows. */
export interface ServedPage {
  readonly js: string;
  readonly keys: readonly string[];
  readonly file: string;
  /** It has a `prerender()`, which is then where its params come from: `budget.params` is refused. */
  readonly listed: boolean;
}

/**
 * The edit that has the build weigh the page a visitor opens, worded once for every report that asks
 * for it. A placeholder id is a page with no row, so the comment says which ids the build can find.
 */
export function servedEdit({ js, keys, file, listed }: ServedPage): string {
  const values = keys
    .map((key) => `${IDENTIFIER.test(key) ? key : `'${key}'`}: '<a real ${key}>'`)
    .join(', ');
  const query = "query: { <name>: '<value>' }";
  const seeded =
    "real is a row the app's dev seeds write (seedId('<label>') is the same id on every machine), read as defineMeasurementActor()";
  if (keys.length === 0) {
    return `budget: { js: '${js}', ${query} }   # in ${file}: the query the page is opened with; rows it needs come from the app's dev seeds, read as defineMeasurementActor()`;
  }
  const edit = listed
    ? `prerender: () => [{ ${values} }]`
    : `budget: { js: '${js}', params: { ${values} } }`;
  return `${edit}   # in ${file}: ${seeded}; add ${query} to budget for what only a ?query shows`;
}

/** The distinct finding for a dynamic route that gives the build nothing to render it at. */
export function paramsUndeclared(entry: RouteEntry, listed: boolean): UnmeasuredRoute {
  const keys = entry.pattern.keys;
  const example = keys.map((key) => `${key}: 'a-real-${key}'`).join(', ');
  const cause = listed
    ? `${entry.path} has dynamic params and its prerender() listed no path, so the build had nothing to render it at and weighed nothing`
    : `${entry.path} has dynamic params and declares no prerender(), so the build has no path to render it at and weighed nothing`;
  return {
    path: entry.path,
    reason: cause,
    code: 'X_BUDGET_PARAMS_UNDECLARED',
    cause,
    fix: `prerender: () => [{ ${example} }]   // on defineRoute in ${quoteArg(entry.file)}, then x build --target static`,
  };
}

/** The paths to render `entry` at, or the finding that says why there are none. */
export type MeasurePlan =
  | { readonly paths: readonly MeasurePath[] }
  | { readonly unmeasured: UnmeasuredRoute };

/**
 * A per-request route (`render: 'ssr'` or `'stream'`) with params and no `budget.params`: it may not declare `prerender()`
 * (`X_ROUTE_MODE_INVALID`), so the build holds no value to render it at. Reported as unweighable,
 * never as a finding — an app with many such routes would go red on upgrade — and the reason names
 * the opt-in.
 */
export const perRequestParams = (entry: RouteEntry): UnmeasuredRoute => ({
  path: entry.path,
  reason: `${entry.path} renders per request with params (${entry.pattern.keys.join(', ')}) and render: '${entry.config.render}' may not declare prerender(), so no build has a value to render it at — its budget is not enforced by x verify. To weigh it, give the build one: budget: { js, params: { ${entry.pattern.keys.map((key) => `${key}: 'a-real-${key}'`).join(', ')} } } — of a row a dev seed writes, or it is the not-found page that is weighed`,
  weighable: false,
});

/**
 * `enumerate` is where a dynamic route's pages come from: the build passes the one enumeration it
 * shares with `siteSeo`'s entries, so a budgeted route's `prerender()` runs once per build, not once
 * to weigh and again to list. Omitted, `prerender()` is asked here.
 */
export async function measurePaths(
  entry: RouteEntry,
  enumerate: (entry: RouteEntry) => Promise<readonly PrerenderEntry[]> = enumeratePrerenderEntries,
): Promise<MeasurePlan> {
  // The measurement-only half of the declaration: `budget.params`, the one value a route that cannot
  // list `prerender()` paths is weighed at, and `budget.query`, what every weighing of it asks with.
  // `assertModeInvariants` already checked both.
  const { params: weighAt, query } = entry.config.budget;
  const search = query === undefined ? '' : `?${new URLSearchParams(query)}`;
  const at = (params: Readonly<Record<string, string>>): MeasurePath => ({
    path: `${fillPath(entry.pattern.source, params)}${search}`,
    params,
  });
  if (entry.pattern.keys.length === 0) return { paths: [at({})] };
  if (weighAt !== undefined) return { paths: [at(weighAt)] };
  // Every mode that may not list paths, not only `ssr`: a `stream` route sent to the
  // missing-prerender finding would be told to declare what its mode refuses.
  if (!MODE_SPECS[entry.config.render].prerenderable)
    return { unmeasured: perRequestParams(entry) };
  if (entry.config.prerender === undefined) return { unmeasured: paramsUndeclared(entry, false) };
  const sets = (await enumerate(entry)).map((page) => page.params);
  if (sets.length === 0) return { unmeasured: paramsUndeclared(entry, true) };
  return { paths: sets.map(at) };
}
