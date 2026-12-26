// `webSurface`, the half of a container boot only `ROLE=web` loads, booted for real over the
// smallest app: the surfaces it promises to mount beside the pages, and the inline scripts it hands
// the ENFORCED policy. `x dev` is report-only, so a body this file forgot to hand over is a page
// that works on a laptop and has its theme boot blocked in the image.

import { afterAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; the fixture app root is joined to this directory.
import { join } from 'node:path';
import { resetLifecycle } from '@ultimat3/core';
import { cspHashSource } from '@ultimat3/http';
import { clearRoutes } from '@ultimat3/render';
import { resetAppLoad } from './app-load';
import { processRoot } from './process-root-fixture';
import { serveApp } from './serve';
import { fixtureAppRoot } from './templates/island-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.serve-web-fixture'));
const RENDER = join(import.meta.dir, '../../render/src/index.ts');

afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

/** Inline `<script>` bodies — a `src` script is admitted by `'self'`, never by a hash. */
const inlineScriptBodies = (html: string): readonly string[] => {
  const bodies: string[] = [];
  const pattern = /<script(?![^>]*\ssrc=)(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  for (let match = pattern.exec(html); match !== null; match = pattern.exec(html)) {
    bodies.push(match[1] ?? '');
  }
  return bodies;
};

const directive = (csp: string, name: string): string =>
  csp.split(';').find((part) => part.trim().startsWith(`${name} `)) ?? '';

describe('integration · ROLE=web mounts the web surface', () => {
  test('pages, seo files and an enforced policy admitting every inline script', async () => {
    await rm(ROOT, { recursive: true, force: true });
    await Bun.write(
      join(ROOT, 'package.json'),
      JSON.stringify({ name: 'serve-web-fixture', version: '1.0.0' }),
    );
    await Bun.write(
      join(ROOT, 'app.config.ts'),
      "import { defineConfig } from '@ultimat3/core';\n" +
        "export const config = defineConfig({ name: 'serve-web-fixture' });\n",
    );
    await Bun.write(
      join(ROOT, 'apps/web/site/page.tsx'),
      `import { defineRoute } from '${RENDER}';\n` +
        'export const config = defineRoute({ render: "ssr", hydrate: "never", offline: "network-only",' +
        ' meta: () => ({ title: "Home", description: "the page the surface serves" }) });\n' +
        'export default function Page() { return null; }\n',
    );
    const env = { NODE_ENV: 'test', ULTIMATE_STATE_DIR: join(ROOT, '.x') };
    const web = await serveApp({ root: ROOT, env, role: 'web', port: 0, metricsPort: 0 });
    try {
      const page = await fetch(`${web.url}/`, { headers: { accept: 'text/html' } });
      expect(page.status).toBe(200);
      const html = await page.text();
      const csp = page.headers.get('content-security-policy') ?? '';
      // Enforced, not report-only: the container is where a missing hash breaks a page.
      expect(page.headers.get('content-security-policy-report-only')).toBeNull();
      const scriptSrc = directive(csp, 'script-src');
      const bodies = inlineScriptBodies(html);
      // The theme boot is always inlined: an empty list would make the loop below prove nothing.
      expect(bodies.length).toBeGreaterThan(0);
      for (const body of bodies) expect(scriptSrc).toContain(cspHashSource(body));

      // The two files the static export writes, served by the container from the same settings.
      const robots = await fetch(`${web.url}/robots.txt`);
      expect([robots.status, robots.headers.get('content-type')?.split(';')[0]]).toEqual([
        200,
        'text/plain',
      ]);
      const sitemap = await fetch(`${web.url}/sitemap.xml`);
      expect(sitemap.status).toBe(200);
      expect(await sitemap.text()).toContain('<urlset');
    } finally {
      await web.stop();
      // stop() drains the PROCESS lifecycle (a module global): left draining, every later file in
      // this process answered 503 X_DRAINING.
      resetLifecycle();
    }
  }, 120_000);
});

/** An installable app of one private page with one island, which is `source`. */
const pageOf = (source: string) => [
  { path: 'package.json', contents: JSON.stringify({ name: 'boot-fixture', version: '1.0.0' }) },
  {
    path: 'app.config.ts',
    contents: `import { defineConfig } from '@ultimat3/core';
const colors = { themeColor: '#111111', backgroundColor: '#ffffff' };
export const config = defineConfig({
  name: 'boot-fixture',
  realtime: { enabled: true },
  pwa: { enabled: true, name: 'Boot', offline: { fallback: '/offline' }, colors: { light: colors, dark: colors } },
});
`,
  },
  {
    path: 'apps/web/app/notes/page.tsx',
    contents: `import { defineRoute, island } from '@ultimat3/render';
const Note = island({ src: './note.island.tsx' });
export const config = defineRoute({
  render: 'stream',
  offline: 'network-only',
  hydrate: 'idle',
  budget: { js: '500kb' },
  meta: () => ({ title: 'Notes', description: 'one island' }),
});
export const Page = () => <main><Note /></main>;
`,
  },
  { path: 'apps/web/app/notes/note.island.tsx', contents: source },
];

const PAGE_BOOT = /\/_x\/assets\/page-boot\/[0-9a-f]+\.js/g;

// Named by one line and kept by a rule of another: apart, a page opened offline asks for a boot nobody kept.
describe('integration · the page boot a document names is the one its service worker keeps', () => {
  test.each([
    [
      'reads',
      "import { useRecord } from '@ultimat3/realtime';\nexport const mount = () => useRecord('note', 'n1');\n",
    ],
    [
      'writes',
      "import { useMutation } from '@ultimat3/realtime';\nexport const mount = () => useMutation({ name: 'saveNote' });\n",
    ],
  ])(
    'in an app that %s',
    async (does, source) => {
      using app = await fixtureAppRoot(`serve-web-${does}`, pageOf(source));
      const env = { NODE_ENV: 'test', ULTIMATE_STATE_DIR: join(app.path, '.x'), BUILD_ID: does };
      const web = await serveApp({ root: app.path, env, role: 'web', port: 0, metricsPort: 0 });
      try {
        const text = async (path: string): Promise<string> => {
          const response = await fetch(`${web.url}${path}`, { headers: { accept: '*/*' } });
          expect([path, response.status]).toEqual([path, 200]);
          return response.text();
        };
        const page = await text('/notes');
        // `src` alone: a reader's tag also says where the other boot is, for a write left on the disk.
        const named = new Set(
          page.match(/ src="[^"]+"/g)?.flatMap((src) => src.match(PAGE_BOOT) ?? []),
        );
        expect(named.size).toBe(1);
        const [boot = ''] = named;
        const worker = await text('/sw.js');
        const listOf = (name: string): unknown =>
          JSON.parse(new RegExp(`^const ${name}=(\\[.*\\]);$`, 'm').exec(worker)?.[1] ?? '[]');
        // No boot is fetched ahead, this private page's own neither, and it is kept at the first
        // request for it: the first rule its path falls under, as the worker reads them, is the one
        // for assets.
        const ahead = JSON.stringify(listOf('PRECACHE_MANIFEST'));
        expect(ahead).toContain('/offline');
        expect(ahead.match(PAGE_BOOT)).toBeNull();
        const rules = listOf('ROUTE_RULES') as {
          readonly p: string;
          readonly a?: unknown;
          readonly s: string;
        }[];
        const kept = rules.find((rule) => new RegExp(rule.p).test(boot));
        expect([Boolean(kept?.a), kept?.s]).toEqual([true, 'cacheFirst']);
        expect((await text(boot)).includes('ultimate:outbox')).toBe(does === 'writes');
      } finally {
        await web.stop();
        clearRoutes();
        resetAppLoad();
        resetLifecycle();
      }
    },
    120_000,
  );
});

// No page has rendered when a container builds its worker, so no document says which script it loads.
test('integration · the client router is fetched ahead for a precached page of a surface that uses it', async () => {
  const [pkg, config] = pageOf('');
  if (pkg === undefined || config === undefined)
    return expect.unreachable('the fixture app is empty');
  using app = await fixtureAppRoot('serve-web-router', [
    pkg,
    {
      ...config,
      contents: config.contents.replace(
        'realtime: { enabled: true },',
        "navigation: { client: ['app'] },",
      ),
    },
    {
      path: 'apps/web/app/status/page.tsx',
      contents: `import { defineRoute } from '@ultimat3/render';
export const config = defineRoute({
  render: 'ssr',
  offline: 'precache',
  hydrate: 'never',
  meta: () => ({ title: 'Status', description: 'open to everybody' }),
});
export const Page = () => <main>all is well</main>;
`,
    },
  ]);
  const env = { NODE_ENV: 'test', ULTIMATE_STATE_DIR: join(app.path, '.x'), BUILD_ID: 'router' };
  const web = await serveApp({ root: app.path, env, role: 'web', port: 0, metricsPort: 0 });
  try {
    const text = async (path: string): Promise<string> =>
      (await fetch(`${web.url}${path}`, { headers: { accept: '*/*' } })).text();
    const [router = 'no router'] =
      (await text('/status')).match(/\/_x\/assets\/navigation\/[0-9a-f]+\.js/) ?? [];
    const manifest = /^const PRECACHE_MANIFEST=(.*);$/m.exec(await text('/sw.js'))?.[1] ?? '';
    expect(manifest).toContain('"/status"');
    expect(manifest).toContain(router);
  } finally {
    await web.stop();
    clearRoutes();
    resetAppLoad();
    resetLifecycle();
  }
}, 120_000);
