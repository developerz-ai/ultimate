// `x build --target static` says how many files a first visit fetches ahead. The byte ceiling never
// told: 43 small documents are far below 5 MB, and every visitor fetched them (#1951).

import { afterEach, beforeEach, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { routeDescriptor } from '../e2e/route-descriptor-fixture';
import { REQUIRED_BUN } from './app-root';
import { buildCommand } from './cmd-build';
import type { Runner } from './exec';
import { islandBundle } from './island-bundle';
import { renderHuman } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import type { StaticReport } from './static-report';
import { writeStaticReport } from './static-report';
import { styleBundleOf } from './style-bundle';
import { serviceWorkerArtifacts } from './sw-artifacts';

let tree: TempTree;
beforeEach(() => {
  tree = tempTree('x-build-precache-');
});
afterEach(() => tree.dispose());

/** `x build --target static`: what `write` leaves in the export, and the count its report has. */
const build = async (write: (out: string) => Promise<unknown>, precached?: number) => {
  const root = tree.path;
  const out = join(root, '.x', 'static');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
  await Bun.write(join(root, 'apps/web/prerender.ts'), 'export {};\n');
  const report: StaticReport = {
    target: 'static',
    out,
    buildId: 'build-1',
    emitted: [],
    skipped: [],
    unmeasured: [],
    serviceWorkerWarnings: [],
    ...(precached === undefined ? {} : { precached }),
  };
  const runner: Runner = async (command) => {
    await write(out);
    await writeStaticReport(root, report);
    return { command, code: 0, ok: true, stdout: '', stderr: '', durationMs: 1 };
  };
  return buildCommand.run({
    args: parseArgs(['build', '--target', 'static', '--no-preflight'], SPECS),
    cwd: root,
    runner,
    env: {},
    bunVersion: REQUIRED_BUN,
  });
};

/** The worker of an app with `pages` precached pages beside its offline document. */
const worker = (pages: number) => {
  const paths = ['/offline', ...Array.from({ length: pages }, (_, at) => `/page-${String(at)}`)];
  const built = serviceWorkerArtifacts({
    pwa: {
      locales: { routed: ['es', 'en'], fallback: 'es' },
      body: '{}',
      head: '',
      headFor: () => '',
      manifests: [],
      offline: {
        fallback: '/offline',
        image: null,
        font: null,
        neverCache: [],
        personalPages: 'never',
      },
      backgroundSync: false,
      push: false,
    },
    buildId: 'build-1',
    routes: paths.map((path) =>
      routeDescriptor({ path, surface: 'site', mode: 'static', offline: 'precache' }),
    ),
    islands: islandBundle([]),
    styles: styleBundleOf([{ surface: 'site', css: '.a{}' }]),
  });
  if (built === undefined) return expect.unreachable('an app with a fallback got no worker');
  return built;
};

test.each([0, 18])('%i precached pages: every file of the worker’s own list', async (pages) => {
  const built = worker(pages);
  // Each page once per locale, and the one stylesheet they share.
  const files = 2 * (pages + 1) + 1;
  expect(built.precache.entries).toHaveLength(files);
  const result = await build(
    (out) => Bun.write(join(out, 'sw.js'), built.source),
    built.precache.entries.length,
  );
  expect(result.data).toMatchObject({ precached: files });
  expect(renderHuman(result)).toContain(`/sw.js  ${String(files)} files, fetched ahead`);
});

test('a worker of the app`s own is not counted, whatever it calls its list', async () => {
  const own = 'const PRECACHE_MANIFEST=["/a.js"];\n';
  const result = await build((out) => Bun.write(join(out, 'sw.js'), own));
  expect(result.data).not.toHaveProperty('precached');
  expect(renderHuman(result)).not.toContain('sw.js');
});

test('an export with no worker fetches nothing ahead, and says nothing', async () => {
  const result = await build((out) => Bun.write(join(out, 'index.html'), '<!doctype html>'));
  expect(result.ok).toBe(true);
  expect(result.data).not.toHaveProperty('precached');
  expect(renderHuman(result)).not.toContain('sw.js');
});
