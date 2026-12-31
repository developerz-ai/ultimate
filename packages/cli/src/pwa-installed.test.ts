// What an app says about itself once installed, through to the bytes a browser reads: the page it
// opens at and its own icons in the manifest, and a route's own strategy in the worker.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import type { RouteDescriptor } from '@ultimat3/render';
import { loadPwaArtifacts } from './pwa-artifacts';
import { pwaRoutes } from './sw-precache-plan';

let root = '';
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ultimate-pwa-installed-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const COLORS =
  "{ light: { themeColor: '#21378C', backgroundColor: '#EEF0F5' }, " +
  "dark: { themeColor: '#0B0D1A', backgroundColor: '#0B0D1A' } }";
const I18N = JSON.stringify(Bun.resolveSync('@ultimat3/i18n', import.meta.dir));

const manifests = async (pwa: string): Promise<readonly Record<string, unknown>[]> => {
  await Bun.write(
    join(root, 'packages/i18n/src/index.ts'),
    `import { defineCatalogs } from ${I18N};\n` +
      "export const catalogs = defineCatalogs({ default: 'es-co', locales: { 'es-co': {}, en: {} } });\n",
  );
  await Bun.write(
    join(root, 'app.config.ts'),
    `export const config = { name: 'probe', pwa: { enabled: true, name: 'Acme', ` +
      `offline: { fallback: '/offline' }, colors: ${COLORS}, ${pwa} } };\n`,
  );
  const artifacts = await loadPwaArtifacts(root);
  return (artifacts?.manifests ?? []).map((one) => JSON.parse(one.body));
};

test('an installed app opens at its start page, in each locale its own, and stays one app', async () => {
  const [es, en] = await manifests("startUrl: '/deck?from=home', scope: '/deck'");
  expect(es).toMatchObject({ start_url: '/deck?from=home', scope: '/deck', id: '/' });
  expect(en).toMatchObject({ start_url: '/en/deck?from=home', scope: '/en/deck', id: '/' });
});

test('its own icons are in every manifest, under the hashed address the site serves', async () => {
  for (const file of ['icon-192.png', 'icon-512.png', 'mask.png']) {
    await Bun.write(join(root, 'apps/web/site/assets', file), file);
  }
  const all = await manifests(
    "icons: [{ src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, " +
      "{ src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png' }, " +
      "{ src: '/assets/mask.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }]",
  );
  expect(all).toHaveLength(2);
  for (const { icons } of all) {
    const listed = icons as readonly Record<string, string>[];
    expect(listed.map((icon) => icon['purpose'])).toEqual(['any', undefined, 'maskable']);
    for (const icon of listed) expect(icon['src']).toMatch(/^\/assets\/.+[.-][0-9a-z]{6,}.*\.png$/);
  }
});

test('a picture`s query and fragment stay behind the hashed address', async () => {
  for (const file of ['icon-192.png', 'icon-512.png', 'wide.png']) {
    await Bun.write(join(root, 'apps/web/site/assets', file), file);
  }
  const all = await manifests(
    "icons: [{ src: '/assets/icon-192.png?v=1', sizes: '192x192', type: 'image/png', purpose: 'any' }, " +
      "{ src: '/assets/icon-512.png?v=1#x', sizes: '512x512', type: 'image/png', purpose: 'any' }], " +
      "screenshots: [{ src: '/assets/wide.png?v=2', sizes: '1280x720', type: 'image/png' }]",
  );
  for (const { icons, screenshots } of all) {
    const at = (list: unknown) =>
      (list as readonly Record<string, string>[]).map((one) => one['src']);
    const [small, large] = at(icons);
    expect(small).toMatch(/^\/assets\/icon-192\.[0-9a-z]+\.png\?v=1$/);
    expect(large).toMatch(/^\/assets\/icon-512\.[0-9a-z]+\.png\?v=1#x$/);
    expect(at(screenshots)[0]).toMatch(/^\/assets\/wide\.[0-9a-z]+\.png\?v=2$/);
  }
});

test("a route's own strategy reaches the worker's rules, in every locale", () => {
  const route = (path: string, over: Partial<RouteDescriptor> = {}): RouteDescriptor =>
    ({
      path,
      surface: 'app',
      mode: 'ssr',
      offline: 'precache',
      dynamic: false,
      personal: false,
      ...over,
    }) as RouteDescriptor;
  const rules = pwaRoutes(
    [route('/deck', { workerStrategy: 'cache-first' }), route('/news')],
    new Map(),
    { routed: ['es-co', 'en'], fallback: 'es-co' },
  );
  expect(rules.map(({ path, strategy }) => [path, strategy])).toEqual([
    ['/deck', 'cache-first'],
    ['/en/deck', 'cache-first'],
    ['/news', undefined],
    ['/en/news', undefined],
  ]);
});
