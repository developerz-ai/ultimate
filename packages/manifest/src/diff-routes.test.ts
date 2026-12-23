// A route is more than its URL and its render mode: the surface decides what the URL SERVES, and
// `offline`/`hydrate`/`budget`/`revalidateTags` decide what a visitor gets. None was classified,
// so flipping a page to `api` passed the contract gate.

import { describe, expect, test } from 'bun:test';
import type { ManifestSources } from './build';
import { diffManifest } from './diff';
import { fixtureManifest } from './diff-fixture';

type Route = NonNullable<ManifestSources['routes']>[number];

const route = (overrides: Partial<Route> = {}): readonly Route[] => [
  {
    url: '/posts',
    render: 'isr',
    offline: 'precache',
    hydrate: 'idle',
    revalidateTags: ['post'],
    budget: { js: '40kb' },
    surface: 'site',
    ...overrides,
  },
];

const diff = (routes: readonly Route[]) =>
  diffManifest(fixtureManifest(), fixtureManifest({ routes }));

/** The route changes alone: a manifest's own `buildId` moves with any of them. */
const routePaths = (changes: readonly { readonly path: string }[]): readonly string[] =>
  changes.map((c) => c.path).filter((path) => path.startsWith('routes.'));

describe('route facts', () => {
  test('a changed surface is breaking — the URL serves a different kind of thing', () => {
    const changed = diff(route({ surface: 'api' }));
    expect(changed.hasBreaking).toBe(true);
    expect(changed.breaking.map((c) => c.path)).toContain('routes./posts.surface');
    expect(changed.breaking.find((c) => c.path === 'routes./posts.surface')?.detail).toContain(
      'site -> api',
    );
  });

  test('offline, hydrate, budget and revalidate tags are internal but reported', () => {
    for (const [path, overrides] of [
      ['routes./posts.offline', { offline: 'network-only' as const }],
      ['routes./posts.hydrate', { hydrate: 'never' as const }],
      ['routes./posts.budget', { budget: { js: '80kb' } }],
      ['routes./posts.revalidateTags', { revalidateTags: [] }],
    ] as const) {
      const changed = diff(route(overrides));
      expect(changed.hasBreaking).toBe(false);
      expect(changed.internal.map((c) => c.path)).toContain(path);
    }
  });

  // `render` is the one route field the loop above never moved, and it is the field that decides
  // whether a URL is prerendered or served per request — an unclassified change there is a page
  // silently switching cost model between two committed manifests.
  test('a changed render mode is internal, and the detail names both modes', () => {
    const changed = diff(route({ render: 'ssr' }));
    expect(changed.hasBreaking).toBe(false);
    const entry = changed.internal.find((c) => c.path === 'routes./posts.render');
    expect(entry?.detail).toBe('render isr -> ssr');
  });

  // A route flipping `'purge'` back to `'stale'` puts a withdrawn page back on "served once more",
  // and nothing else in the manifest moves when it does.
  test('onInvalidate, maxStale and query are internal but reported, once both manifests carry them', () => {
    const purge = { onInvalidate: 'purge' as const, maxStale: '1h', query: ['page'] };
    const from = fixtureManifest({ routes: route(purge) });
    for (const [path, overrides] of [
      ['routes./posts.onInvalidate', { ...purge, onInvalidate: 'stale' as const }],
      ['routes./posts.maxStale', { ...purge, maxStale: '2h' }],
      ['routes./posts.query', { ...purge, query: ['page', 'q'] }],
    ] as const) {
      const changed = diffManifest(from, fixtureManifest({ routes: route(overrides) }));
      expect(changed.hasBreaking).toBe(false);
      expect(routePaths(changed.internal)).toEqual([path]);
    }
    const flipped = diffManifest(
      from,
      fixtureManifest({ routes: route({ ...purge, onInvalidate: 'stale' }) }),
    );
    expect(flipped.internal.find((c) => c.path === 'routes./posts.onInvalidate')?.detail).toBe(
      'onInvalidate purge -> stale',
    );
  });

  test('a query declaration that is DROPPED is a recorded change, even where it keys the same', () => {
    const from = fixtureManifest({ routes: route({ onInvalidate: 'stale', query: [] }) });
    const to = fixtureManifest({ routes: route({ onInvalidate: 'stale' }) });
    expect(routePaths(diffManifest(from, to).internal)).toEqual(['routes./posts.query']);
  });

  test('a manifest written before these keys existed reports nothing for them', () => {
    const to = fixtureManifest({ routes: route({ onInvalidate: 'purge', query: [] }) });
    expect(
      diffManifest(fixtureManifest({ routes: route() }), to).changes.filter((c) =>
        c.path.startsWith('routes./posts.'),
      ),
    ).toEqual([]);
  });

  test('a route that only the after side has is additive, not a removal', () => {
    const added = diffManifest(
      fixtureManifest(),
      fixtureManifest({ routes: [...route(), ...route({ url: '/about', render: 'static' })] }),
    );
    expect(added.hasBreaking).toBe(false);
    expect(added.additive.map((c) => c.path)).toContain('routes./about');
    expect(added.additive.find((c) => c.path === 'routes./about')?.detail).toBe('route added');
    // And the route both sides carry is not re-reported as arriving.
    expect(added.changes.filter((c) => c.path === 'routes./posts')).toEqual([]);
  });

  test('an unchanged route reports nothing of its own', () => {
    expect(diff(route()).changes.filter((c) => c.path.startsWith('routes.'))).toEqual([]);
  });

  // `before` is a file off disk: a manifest written before `surface` existed carries none, and
  // reading absence as a value would report every route as newly re-surfaced on the first diff.
  test('a manifest that omits an optional route field reports no change for it', () => {
    const before = fixtureManifest();
    const trimmed = JSON.parse(JSON.stringify(before)) as typeof before;
    for (const fact of trimmed.routes) {
      for (const field of [
        'surface',
        'offline',
        'hydrate',
        'budget',
        'revalidateTags',
        'permissions',
        'cache',
      ]) {
        delete (fact as unknown as Record<string, unknown>)[field];
      }
    }
    expect(
      diffManifest(trimmed, before).changes.filter((c) => c.path.startsWith('routes./posts.')),
    ).toEqual([]);
  });
});

