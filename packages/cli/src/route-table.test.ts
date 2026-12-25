// The plain `runtime.ts` routes in the served table: the routes `X_BODY_INVALID` is about, since
// an action or query validates its own input. `x routes` listed none of them, so that code's fix
// sent a reader to a table without the route it named.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove, and these fixtures are written synchronously.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { dirname, join } from 'node:path';
import { resetActions } from '@ultimat3/action';
import type { Route } from '@ultimat3/http';
import { resetQueries } from '@ultimat3/query';
import { clearRoutes, defineRoute, registerRoute } from '@ultimat3/render';
import { appRouteRows, renderRouteRows, routeRows } from './route-table';

const clean = (): void => {
  clearRoutes();
  resetActions();
  resetQueries();
};
// Before too: the table lists every registered route, and an earlier file may have left some.
beforeEach(clean);
afterEach(clean);

const webhook: Route = {
  method: 'POST',
  path: '/webhooks/stripe',
  handler: () => new Response(null, { status: 204 }),
  meta: { name: 'stripeWebhook', auth: 'public' },
};

describe('unit · the route table lists runtime.ts routes', () => {
  test('a plain route is an api row declared by runtime.ts, with no primitive', () => {
    const [row] = routeRows([webhook]);
    expect(row?.json).toEqual({
      method: 'POST',
      path: '/webhooks/stripe',
      surface: 'api',
      primitive: null,
      name: 'stripeWebhook',
      auth: 'public',
      policy: null,
    });
    expect(row?.cells.at(-1)).toBe('runtime.ts routes stripeWebhook');
  });

  test('no plain routes, no rows: the default is what an app without runtime.ts serves', () => {
    expect(routeRows()).toEqual([]);
  });
});

// A page built by the app's own function states only what is its own, so the table is where its
// effective values are read: the guard first, and the file that wrote each value the page did not.
describe('unit · the route table answers for what a page does not state', () => {
  const PAGE = 'apps/web/app/members/page.tsx';
  const WRAPPER = 'apps/web/app/member-route.ts';
  const meta = () => ({ title: 'Members', description: 'who is in the org' });

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'x-route-table-')));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, source: string): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  };

  test('a page row carries every value the route declares, as registered', () => {
    registerRoute({
      file: PAGE,
      config: defineRoute({
        render: 'ssr',
        offline: 'network-only',
        cache: 'no-store',
        navigation: { modal: true, prefetch: 'intent' },
        modalReserve: '30rem',
        post: 'inviteMember',
        policy: { permission: 'org:read' },
        meta,
      }),
    });
    expect(routeRows()[0]?.json).toEqual({
      method: 'GET',
      path: '/members',
      surface: 'app',
      file: PAGE,
      render: 'ssr',
      hydrate: 'never',
      offline: 'network-only',
      budget: { js: null },
      policy: 'org:read',
      cache: 'no-store',
      navigation: { modal: true, prefetch: 'intent' },
      modalReserve: '30rem',
      post: 'inviteMember',
    });
    // The printed row names the guard where an API row and a mounted one already do.
    expect(routeRows()[0]?.cells.at(-1)).toBe(`${PAGE} · org:read`);
  });

  test('a budget says what its weighing is served: the params and the query', () => {
    const served = { js: '9kb', params: { id: 'a' }, query: { tab: 'all' } };
    registerRoute({
      file: 'apps/web/app/members/[id]/page.tsx',
      config: defineRoute({ render: 'ssr', offline: 'network-only', budget: served, meta }),
    });
    expect(routeRows()[0]?.json).toMatchObject({ budget: served });
  });

  test('an isr page states its trigger and that it prerenders; a key not declared is absent', () => {
    registerRoute({
      file: 'apps/web/site/blog/[slug]/page.tsx',
      config: defineRoute({
        render: 'isr',
        offline: 'runtime',
        revalidate: { ttl: '5m', query: ['page'] },
        prerender: () => ['hello'],
        meta,
      }),
    });
    const row = routeRows()[0]?.json;
    expect(row).toMatchObject({
      revalidate: { tags: [], ttl: '5m', onInvalidate: 'stale', maxStale: null, query: ['page'] },
      prerender: true,
    });
    for (const key of ['policy', 'cache', 'navigation', 'post', 'from']) {
      expect(row).not.toHaveProperty(key);
    }
  });

  test('from names the file behind each value the page did not write', async () => {
    write(
      WRAPPER,
      `import { defineRoute } from '@ultimat3/render';\nexport const memberRoute = (route: Input) =>\n  defineRoute({\n    offline: 'runtime',\n    ...route,\n    render: 'ssr',\n    policy: { permission: 'org:read' },\n  });\n`,
    );
    write(
      PAGE,
      `import { memberRoute } from '../member-route';\nexport const config = memberRoute({\n  budget: { js: '0kb' },\n  meta,\n});\n`,
    );
    registerRoute({
      file: PAGE,
      config: defineRoute({
        offline: 'runtime',
        budget: { js: '0kb' },
        meta,
        render: 'ssr',
        policy: { permission: 'org:read' },
      }),
    });
    const rows = await appRouteRows(root);
    expect(rows[0]?.json).toMatchObject({
      policy: 'org:read',
      from: {
        render: `${WRAPPER}:6`,
        offline: `${WRAPPER}:4`,
        policy: `${WRAPPER}:7`,
        // Nobody wrote it: `defineRoute` derives it from the page's islands.
        hydrate: 'default',
      },
    });
    // Nothing is claimed for what the page did write.
    expect(rows[0]?.json).not.toMatchObject({ from: { meta: expect.anything() } });
    expect(rows[0]?.json).not.toMatchObject({ from: { budget: expect.anything() } });
    expect(renderRouteRows(rows)[1]).toContain(`${PAGE} + ${WRAPPER} · org:read`);
  });

  test('a page the source cannot answer for claims no origin', async () => {
    registerRoute({
      file: 'apps/web/app/gone/page.tsx',
      config: defineRoute({ render: 'ssr', offline: 'runtime', meta }),
    });
    expect((await appRouteRows(root))[0]?.json).not.toHaveProperty('from');
  });

  test('a page with no budget says nothing about one, and its derived hydrate is a default', async () => {
    const file = 'apps/web/app/plain/page.tsx';
    write(
      file,
      `import { defineRoute } from '@ultimat3/render';\nexport const config = defineRoute({\n  render: 'ssr',\n  offline: 'runtime',\n  meta,\n});\n`,
    );
    registerRoute({ file, config: defineRoute({ render: 'ssr', offline: 'runtime', meta }) });
    const rows = await appRouteRows(root);
    expect(rows[0]?.json).toMatchObject({ from: { hydrate: 'default' } });
    expect(rows[0]?.json).not.toMatchObject({ from: { budget: expect.anything() } });
    // One file wrote it all, so one file is printed.
    expect(rows[0]?.cells.at(-1)).toBe(file);
  });
});
