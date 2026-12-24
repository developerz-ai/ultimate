// Routes: the URL and what it serves. `surface` is the contract — a URL that answered HTML and
// now answers JSON breaks every link to it — while the delivery facts (`render`, `offline`,
// `hydrate`, `budget`, `revalidateTags`) are internal and reported. Who the page answers
// (`permissions`, `cache`) breaks nobody either; opening it is an exposure (`diffAccess`).

import { canonicalJson } from '@ultimat3/core';
import type { ManifestChange } from './diff-change';
import { diffScalar, index } from './diff-change';
import type { RouteFact } from './schema';

export function diffRoutes(
  before: readonly RouteFact[],
  after: readonly RouteFact[],
): readonly ManifestChange[] {
  const changes: ManifestChange[] = [];
  const afterByUrl = index(after, (r) => r.url);
  const beforeByUrl = index(before, (r) => r.url);

  for (const route of before) {
    const next = afterByUrl.get(route.url);
    const path = `routes.${route.url}`;
    if (next === undefined) {
      // A removed URL is a 404 for anyone holding a link to it.
      changes.push({ kind: 'breaking', path, detail: 'route removed' });
      continue;
    }
    // `site`, `app` and `api` are three different promises about one URL: a page becoming an API
    // route stops rendering HTML for every crawler and bookmark pointing at it.
    changes.push(
      ...diffScalar(
        'breaking',
        `${path}.surface`,
        route.surface,
        next.surface,
        (from, to) => `surface ${from} -> ${to}`,
      ),
    );
    changes.push(...diffAccess(path, route, next));
    // The delivery facts, each with its own path so a reviewer sees WHICH one moved. Every one is
    // optional in the file, and `diffScalar` skips a side that carries nothing: a manifest written
    // before a field existed must not report every route as changed the first time it is diffed.
    changes.push(
      ...diffScalar(
        'internal',
        `${path}.render`,
        route.render,
        next.render,
        (from, to) => `render ${from} -> ${to}`,
      ),
      ...diffScalar(
        'internal',
        `${path}.offline`,
        route.offline,
        next.offline,
        (from, to) => `offline ${from} -> ${to}`,
      ),
      ...diffScalar(
        'internal',
        `${path}.hydrate`,
        route.hydrate,
        next.hydrate,
        (from, to) => `hydrate ${from} -> ${to}`,
      ),
    );
    changes.push(...diffJson('internal', `${path}.budget`, route.budget, next.budget, 'changed'));
    changes.push(
      ...diffJson(
        'internal',
        `${path}.revalidateTags`,
        route.revalidateTags,
        next.revalidateTags,
        'revalidate tags changed',
      ),
    );
    changes.push(...diffRevalidate(path, route, next));
  }
  for (const route of after) {
    if (!beforeByUrl.has(route.url)) {
      changes.push({ kind: 'additive', path: `routes.${route.url}`, detail: 'route added' });
    }
  }
  return changes;
}

/**
 * What an invalidation does to the route's stored pages and what they are keyed on. `onInvalidate`
 * is written for every `isr` route, so two manifests that both carry it both know `maxStale` and
 * `query` — and only then is an ABSENT one of those a value ("undeclared") rather than no evidence.
 */
function diffRevalidate(
  path: string,
  route: RouteFact,
  next: RouteFact,
): readonly ManifestChange[] {
  if (route.onInvalidate === undefined || next.onInvalidate === undefined) return [];
  const declared = (value: unknown): unknown => (value === undefined ? null : value);
  return [
    ...diffScalar(
      'internal',
      `${path}.onInvalidate`,
      route.onInvalidate,
      next.onInvalidate,
      (from, to) => `onInvalidate ${from} -> ${to}`,
    ),
    ...diffJson(
      'internal',
      `${path}.maxStale`,
      declared(route.maxStale),
      declared(next.maxStale),
      'revalidate maxStale changed',
    ),
    ...diffJson(
      'internal',
      `${path}.query`,
      declared(route.query),
      declared(next.query),
      'revalidate query changed',
    ),
  ];
}