// Who a page answers, and who may keep the answer. A page's guard may be written by the app's own
// function over `defineRoute`, so one edit there opens every page it builds and moves no page file:
// the manifest is where it shows. Nothing calls a page by contract, so no move of its gate breaks
// anyone; one that opens it is listed apart, in `exposed`.
describe('route access', () => {
  type Access = Pick<Route, 'permissions' | 'cache' | 'render'>;
  const members = (access: Partial<Access>) =>
    fixtureManifest({
      routes: route({ url: '/members', surface: 'app', render: 'ssr', ...access }),
    });
  const diffOf = (before: Partial<Access>, after: Partial<Access>) =>
    diffManifest(members(before), members(after));
  const accessOf = (before: Partial<Access>, after: Partial<Access>) =>
    diffOf(before, after).changes.filter((change) => change.path.startsWith('routes./members.'));
  const gated = { permissions: ['org:read'], cache: 'no-store' } as const;
  const open = { permissions: 'public', cache: 'shared' } as const;

  test('a gate removed is an exposure: the page, the old rule, the new one, one change', () => {
    const diff = diffOf(gated, open);
    expect(diff.exposed).toEqual([
      {
        kind: 'additive',
        path: 'routes./members.permissions',
        detail:
          'gate removed org:read -> public; everyone is served, and a shared cache may keep it',
        exposes: { url: '/members', fact: 'permissions', was: ['org:read'], now: [] },
      },
    ]);
    expect(diff.hasBreaking).toBe(false);
    expect(accessOf(gated, open)).toEqual([...(diff.exposed ?? [])]);
    expect(accessOf(gated, { ...open, cache: 'no-store' })[0]?.detail).toBe(
      'gate removed org:read -> public; everyone is served',
    );
  });

  // A mounted page asks for a pair. Losing one of it admits people the committed rule refused.
  test('a permission dropped from a pair is an exposure; the order of a pair is not a change', () => {
    const pair = { ...gated, permissions: ['admin:read', 'posts:read'] };
    expect(diffOf(pair, { ...gated, permissions: ['admin:read'] }).exposed).toEqual([
      {
        kind: 'additive',
        path: 'routes./members.permissions',
        detail:
          'gate loosened admin:read + posts:read -> admin:read; visitors without posts:read are served',
        exposes: {
          url: '/members',
          fact: 'permissions',
          was: ['admin:read', 'posts:read'],
          now: ['admin:read'],
        },
      },
    ]);
    expect(accessOf(pair, { ...pair, permissions: ['posts:read', 'admin:read'] })).toEqual([]);
  });

  test('a public page a shared cache may newly keep is an exposure', () => {
    for (const from of ['no-store', 'private'] as const) {
      const diff = diffOf({ permissions: 'public', cache: from }, open);
      expect(diff.hasBreaking).toBe(false);
      expect(diff.exposed).toEqual([
        {
          kind: 'additive',
          path: 'routes./members.cache',
          detail: `cache ${from} -> shared; a shared cache may keep one visitor's page and answer others with it`,
          exposes: { url: '/members', fact: 'cache', was: [from], now: ['shared'] },
        },
      ]);
    }
  });

  // Whoever holds the new permission alone was refused by the committed rule.
  test('one permission for another is an exposure, alone or in a pair', () => {
    const pair = { ...gated, permissions: ['admin:read', 'posts:read'] };
    const swapped = { ...gated, permissions: ['admin:read', 'other:read'] };
    expect(diffOf(pair, swapped).exposed).toEqual([
      {
        kind: 'additive',
        path: 'routes./members.permissions',
        detail:
          'permission changed admin:read + posts:read -> admin:read + other:read; visitors with other:read and without posts:read are served',
        exposes: {
          url: '/members',
          fact: 'permissions',
          was: ['admin:read', 'posts:read'],
          now: ['admin:read', 'other:read'],
        },
      },
    ]);
    const renamed = diffOf(gated, { ...gated, permissions: ['org:write'] });
    expect(renamed.hasBreaking).toBe(false);
    expect((renamed.exposed ?? []).map((change) => change.detail)).toEqual([
      'permission changed org:read -> org:write; visitors with org:write and without org:read are served',
    ]);
  });

  test('a gate added and one more permission are internal: they open nothing', () => {
    expect(accessOf(gated, { ...gated, permissions: ['org:read', 'org:write'] })).toEqual([
      {
        kind: 'internal',
        path: 'routes./members.permissions',
        detail: 'gate tightened org:read -> org:read + org:write',
      },
    ]);
    expect(accessOf(open, gated)).toEqual([
      { kind: 'internal', path: 'routes./members.cache', detail: 'cache shared -> no-store' },
      {
        kind: 'internal',
        path: 'routes./members.permissions',
        detail: 'gate added public -> org:read',
      },
    ]);
  });

  // `static` and `isr` render as nobody, so there is no visitor's page to keep.
  test('a per-request page that becomes static or isr exposes nothing', () => {
    for (const render of ['static', 'isr'] as const) {
      const diff = diffOf(
        { permissions: 'public', cache: 'no-store', render: 'stream' },
        { ...open, render },
      );
      expect(diff.exposed).toEqual([]);
      expect(routePaths(diff.internal)).toEqual([
        'routes./members.cache',
        'routes./members.render',
      ]);
    }
  });

  // The other way round: what the shared cache held was rendered as nobody, and now is not.
  test('a static or isr page that renders per request, its cache still shared, is an exposure', () => {
    for (const render of ['static', 'isr'] as const) {
      const diff = diffOf({ ...open, render }, { ...open, render: 'ssr' });
      expect(diff.hasBreaking).toBe(false);
      expect(diff.exposed).toEqual([
        {
          kind: 'additive',
          path: 'routes./members.cache',
          detail: `render ${render} -> ssr, cache shared; a shared cache may keep one visitor's page and answer others with it`,
          exposes: { url: '/members', fact: 'cache', was: [render], now: ['ssr'] },
        },
      ]);
      // As the framework writes a stream, and an `ssr` page that withholds itself: kept by nobody.
      const kept = { permissions: 'public', cache: 'no-store' } as const;
      expect(diffOf({ ...open, render }, { ...kept, render: 'stream' }).exposed).toEqual([]);
      expect(diffOf({ ...open, render }, { ...kept, render: 'ssr' }).exposed).toEqual([]);
    }
    expect(diffOf({ ...open, render: 'static' }, { ...open, render: 'isr' }).exposed).toEqual([]);
    expect(diffOf(open, { ...open, render: 'stream' }).exposed).toEqual([]);
  });

  test('a cache that narrows is internal', () => {
    expect(accessOf({ cache: 'private' }, { cache: 'no-store' })).toEqual([
      { kind: 'internal', path: 'routes./members.cache', detail: 'cache private -> no-store' },
    ]);
  });

  // Absence is no evidence: the first diff after an upgrade compares against a file with no such
  // field, and must not report one page.
  test('a manifest written before these facts reports nothing, whatever the page is now', () => {
    for (const now of [gated, open]) {
      expect(accessOf({}, now)).toEqual([]);
      expect(accessOf(now, {})).toEqual([]);
    }
  });

  test('a hand-edited value it cannot read is no evidence either', () => {
    for (const value of [null, 7, 'org:read', [7], {}]) {
      const damaged = JSON.parse(JSON.stringify(members(gated))) as ReturnType<typeof members>;
      Object.assign(damaged.routes[0] ?? {}, { permissions: value, cache: value });
      expect(diffManifest(damaged, members(open)).exposed).toEqual([]);
    }
  });
});
