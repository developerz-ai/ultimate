// An app's own function over `defineRoute` — `memberRoute({ … })` — is a route like any other:
// same normalization, same island drain, same table row. No framework API exists for it, so what is
// held here is that none is needed.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { RouteModeInvalidError } from './errors';
import { clearDeclaredIslands, island } from './island';
import { clearRoutes, describePages, registerRoute } from './registry';
import type { LoadRequirement, RouteConfig, RouteData, RouteDefinition } from './route';
import { defineRoute, isRouteConfig } from './route';
import { metaContextFor, routeDataFor } from './route-data';

type Default = 'offline' | 'navigation';

const memberRoute = <TData = RouteData>(
  route: Omit<RouteDefinition<TData>, Default | 'render' | 'policy'> &
    Partial<Pick<RouteDefinition<TData>, Default>> &
    LoadRequirement<TData>,
): RouteConfig<TData> =>
  defineRoute<TData>({
    offline: 'runtime',
    navigation: 'prefetch',
    ...route,
    render: 'ssr',
    policy: { permission: 'org:read' },
  });

const meta = () => ({ title: 'Members', description: 'who is in the org' });
const request = { params: {}, url: 'https://example.test/members' };

const clean = (): void => {
  clearRoutes();
  clearDeclaredIslands();
};
beforeEach(clean);
afterEach(clean);

describe('unit · an app wraps defineRoute', () => {
  test('the config is a descriptor the table registers, with the group values on its row', () => {
    const config = memberRoute({ budget: { js: '0kb' }, meta });
    expect(isRouteConfig(config)).toBe(true);
    registerRoute({ file: 'apps/web/app/members/page.tsx', config });
    expect(describePages()[0]).toMatchObject({
      path: '/members',
      mode: 'ssr',
      offline: 'runtime',
      hydrate: 'never',
      hasPolicy: true,
      personal: true,
      budgetJs: '0kb',
    });
  });

  test('a page restates a default and never a fixed key, whatever a cast hands over', () => {
    const widened = { offline: 'network-only', policy: { permission: 'public:read' }, meta };
    const config = memberRoute(widened as Parameters<typeof memberRoute>[0]);
    expect(config.offline).toBe('network-only');
    expect(config.policy).toEqual({ permission: 'org:read' });
  });

  // `island()` waits for the next `defineRoute`, wherever that call is written: the page's islands
  // reach the page's config through the wrapper, and never the next page's.
  test('each page drains its own islands through one wrapper', () => {
    island({ src: './roster.island.tsx' });
    const first = memberRoute({ meta });
    const second = memberRoute({ meta });
    expect(first.islands.map((spec) => spec.src)).toEqual(['./roster.island.tsx']);
    expect(first.hydrate).toBe('interaction');
    expect(second.islands).toEqual([]);
    expect(second.hydrate).toBe('never');
  });

  test('a rejected route leaves no islands for the next page', () => {
    island({ src: './rejected.island.tsx' });
    expect(() =>
      defineRoute({ render: 'ssr', offline: 'runtime', policy: undefined as never, meta }),
    ).toThrow(RouteModeInvalidError);

    island({ src: './roster.island.tsx' });
    const config = memberRoute({ meta });
    expect(config.islands.map((spec) => spec.src)).toEqual(['./roster.island.tsx']);
    expect(config.hydrate).toBe('interaction');
  });

  test('load feeds meta through the wrapper', async () => {
    const config = memberRoute({
      load: () => ({ org: 'Ledger' }),
      meta: ({ data }) => ({ title: data.org, description: 'the org' }),
    });
    const data = await routeDataFor(config, request);
    expect(await config.meta(metaContextFor(request, data))).toMatchObject({ title: 'Ledger' });
  });

  test('a rule the merged declaration breaks is refused where the page is declared', () => {
    const cacheable = { cache: { mode: 'public', maxAgeSeconds: 60 }, meta } as const;
    expect(() => memberRoute(cacheable)).toThrow(RouteModeInvalidError);
  });
});
