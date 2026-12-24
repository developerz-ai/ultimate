// A route's guard and its cache survive a merge, or the route is refused. `{ ...groupDefaults,
// ...route }` with `policy: undefined` in `route` erased the group's guard: `defineRoute` read the
// erased key as "no policy", and the page was registered public and offered to a CDN.

import { describe, expect, test } from 'bun:test';
import { RouteModeInvalidError } from './errors';
import type { RouteConfig, RouteDefinition } from './route';
import { defineRoute } from './route';

const group = {
  render: 'ssr',
  offline: 'network-only',
  cache: 'no-store',
  policy: { permission: 'org:read' },
  meta: () => ({ title: 'Members', description: 'who is in the org' }),
} as const;

/** The wrapper an app writes, fed what a cast, plain JS or `exactOptionalPropertyTypes: false` can. */
const merged = (route: Readonly<Record<string, unknown>>): RouteConfig =>
  defineRoute({ ...group, ...route } as RouteDefinition);

const refusal = (route: Readonly<Record<string, unknown>>): RouteModeInvalidError => {
  try {
    merged(route);
  } catch (error) {
    if (error instanceof RouteModeInvalidError) return error;
    throw error;
  }
  return expect.unreachable(`defineRoute accepted ${Object.keys(route).join(', ')}`);
};

describe('unit · a merge never drops or widens a route guard', () => {
  test('a route that says nothing keeps the guard and the cache of its group', () => {
    const config = merged({});
    expect(config.policy).toEqual({ permission: 'org:read' });
    expect(config.cache).toBe('no-store');
  });

  test.each([[undefined], [null], [''], [false], [0]])(
    'policy: %p is refused, never read as "public"',
    (value) => {
      const error = refusal({ policy: value });
      expect(error.code).toBe('X_ROUTE_MODE_INVALID');
      expect(error.cause).toContain('policy');
      expect(error.fix).toStartWith("policy: { permission: '");
    },
  );

  // Truthy and not a guard: the route then asks for a session and for NO permission, so every
  // signed-in visitor passes.
  test.each([
    ['org:write'],
    [{ permission: undefined }],
    [{ permission: 7 }],
    [{ permission: '' }],
    [{}],
    [{ can: () => true }],
  ])('policy: %p names no permission and is refused', (value) => {
    expect(refusal({ policy: value }).code).toBe('X_ROUTE_MODE_INVALID');
  });

  test.each([[undefined], [null]])('cache: %p is refused, never read as "cacheable"', (value) => {
    const error = refusal({ cache: value });
    expect(error.code).toBe('X_ROUTE_MODE_INVALID');
    expect(error.cause).toContain('cache');
    expect(error.fix).toStartWith("cache: 'no-store'");
  });

  test('a guard the route states itself replaces the one of its group, whole', () => {
    expect(merged({ policy: { permission: 'org:write' } }).policy).toEqual({
      permission: 'org:write',
    });
  });

  test('a route that never had the keys is untouched: absent is a public, default-cached page', () => {
    const { policy: _policy, cache: _cache, ...open } = group;
    const config = defineRoute(open);
    expect(config).not.toHaveProperty('policy');
    expect(config).not.toHaveProperty('cache');
  });
});
