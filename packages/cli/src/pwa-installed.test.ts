// What an app says about itself once installed, through to the bytes a browser reads: the page it
// opens at and its own icons in the manifest, and a route's own strategy in the worker.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import { installLogSink } from '@ultimat3/core';
import type { RouteDescriptor } from '@ultimat3/render';
import { siteAssetTable } from '@ultimat3/render/server';
import { fixProblem } from './error-contract';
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

/** The manifests of one icon, one screenshot and one shortcut icon, all `src`, and what was warned. */
const named = async (src: string) => {
  const image = (size = '512x512'): string =>
    `{ src: ${JSON.stringify(src)}, sizes: '${size}', type: 'image/png' }`;
  const lines: string[] = [];
  const release = installLogSink((line, level) => void (level === 'warn' && lines.push(line)));
  const all = await manifests(
    `icons: [${image('192x192')}, ${image()}], screenshots: [${image()}], ` +
      `shortcuts: [{ name: 'Deck', url: '/deck', icons: [${image()}] }]`,
  ).finally(release);
  const sources = all.flatMap(({ icons, screenshots, shortcuts }) =>
    [icons, screenshots, (shortcuts as readonly { icons: unknown }[])[0]?.icons].map(
      (list) => (list as readonly { src: string }[])[0]?.src,
    ),
  );
  const warned = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { sources: [...new Set(sources)], warned };
};

// A browser reads `/assets/./icon.png` as `/assets/icon.png`, and the site serves that one hashed alone.
test.each([
  ['a dot', '/assets/./icon.png', ''],
  ['a way there', '/assets/old/../icon.png?v=1', '?v=1'],
  ['another folder first', '/media/../assets/icon.png', ''],
  ['a letter spelled out', '/%61ssets/icon.png#x', '#x'],
])('a picture`s address is read as a browser reads it: %s', async (_as, src, rest) => {
  await Bun.write(join(root, 'apps/web/site/assets/icon.png'), 'icon');
  const { sources, warned } = await named(src);
  const [icon] = siteAssetTable(root).all();
  expect(sources).toEqual([`${String(icon?.url)}${rest}`]);
  expect(warned).toEqual([]);
});

test.each([
  ['of a kind the site serves none of', '/assets/icon.bmp'],
  ['that is not there', '/assets/./gone.png'],
  ['by a hash it does not have', '/assets/icon.0badc0de.png?v=1'],
])('a picture no file answers is named in a warning, and boots as before: %s', async (_as, src) => {
  await Bun.write(join(root, 'apps/web/site/assets/icon.png'), 'icon');
  await Bun.write(join(root, 'apps/web/site/assets/icon.bmp'), 'icon');
  const { sources, warned } = await named(src);
  expect(sources).toEqual([src]);
  // Once a key, however many locales have a manifest.
  expect(warned.map(({ key, path }) => [key, path])).toEqual([
    ['pwa.icons', src],
    ['pwa.screenshots', src],
    ['pwa.shortcuts[].icons', src],
  ]);
  for (const { cause, fix } of warned) {
    expect(cause).toContain('no file of this build answers it');
    expect(fixProblem(String(fix))).toBeUndefined();
  }
});

test.each([
  ['the address the site mints', () => String(siteAssetTable(root).all()[0]?.url)],
  ['a route of the app`s own', () => '/media/icon.png'],
  ['one outside the folder after all', () => '/assets/../icons/icon.png'],
])('a picture is left as written, and nothing said, for %s', async (_as, address) => {
  await Bun.write(join(root, 'apps/web/site/assets/icon.png'), 'icon');
  const src = address();
  expect(await named(src)).toEqual({ sources: [src], warned: [] });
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
