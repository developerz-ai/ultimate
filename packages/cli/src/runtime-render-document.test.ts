// The favicon a document links, across the ways its config changes: the config is validated once per
// evaluation of `app.config.ts` and never once per document, and a reload, a second app in the
// process and a config that drops the key each show on the next document.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no throwaway-directory API; these own the fixture roots' lifetime.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write and import() take one already joined.
import { join } from 'node:path';
import { resetLifecycle } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { clearRoutes, defineRoute, registerRoute } from '@ultimat3/render';
import { appRoutes } from './runtime-render';

const BUILD_ID = 'build-under-test';
const roots: string[] = [];

/** Writes `app.config.ts`, and evicts the evaluated one as `x dev`'s rescan does on a save. */
async function saveConfig(root: string, site: string): Promise<void> {
  const path = join(root, 'app.config.ts');
  await Bun.write(path, `export const config = { name: 'fixture', ${site} };\n`);
  delete require.cache[path];
}

async function appRoot(site: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'x-document-'));
  roots.push(root);
  for (const name of ['red', 'blue']) {
    await Bun.write(join(root, `apps/web/site/assets/${name}.svg`), `<svg id="${name}"/>`);
  }
  await saveConfig(root, site);
  return root;
}

/** One route table over `root`, asked for `/`: the icon its document links. */
function pageOf(root: string): () => Promise<string | undefined> {
  const server = httpServer({
    routes: appRoutes({ buildId: BUILD_ID, root }),
    role: 'web',
    config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
  });
  return async () => {
    const html = await (await server.fetch(new Request('http://dev.test/'))).text();
    expect(html).toContain('<title>home</title>');
    return html.match(/<link rel="icon"[^>]*href="([^"]*)"/)?.[1];
  };
}

beforeEach(() => {
  resetLifecycle();
  registerRoute({
    file: 'apps/web/site/page.tsx',
    config: defineRoute({
      render: 'static',
      offline: 'network-only',
      hydrate: 'never',
      budget: { js: '0kb' },
      meta: () => ({ title: 'home', description: 'home' }),
    }),
  });
});

afterEach(() => {
  clearRoutes();
  resetLifecycle();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const icon = (name: string): string => `site: { favicon: 'assets/${name}.svg' }`;

describe('unit · the favicon a document links', () => {
  test('the config is read once for every document of one evaluation', async () => {
    const reads = 'faviconConfigReads';
    const counted = globalThis as unknown as Record<string, number>;
    counted[reads] = 0;
    const root = await appRoot(
      `get site() { globalThis.${reads} += 1; return { favicon: 'assets/red.svg' }; }`,
    );
    const page = pageOf(root);
    expect(await page()).toContain('red');
    const first = counted[reads];
    expect(first).toBeGreaterThan(0);
    expect(await page()).toContain('red');
    expect(await page()).toContain('red');
    expect(counted[reads]).toBe(first);
    delete counted[reads];
  });

  test('a config evaluated again shows on the next document of the same route table', async () => {
    const root = await appRoot(icon('red'));
    const page = pageOf(root);
    expect(await page()).toContain('red');
    await saveConfig(root, icon('blue'));
    expect(await page()).toContain('blue');
    await saveConfig(root, 'site: {}');
    expect(await page()).toBeUndefined();
  });

  test('two apps in one process each link their own', async () => {
    const [red, blue] = [pageOf(await appRoot(icon('red'))), pageOf(await appRoot(icon('blue')))];
    expect(await red()).toContain('red');
    expect(await blue()).toContain('blue');
    expect(await red()).toContain('red');
  });

  // The URL is the bytes' hash, so it is asked of the asset table per document, never kept.
  test('the same config over changed bytes links the new hash', async () => {
    const root = await appRoot(icon('red'));
    const page = pageOf(root);
    const before = await page();
    await Bun.write(join(root, 'apps/web/site/assets/red.svg'), '<svg id="other"/>');
    expect(await page()).not.toBe(before);
  });
});
