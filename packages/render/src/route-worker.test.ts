// `workerStrategy`: which pages the service worker may answer from its copy, and what the
// descriptor says of it.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { clearRoutes, describePages, registerRoute } from './registry';
import type { RouteDefinition } from './route';
import { defineRoute } from './route';
import type { WorkerStrategy } from './route-worker';
import { WORKER_STRATEGIES } from './route-worker';

beforeEach(clearRoutes);
afterAll(clearRoutes);

const page = (over: Partial<RouteDefinition>): RouteDefinition => ({
  render: 'ssr',
  offline: 'precache',
  meta: () => ({ title: 'T' }),
  ...over,
});

/** What `defineRoute` refuses it with, or `undefined`. */
function refusal(over: Partial<RouteDefinition>): { code: string; cause: string } | undefined {
  try {
    defineRoute(page(over));
    return undefined;
  } catch (error) {
    const { code, cause } = error as { code: string; cause: string };
    return { code, cause };
  }
}

describe('unit · workerStrategy', () => {
  test('is carried to the descriptor, and absent from one that declares none', () => {
    registerRoute({
      file: 'apps/web/app/deck/page.tsx',
      config: defineRoute(page({ workerStrategy: 'cache-first' })),
    });
    registerRoute({ file: 'apps/web/app/plain/page.tsx', config: defineRoute(page({})) });
    const [deck, plain] = describePages();
    expect(deck?.workerStrategy).toBe('cache-first');
    expect(plain !== undefined && Object.hasOwn(plain, 'workerStrategy')).toBe(false);
  });

  test('is allowed on every page that is one document for everybody', () => {
    for (const workerStrategy of WORKER_STRATEGIES) {
      for (const over of [
        { render: 'static' },
        { render: 'ssr' },
        { render: 'ssr', offline: 'runtime' },
      ] as const) {
        expect(refusal({ ...over, workerStrategy })).toBeUndefined();
      }
    }
  });

  test('is refused on a page rendered for one visitor', () => {
    for (const over of [
      { policy: { permission: 'org:read' } },
      { render: 'stream' },
      { cache: 'no-store' },
      { cache: { mode: 'private', maxAge: 60 } },
    ] as unknown as readonly Partial<RouteDefinition>[]) {
      const said = refusal({ ...over, workerStrategy: 'stale-while-revalidate' });
      expect(said?.code).toBe('X_ROUTE_MODE_INVALID');
      expect(said?.cause).toContain('rendered for one visitor');
    }
  });

  test('is refused where no copy is kept, where it would hide a renewal, and for another name', () => {
    expect(refusal({ offline: 'network-only', workerStrategy: 'cache-first' })?.cause).toContain(
      'keeps none',
    );
    const isr = { render: 'isr', revalidate: { ttl: '5m' } } as const;
    expect(refusal({ ...isr, workerStrategy: 'cache-first' })?.cause).toContain('next release');
    expect(refusal({ ...isr, workerStrategy: 'stale-while-revalidate' })).toBeUndefined();
    const unknown = 'network-first' as unknown as WorkerStrategy;
    expect(refusal({ workerStrategy: unknown })?.code).toBe('X_ROUTE_MODE_INVALID');
  });
});
