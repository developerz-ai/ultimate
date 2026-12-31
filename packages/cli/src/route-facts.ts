// What a page's declaration comes to: every value the route table registered beyond the ones
// `route-table.ts` has a column for, and — for a page built by the app's own function over
// `defineRoute` — the file that wrote each value the page itself does not state.

import type { RouteConfig, RouteDefinition, RouteDescriptor } from '@ultimat3/render';
import { describePages, routeFor } from '@ultimat3/render';
import type { JsonValue } from './output';
import { routeKeyOrigins } from './route-source';

type Project = (config: RouteConfig, route: RouteDescriptor) => JsonValue | undefined;

/** Printed by a column of its own, or a function: no JSON value to add to the row. */
const elsewhere: Project = () => undefined;

/** A string, or a flat declaration object as a plain one. */
const json = (value: string | object | undefined): JsonValue | undefined =>
  typeof value === 'object' ? (Object.fromEntries(Object.entries(value)) as JsonValue) : value;

/**
 * Every key a route can declare, as the row shows it. Keyed by `defineRoute`'s own type, so a key
 * added there does not compile until this table says where a reader sees it.
 */
const PROJECT: { readonly [Key in keyof Required<RouteDefinition>]: Project } = {
  render: elsewhere,
  offline: elsewhere,
  hydrate: elsewhere,
  budget: elsewhere,
  load: elsewhere,
  meta: elsewhere,
  policy: (config) => config.policy?.permission,
  cache: (config) => json(config.cache),
  navigation: (config) => json(config.navigation),
  modalReserve: (config) => config.modalReserve,
  post: (config) => config.post,
  workerStrategy: (config) => config.workerStrategy,
  prerender: (config) => (config.prerender === undefined ? undefined : true),
  revalidate: (config, route) =>
    config.revalidate === undefined
      ? undefined
      : {
          tags: route.revalidateTags,
          ttl: route.revalidateTtl,
          onInvalidate: route.revalidateOnInvalidate ?? 'stale',
          maxStale: route.revalidateMaxStale ?? null,
          query: route.revalidateQuery ?? null,
        },
};

const KEYS = Object.keys(PROJECT) as readonly (keyof RouteDefinition)[];

/** The values with no column. A key the route does not declare is absent: no `policy`, public. */
export function declaredValues(route: RouteDescriptor): Readonly<Record<string, JsonValue>> {
  // Read back from the table: a mounted route has no file and no entry, and says what gates it.
  const config = routeFor(route.path)?.config;
  if (config === undefined) return {};
  return Object.fromEntries(
    KEYS.flatMap((key) => {
      const value = PROJECT[key](config, route);
      return value === undefined ? [] : [[key, value] as const];
    }),
  );
}

/** A declaration key → `file:line`, the call that hides it, or `default` when nothing wrote it. */
export type RouteFrom = Readonly<Record<string, string>>;

/** `defineRoute` derived it — `hydrate` and `budget` are the two keys a route may leave to it. */
const DERIVED = 'default';

/** `budget` is on every config; an empty one is a budget nobody declared. */
const declares = (config: RouteConfig, key: keyof RouteDefinition): boolean =>
  key === 'budget' ? Object.keys(config.budget).length > 0 : config[key] !== undefined;

/** Per page path, the values its file did not write. A page whose source says nothing is absent. */
export async function routeOrigins(root: string): Promise<ReadonlyMap<string, RouteFrom>> {
  const pages = describePages().filter((route) => routeFor(route.path) !== undefined);
  const read = await routeKeyOrigins(
    root,
    pages.map((route) => route.file),
  );
  const origins = new Map<string, RouteFrom>();
  for (const { path, file } of pages) {
    const written = read.get(file);
    const config = routeFor(path)?.config;
    if (written === undefined || config === undefined) continue;
    const from = KEYS.filter((key) => declares(config, key))
      .map((key) => [key, written.keyAt(key) ?? DERIVED] as const)
      .filter(([, at]) => !at.startsWith(`${file}:`));
    origins.set(path, Object.fromEntries(from));
  }
  return origins;
}

/** The file a place is in: `make() at <file>` is in it, a package's function in none. */
export const fileOf = (place: string): string | undefined =>
  /^[^/]* from /.test(place) ? undefined : place.replace(/^[^/]* at /, '');

/**
 * The places an origin map names, each once, as a reader is told them: a file without its line, or
 * what hides the value. Left out are `default` and whatever is in `page`, the file already named.
 */
export const filesOf = (from: RouteFrom, page?: string): readonly string[] => [
  ...new Set(
    Object.values(from)
      .filter((at) => at !== DERIVED)
      .map((at) => at.replace(/:\d+$/, ''))
      .filter((place) => page === undefined || fileOf(place) !== page),
  ),
];
