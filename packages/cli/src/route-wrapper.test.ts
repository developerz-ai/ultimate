// Pages built by the app's own function over `defineRoute`, on disk, through every reader that
// asks what a route is: the loader, the table, the manifest, the permission check and a save under
// `x dev`. None of them may need a literal `defineRoute({ … })` in `page.tsx` — that is what makes
// the wrapper the app's to write.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { knownPermissions, permissionDeclarationSites, restorePermissions } from '@ultimat3/policy';
import { clearRoutes, routeFor } from '@ultimat3/render';
import { loadApp, resetAppLoad } from './app-load';
import { appManifest } from './app-manifest';
import { permissionFindings } from './app-permissions';
import { enableReloadTracking, takeStalePins } from './app-reload-graph';
import { resetRegistries } from './cmd-dev-fixture';
import { processRoot } from './process-root-fixture';
import { appRouteRows } from './route-table';

// Under `packages/cli/`: the fixture imports `@ultimat3/render`, resolved through this package.
const BASE = processRoot(join(import.meta.dir, '..', '.route-wrapper-fixture'));
let root = '';

const WRAPPER = 'apps/web/app/member-route.ts';
const MEMBERS = 'apps/web/app/members/page.tsx';
const BILLING = 'apps/web/app/billing/page.tsx';

const wrapper = (policy: string, offline = 'runtime'): string =>
  `import { defineRoute, type LoadRequirement, type RouteData, type RouteDefinition } from '@ultimat3/render';
export const memberRoute = <TData = RouteData>(
  route: Omit<RouteDefinition<TData>, 'render' | 'offline' | 'policy'> &
    Partial<Pick<RouteDefinition<TData>, 'offline'>> & LoadRequirement<TData>,
) =>
  defineRoute<TData>({
    offline: '${offline}',
    ...route,
    render: 'ssr',
    policy: ${policy},
  });
`;

const page = (title: string, extra = ''): string =>
  `import { island } from '@ultimat3/render';
import { memberRoute } from '../member-route';
const Chart = island({ src: './chart.island.tsx' });
const Filter = island({ src: './filter.island.tsx' });
export const config = memberRoute({
  budget: { js: '60kb' },${extra}
  meta: () => ({ title: '${title}', description: 'x' }),
});
export function Page() { return <main><Chart /><Filter /></main>; }
`;

const write = async (files: Readonly<Record<string, string>>): Promise<void> => {
  for (const [file, source] of Object.entries(files)) await Bun.write(join(root, file), source);
};

let ambient: readonly string[] = [];
let ambientSites: Readonly<Record<string, readonly string[]>> = {};

beforeEach(async () => {
  ambient = knownPermissions();
  ambientSites = permissionDeclarationSites();
  restorePermissions([], {});
  clearRoutes();
  resetRegistries();
  root = join(BASE, `app-${crypto.randomUUID()}`);
  await write({
    'package.json': JSON.stringify({ name: 'wrapper-fixture', version: '1.0.0' }),
    'apps/web/app/policy.ts': `import { definePermissions } from '@ultimat3/policy';
export const permissions = definePermissions(['org:read'] as const);
`,
    [WRAPPER]: wrapper(`{ permission: 'org:read' }`),
    [MEMBERS]: page('Members'),
    [BILLING]: page('Billing', ` offline: 'network-only',`),
  });
});

afterEach(async () => {
  try {
    await rm(BASE, { recursive: true, force: true });
  } finally {
    clearRoutes();
    resetRegistries();
    resetAppLoad();
    restorePermissions(ambient, ambientSites);
  }
});

const load = async (): Promise<void> => {
  expect((await loadApp(root)).findings).toEqual([]);
};

describe('unit · a route built by the app’s own function', () => {
  test('is registered, guarded and hydrated like one that calls defineRoute', async () => {
    await load();
    for (const path of ['/members', '/billing']) {
      const entry = routeFor(path);
      expect(entry?.config.policy).toEqual({ permission: 'org:read' });
      expect(entry?.islands).toHaveLength(2);
      expect(entry?.config.hydrate).toBe('interaction');
      expect(entry?.component).toBeFunction();
    }
    expect(routeFor('/members')?.config.offline).toBe('runtime');
    expect(routeFor('/billing')?.config.offline).toBe('network-only');
  });

  test('is a table row with its effective values, and the file that wrote each one', async () => {
    await load();
    const rows = (await appRouteRows(root)).map((row) => row.json);
    expect(rows).toEqual([
      expect.objectContaining({
        path: '/billing',
        offline: 'network-only',
        policy: 'org:read',
        // `offline` is the page's own: it restated the default.
        from: { render: `${WRAPPER}:9`, hydrate: 'default', policy: `${WRAPPER}:10` },
      }),
      expect.objectContaining({
        path: '/members',
        offline: 'runtime',
        policy: 'org:read',
        from: {
          render: `${WRAPPER}:9`,
          offline: `${WRAPPER}:7`,
          hydrate: 'default',
          policy: `${WRAPPER}:10`,
        },
      }),
    ]);
  });

  test('is a manifest route with its effective values', async () => {
    const { manifest } = await appManifest(root);
    expect(manifest.routes).toContainEqual(
      expect.objectContaining({
        url: '/members',
        render: 'ssr',
        offline: 'runtime',
        hydrate: 'interaction',
        budget: { js: '60kb' },
        permissions: ['org:read'],
        cache: 'no-store',
      }),
    );
  });

  // The guard is the wrapper's, and the page is what a visitor reaches: a permission nobody
  // declared is reported on every page that asks for it, never lost because no page spells it.
  test('a permission the wrapper misspells is found on each page that carries it', async () => {
    await write({ [WRAPPER]: wrapper(`{ permission: 'org:raed' }`) });
    await load();
    const findings = permissionFindings(root);
    expect(findings.map((finding) => `${finding.code} ${finding.at ?? ''}`)).toEqual([
      `X_PERMISSION_UNKNOWN ${BILLING}`,
      `X_PERMISSION_UNKNOWN ${MEMBERS}`,
    ]);
  });

  test('a wrapper whose guard is erased registers no page at all', async () => {
    await write({ [WRAPPER]: wrapper('undefined as never') });
    const { findings } = await loadApp(root);
    expect(new Set(findings.map((finding) => finding.code))).toEqual(
      new Set(['X_ROUTE_MODE_INVALID']),
    );
    expect(routeFor('/members')).toBeUndefined();
    expect(routeFor('/billing')).toBeUndefined();
  });

  test('a page that throws before its route leaves no island to the next page', async () => {
    // `billing` loads first, and dies between its two `island()` calls and its `defineRoute`.
    const thrown = 'export const config = memberRoute({';
    await write({
      [BILLING]: page('Billing').replace(thrown, `JSON.parse('{');\n${thrown}`),
    });
    const { findings } = await loadApp(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.at).toContain(BILLING);
    expect(routeFor('/members')?.islands).toHaveLength(2);
  });

  test('a save to the wrapper reaches every page built by it, with no restart', async () => {
    // What `x dev` turns on before its first scan; `resetAppLoad` forgets what it recorded.
    enableReloadTracking(true);
    try {
      await load();
      await write({ [WRAPPER]: wrapper(`{ permission: 'org:read' }`, 'network-only') });
      await load();
      expect(routeFor('/members')?.config.offline).toBe('network-only');
      expect(takeStalePins()).toEqual([]);
    } finally {
      enableReloadTracking(false);
    }
  });
});
