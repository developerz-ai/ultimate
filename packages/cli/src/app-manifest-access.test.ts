// The access facts `x.manifest.json` states for every route: who the page answers and who may keep
// the answer. The cache is checked against the header render really sends, per mode and guard, so
// the manifest cannot describe a page the process does not serve.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { RouteDefinition } from '@ultimat3/render';
import { clearRoutes, defineRoute, registerMountedRoutes, registerRoute } from '@ultimat3/render';
import { routeFacts } from './app-manifest';

beforeEach(clearRoutes);
afterEach(clearRoutes);

const meta = () => ({ title: 'Members', description: 'who is in the org' });
const policy = { permission: 'org:read' };

const factOf = (route: Partial<RouteDefinition>) => {
  clearRoutes();
  registerRoute({
    file: 'apps/web/app/members/page.tsx',
    config: defineRoute({ render: 'ssr', offline: 'network-only', meta, ...route }),
  });
  const [fact] = routeFacts();
  return { permissions: fact?.permissions, cache: fact?.cache };
};

describe('unit · every manifest route states who it answers', () => {
  test('a gated page is its permission, and nobody keeps it', () => {
    expect(factOf({ policy })).toEqual({ permissions: ['org:read'], cache: 'no-store' });
    expect(factOf({ policy, render: 'stream' })).toEqual({
      permissions: ['org:read'],
      cache: 'no-store',
    });
  });

  // The default nobody wrote: an ungated `ssr` page is offered to a CDN.
  test('a page with no guard is public, and its undeclared cache is the shared one it answers with', () => {
    expect(factOf({})).toEqual({ permissions: 'public', cache: 'shared' });
  });

  test('a declared cache is the class of the header it becomes', () => {
    const cacheOf = (cache: NonNullable<RouteDefinition['cache']>) => factOf({ cache }).cache;
    expect(cacheOf('no-store')).toBe('no-store');
    expect(cacheOf({ mode: 'no-store' })).toBe('no-store');
    expect(cacheOf({ mode: 'private', maxAgeSeconds: 60 })).toBe('private');
    expect(cacheOf({ mode: 'public', maxAgeSeconds: 0, sMaxAgeSeconds: 30 })).toBe('shared');
    expect(cacheOf({ mode: 'immutable' })).toBe('shared');
    expect(factOf({ policy, cache: { mode: 'private', maxAgeSeconds: 60 } }).cache).toBe('private');
  });

  test('a public stream is one visitor’s document; static and isr are everyone’s', () => {
    expect(factOf({ render: 'stream' }).cache).toBe('no-store');
    clearRoutes();
    const site = { offline: 'precache', meta } as const;
    registerRoute({
      file: 'apps/web/site/page.tsx',
      config: defineRoute({ ...site, render: 'static' }),
    });
    registerRoute({
      file: 'apps/web/site/blog/page.tsx',
      config: defineRoute({ ...site, render: 'isr', revalidate: { ttl: '5m' } }),
    });
    expect(routeFacts().map((route) => [route.url, route.permissions, route.cache])).toEqual([
      ['/', 'public', 'shared'],
      ['/blog', 'public', 'shared'],
    ]);
  });

  test('a mounted route states every permission of its screen, the coarse gate first', () => {
    const config = defineRoute({ render: 'ssr', offline: 'network-only', policy, meta });
    registerMountedRoutes(
      { key: '/admin', by: 'defineAdmin', file: '@ultimat3/admin', surface: 'app' },
      [{ path: '/admin/posts', config, permissions: ['org:read', 'audit:read'] }],
    );
    expect(routeFacts()).toEqual([
      expect.objectContaining({
        url: '/admin/posts',
        permissions: ['org:read', 'audit:read'],
        cache: 'no-store',
      }),
    ]);
  });

  test('a mounted route an app file serves keeps the mount’s permissions, not the file’s one', () => {
    const config = defineRoute({ render: 'ssr', offline: 'network-only', policy, meta });
    registerMountedRoutes(
      {
        key: '/admin',
        by: 'defineAdmin',
        file: '@ultimat3/admin',
        surface: 'app',
        claimable: (_path, claimed) => claimed === config,
      },
      [{ path: '/admin/posts', config, permissions: ['org:read', 'audit:read'] }],
    );
    registerRoute({ file: 'apps/web/app/admin/posts/page.tsx', config });
    expect(routeFacts().map((route) => route.permissions)).toEqual([['org:read', 'audit:read']]);
  });
});