/** The structural sibling of `diffScalar`: absent on either side is still no evidence. */
function diffJson(
  kind: ManifestChange['kind'],
  path: string,
  before: unknown,
  after: unknown,
  detail: string,
): readonly ManifestChange[] {
  if (before === undefined || after === undefined) return [];
  if (canonicalJson(before) === canonicalJson(after)) return [];
  return [{ kind, path, detail }];
}

/**
 * Who a page answers, and who may keep the answer. Nothing calls a page by contract, so no move of
 * its gate is breaking; one that OPENS it is an exposure, since a guard may sit in a function many
 * pages share, where one edit opens them all and moves no page file. A gate removed is one change,
 * its cache included: a gated page is never kept, so the second only follows the first.
 */
function diffAccess(path: string, route: RouteFact, next: RouteFact): readonly ManifestChange[] {
  const was = readPermissions(route);
  const now = readPermissions(next);
  const cache = diffCache(`${path}.cache`, route, next);
  // Absence is no evidence, on either side: a manifest written before the field would otherwise
  // report every page of an app that upgraded.
  if (was === undefined || now === undefined) return cache;
  const lost = was.filter((permission) => !now.includes(permission));
  const gained = now.filter((permission) => !was.includes(permission));
  if (lost.length === 0 && gained.length === 0) return cache;

  const at = `${path}.permissions`;
  const move = `${ruleOf(was)} -> ${ruleOf(now)}`;
  if (lost.length === 0) {
    const detail = `${was.length === 0 ? 'gate added' : 'gate tightened'} ${move}`;
    return [...cache, { kind: 'internal', path: at, detail }];
  }
  const exposes = { url: route.url, fact: 'permissions', was, now } as const;
  // One permission for another opens it to whoever holds the new one alone. Often a rename, and only
  // the author knows: said, never judged.
  if (gained.length > 0) {
    const detail = `permission changed ${move}; visitors with ${gained.join(' + ')} and without ${lost.join(' + ')} are served`;
    return [...cache, { kind: 'additive', path: at, detail, exposes }];
  }
  if (now.length > 0) {
    const detail = `gate loosened ${move}; visitors without ${lost.join(' + ')} are served`;
    return [...cache, { kind: 'additive', path: at, detail, exposes }];
  }
  const kept = next.cache === 'shared' ? ', and a shared cache may keep it' : '';
  const detail = `gate removed ${move}; everyone is served${kept}`;
  return [{ kind: 'additive', path: at, detail, exposes }];
}

const ruleOf = (permissions: readonly string[]): string =>
  permissions.length === 0 ? 'public' : permissions.join(' + ');

/** `[]` is a public page. `undefined`: the file carries nothing this can compare. */
function readPermissions(route: RouteFact): readonly string[] | undefined {
  const value: unknown = route.permissions;
  if (value === 'public') return [];
  if (!Array.isArray(value)) return undefined;
  return value.every((entry) => typeof entry === 'string')
    ? (value as readonly string[])
    : undefined;
}

/** One document for every visitor: rendered with no actor, whoever asks. */
const renderedAsNobody = ({ render }: RouteFact): boolean =>
  render === 'static' || render === 'isr';

/**
 * A page rendered per request that a shared cache may newly keep is one visitor's page handed to
 * the next: its cache opened, or it was `static` or `isr` and only its render moved. Becoming one
 * of those two exposes nothing.
 */
function diffCache(path: string, route: RouteFact, next: RouteFact): readonly ManifestChange[] {
  const [from, to] = [route.cache, next.cache];
  const withheld = from === 'no-store' || from === 'private';
  const everyones = from === 'shared' && renderedAsNobody(route);
  if (to === 'shared' && !renderedAsNobody(next) && (withheld || everyones)) {
    const [was, now] = withheld ? [from, to] : [route.render, next.render];
    const move = withheld ? `cache ${was} -> ${now}` : `render ${was} -> ${now}, cache shared`;
    const detail = `${move}; a shared cache may keep one visitor's page and answer others with it`;
    const exposes = { url: route.url, fact: 'cache', was: [was], now: [now] } as const;
    return [{ kind: 'additive', path, detail, exposes }];
  }
  return diffScalar('internal', path, from, to, (was, is) => `cache ${was} -> ${is}`);
}
